# P1 提案：仓库身份从名称字符串迁移至 Repository ID，分离发现与授权

状态：设计草案，待评审。本文件不改变任何运行时行为；落地需走独立 PR，经中央门禁与回归验证后合并。

## 一、问题陈述

`scripts/repository-policy.ts` 当前的权限模型依赖两个必须保持一致的数据源：

1. 版本化兜底文件 `policies/repository-access.json`（Git 管理，变更有 PR 审计痕迹）。
2. Repository Variable `AW_REPOSITORY_POLICY`（可在 GitHub UI 直接改，无需 PR）。

`assertRepositoryPoliciesMatch` 强制两者逐条相等，不等则在读取时抛错（exit 65）。这一约束本意是防止"配置漂移"，但两个数据源都以仓库全名字符串（如 `fongap-labs/plugins`）作为键，而不是 GitHub 稳定的 Repository ID。

实测证据（P0 基线审计，2026-12-07/08）：

- `fongap-labs/plugins` 于 2026-11 由 `fongap-labs/dsh-plugin` 改名而来（Repository ID 不变：`R_kgDOVbhvNw`）。
- 版本化文件已正确更新为 `fongap-labs/plugins`；`AW_REPOSITORY_POLICY` 变量仍停留在旧名 `fongap-labs/dsh-plugin`，且两者的 capability 列表也已产生分叉（变量侧缺少 `dev`、`dev-merge-queue` 等）。
- 代码注释 "Reject split policy state while the versioned mapping remains a migration fallback" 表明：双数据源本身被认知为过渡态，终态应当只保留一个权威来源——而不是让两份拷贝永远互相校验。

结论：只要关联键是"仓库名字符串"，无论校验机制多严格，都无法避免"改名后遗漏同步"的问题，因为没有任何机制能在改名瞬间让旧键自动失效。必须把权威标识换成改名不变的 Repository ID。

## 二、目标

1. 仓库身份的权威标识统一为 GitHub Repository ID（GraphQL node_id，如 `R_kgDOVbhvNw`），不再以名称作为 grants 的键。
2. 名称仅作为展示用的缓存派生值，由动态发现自动刷新，任何代码路径都不得用名称做权限判断。
3. 发现（Discovery）与授权（Policy / Grants）两个关注点彻底分离：发现产出"组织当前有哪些仓库、它们的 node_id、可见性、归档状态"；授权仍由人工维护的 grants 文件决定谁有什么能力。发现结果绝不自动写入 grants。
4. 消除"两份必须手动保持一致的数据源"这一结构性风险——向代码自身注释所指的终态收敛：只保留版本化文件为唯一权威来源，`AW_REPOSITORY_POLICY` 变量退役。
5. 新增/删除/归档/重命名仓库时，中央治理核心代码（`repository-policy.ts` 的解析与校验逻辑）无需修改；只有 grants 文件的内容需要人工更新（这本身是预期的授权动作，不是硬编码）。
6. 不新增付费依赖，不要求 GitHub Pro/Enterprise 能力。

## 三、非目标

- 不改变现有 7 种能力声明（pr / task / dev / dev-merge-queue / release-source / release-target / deploy）的语义。
- 不改变 Token 铸造、日志打码等已验证良好的现有机制。
- 不在本提案中处理 Environment 分层收敛（另立 P1 子任务）。

## 四、现状数据结构（摘自版本化文件）

现状以仓库全名字符串为 grants 的键，例如 `"fongap-labs/plugins": ["pr", "dev", "dev-merge-queue", "release-source", "release-target"]`。

## 五、提议数据结构（schema_version: 2）

grants 的键改为 Repository ID，值改为对象 `{ name, capabilities }`，例如：`"R_kgDOVbhvNw": { "name": "plugins", "capabilities": ["pr", "dev", "dev-merge-queue", "release-source", "release-target"] }`。

要点：

- grants 的键改为 Repository ID；name 字段仅供人类阅读和日志展示，由"身份解析器"在每次运行时用 GitHub API 校验/刷新，绝不参与权限判断。
- 若 API 返回的当前名称与文件中记录的 name 不一致（即发生了未同步的改名），身份解析器在日志中输出可观测的告警（例如 grants[R_kgDOVbhvNw].name is stale: recorded "dsh-plugin", current "plugins"），但不阻断执行、也不自动改写文件——按任务书 5.2 节"发现机制必须与授权机制分离"的要求，发现到的事实只用于提醒人工更新，不自动变更授权。
- excluded_repositories 同步改为 Repository ID 列表。

## 六、身份解析器（Identity Resolver）设计

新增 `scripts/repository-identity.ts`，职责单一：

1. resolveRepositoryId(fullName)：调用 GitHub API 取 node_id，带单次运行内有效的内存缓存，不跨运行持久化。
2. resolveRepositoryName(nodeId)：反向解析，用于日志展示和 Environment/Variable 的人类可读输出。
3. auditGrantNames(grants, resolver)：遍历 grants 的 node_id，对比记录的 name 与 API 当前名称，返回不一致清单，供现有的"组织配置作用域审计"工作流调用并输出告警，不新建工作流。

`repository-policy.ts` 的改动范围：

- parseRepositoryPolicy 改为校验 node_id 格式而非 owner/name 正则。
- 所有接收"仓库"参数的函数在边界处立即把传入的 owner/name（来自事件 payload）解析成 node_id，再查 grants；grants 内部永远只用 node_id 比较。
- repositoriesForCapability 返回列表供 Token 铸造使用时需要仓库名，因此在返回前统一调用一次 resolveRepositoryName 批量转换，转换结果只用于这一次铸造调用，不回写缓存。

## 七、迁移路径（不中断现网）

1. 阶段 A（数据修复，先行 PR，独立于本设计落地）：先让 AW_REPOSITORY_POLICY 与 policies/repository-access.json 恢复一致（仍是 schema_version 1，名称字符串），消除当前已确认的 dsh-plugin 死数据和 capability 分叉。这一步不依赖本提案即可独立合并，优先级最高、风险最低。
2. 阶段 B（双模式兼容）：repository-policy.ts 同时支持 schema_version 1（只读，仅用于迁移期兜底）和 schema_version 2（node_id）。
3. 阶段 C（单一来源收敛）：policies/repository-access.json（schema_version 2）成为唯一权威来源；AW_REPOSITORY_POLICY 变量整体退役，assertRepositoryPoliciesMatch 及其校验路径一并删除。
4. 阶段 D（清理）：移除 schema_version 1 的解析分支与相关测试夹具，AW_REPOSITORY_POLICY 的 vars. 引用从全部工作流 YAML 中移除。

每个阶段均需：变更前后对现有 9 个仓库的全部 capability 查询结果做回归比对，确保迁移前后 repositoriesForCapability 对每个 capability 返回完全相同的仓库集合。

## 八、与任务书原则的对应关系

- 5.1 零硬编码：中央引擎不再以仓库名称做判断分支，新增/改名仓库无需改代码，只需改 grants 数据。
- 5.2 动态发现：身份解析器通过 GitHub API 实时解析，跨仓库关联使用稳定的 Repository ID。
- 5.3 发现与授权分离：auditGrantNames 只产生告警，不产生授权变更；grants 文件的修改仍需要人工 PR。
- 十四章治理自治：复用现有组织配置作用域审计工作流，新增一类"失效配置/命名过期"检测项，不新增工作流数量。

## 九、风险与开放问题

- node_id 查询仍需要网络调用，带来额外 API 配额消耗；需评估是否需要跨运行的短 TTL 缓存，避免对 GitHub Free 账户的 API 速率限制造成压力。
- 阶段 C 删除 AW_REPOSITORY_POLICY 变量前，需确认没有任何外部脚本或人工操作流程仍依赖直接编辑该变量作为"免 PR 热更新"的手段。
