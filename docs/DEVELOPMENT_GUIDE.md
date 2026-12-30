# 开发指南

本文件定义 Action Worker 与受管业务仓库共用的开发流程。机器边界由合同、策略、规则与治理文档确定。

## 1. 开始之前

先做以下判断：

1. 这是项目实现，还是通用的治理 / 执行能力；
2. 是否已有可复用的合同、策略、执行器或 skill；
3. 变更是否涉及信任、密钥、Runner、门禁、发布或部署边界；
4. 合同测试与文档是否需要同步修改。

原则：

> 项目实现留在业务仓库；治理、授权与重型执行进入 Action Worker。

公开仓库与私有仓库遵循相同的规则。

## 2. 中央工作器 负责的内容

Action Worker 负责：

- PR 治理、CI Evidence 与 AI Review；
- CI / 测试 / 构建执行；
- 任务与定时执行；
- Runner 解析与门禁；
- Source Policy；
- Release 的构建、治理与发布；
- Deploy 的治理与执行；
- 产物与 provenance（来源证明）；
- 通用的状态写回与输入输出合同。

## 3. 业务仓库负责的内容

业务仓库保留：

- 产品代码；
- 无法从仓库外部运行的项目测试（见 [TEST_PACKS.md](TEST_PACKS.md) 第 6 节）；
- 构建 / 打包 / 部署脚本；
- 项目架构与协议；
- 执行清单；
- 平台专属的工具链声明；
- 最薄的分发入口；
- GitHub 平台确实需要时的一个极薄的检查桥接。

业务仓库不得保留第二套中央治理，也不得为了自身方便而长期运行重型的 CI / 构建 / 审查 / 发布 / 部署。

## 4. 开发流程

```text
检查
→ 定义合同
→ 实现
→ 测试
→ PR
→ Security Gate
→ Central CI
→ Governance / validate-merge
├→ 合并
└→ AI Review（门禁之后，仅供参考）

合并
→ Main Write Guard
→ 可信的 main SHA
```

当边界发生变化时，先修改合同、策略或回归测试，再修改实现。

### 本地预检（不替代中央门禁）

在 Action Worker 仓库中使用中央版本目录指定的 Node.js，执行一次 `npm ci`，然后：

- `npm run preflight`：快速执行 TypeScript 类型检查、Biome 和关键环境/发布契约测试。
- `npm run preflight -- full`：执行完整本地单测、格式检查与 Python 源码命名回归。
- `npm --silent run preflight -- full --dry-run`：仅输出将执行的 JSON 命令清单，不运行检查、不代表验收通过；未知或重复参数退出 64。

这是零新增依赖的本地检查入口，不强制安装 Git Hook、Docker 或 act，也不运行需要 GitHub App、远程权限、签名密钥、受保护 Runner 或真实生产环境的检查。`validate-merge`、Security Gate、CI Evidence 和 Main Write Guard 始终以 GitHub 执行结果为准。

### 共用工具链版本计划

中央 Linux 和 Windows 沙箱从受信任的 Action Worker 提交读取
`policies/dependency-versions.json`，不读取候选 PR 自带的中央策略。
Node.js 统一使用中央目录的精确版本，不再按仓库区分，不再保留旧沙箱版本回退。
项目根目录 `.node-version` 等声明仍纳入盘点，但不能覆盖中央安装版本。
声明 `packageManager` 使用 pnpm 的项目由中央目录指定安装版本。
缓存键使用实际选择的工具链版本，不从候选代码接收安装命令。
工作流解析器同时写入 `AW_NODE_VERSION`、`AW_PNPM_VERSION`、`AW_PYTHON_VERSION`、
`AW_RUST_VERSION` 及需要的工具版本环境变量，并记录中央提交 SHA、策略文件 SHA-256
和快照 SHA-256。需要在脚本中使用 Wrangler 或 actionlint 时，读取 `AW_WRANGLER_VERSION`
或 `AW_ACTIONLINT_VERSION`，不要另行写版本号。

Action Worker 自身的 Node engine、npm lockfile engine 与 Rust toolchain channel
由中央目录派生。改动中央版本后运行 `npm run toolchain:sync`，CI 通过
`npm run toolchain:check` 检查是否同步。对其他仓库，从 Action Worker 目录运行
`node scripts/resolve-runtime-versions.mjs --sync-derived ../plugins`。
此命令仅更新目标中的 `package.json`、`package-lock.json` 的 Node engine；目标存在
`rust-engine/rust-toolchain.toml` 时，也会同步其 channel。它不改产品运行时版本。

`toolchain-release-discovery.yml` 每日读取官方发行记录，并每六小时检查一次版本化安全公告：Node
选择仍有六个月以上支持期的上一代 LTS，Python 只检查中央指定 minor 的补丁版本；pnpm、Rust、
Wrangler、TypeScript、Biome 和 Actionlint 仅报告上游版本供后续策略判断。GitHub Advisory Database
按精确中央版本检查 pnpm、Wrangler、Actionlint、TypeScript、Biome、Playwright MCP 和 Node 类型定义；Node 发行索引中的 `security`
标记用于识别同主线较新的安全发行；AJV、AJV Formats、LinguistJS 和 Vite 同样按精确版本查询公告。
Python 使用 PSF 官方公告经 OSV 提供的 CPython GIT 标签查询（非 PyPI）；仅确认精确版本匹配的 PSF 公告，
Git 修复提交不推定为已发行的修补版本，空响应不能证明版本索引覆盖，仍标为 `uncovered`。
平台、发行包回移补丁和实际影响另行核实。Rust 编译器的版本化公告源尚未确认，仍标为
`uncovered`，整体结果保持 partial。Node 发行索引只给出安全发行信号，不提供 CVE 详情。Actionlint 当前来自中央锁定的
fork，报告会将其来源标为 `central_fork`。发现任务不改目录、不生成 PR，也不激活版本；候选工具、当前版、
候选版、策略摘要及身份，连同来源失败指纹写入现有加密 `aw-state` 去重记录，分别保留 180 天和 30 天，重复运行不延长期限或产生
无意义提交；安全公告身份也写入同一去重记录。此切片只检查中央配置并生成候选，不计算受影响的
下游仓库/分支或触发项目构建；组织影响范围与逐仓验证仍由后续 P6/P7 切片完成。

P6 候选预检入口 `npm run toolchain:candidates:preflight` 以只读凭据读取 aw-state，核对候选是否仍匹配
当前中央策略、当前版本及候选身份。发行发现工作流也会运行此预检并保留报告。输出 `ready` 只表示可进入隔离验证，
不表示验证通过、已批准或已激活；该入口不写入状态，也不启用同步或合并权限。

发布构建会保留 90 天的中央工具链快照 artifact。历史复现时先检出快照中的中央提交，
再用对应的 `policies/dependency-versions.json`；解析器输出应与快照中的策略 SHA-256
和各工具精确版本一致。若当前策略与快照不同，不要用当前版本覆盖历史构建。

Windows 11 或其他本机环境在 Action Worker 检出目录中运行：

```powershell
node scripts/resolve-runtime-versions.mjs
node scripts/resolve-runtime-versions.mjs ../plugins
node scripts/resolve-runtime-versions.mjs --verify node,python,pnpm,rust .
```

两条均使用同一中央工具链版本，第二条额外判断项目是否需要 pnpm。
工具已安装后，可用 `--verify node,python,pnpm,rust .` 精确检查实际版本。
从当前受信任分支检出项目后再生成计划；所有智能体共享同一份输出，不各自维护版本。
该入口只需已安装的 Node.js，不安装工具、不修改 PATH、不升级依赖。
中央调度、私有仓库持续集成及发布构建的 Node.js 安装同样读取该目录；发布清单的版本文件仅用于判断是否需要 Node.js，不覆盖实际安装版本。受管分支的中央自检读取当前可信控制版本，不从另一受管分支复制源码。Windows 11 本机安装与启用见下节。

### 本地统一工具链安装

在可信 Action Worker 检出目录中打开 PowerShell（普通用户，无需提升权限），默认先生成计划，不下载或修改环境：

```powershell
.\scripts\install-windows-toolchain.ps1
.\scripts\install-windows-toolchain.ps1 -Mode Install -Root 'D:\FongapLabs\toolchain'
.\scripts\install-windows-toolchain.ps1 -Mode Activate -Root 'D:\FongapLabs\toolchain'
```

不指定目录时使用当前用户的本地应用数据目录下的 `FongapLabs\toolchain`。
安装和启用模式支持 Windows x64、ARM64；Python 安装包是否存在由 Windows Package Manager 决定。
Node.js 使用中央精确版本的官方便携包并检查官方 SHA-256 清单；
pnpm 使用中央精确版本的独立目录，禁止安装生命周期脚本。
Python 优先复用符合中央精确版本且具备 pip、venv 的现有解释器，否则使用 WinGet 的 Python 用户级安装包，
保留标准库和开发头文件，关闭 IDLE、Tk、文档、测试、调试组件、快捷方式、文件关联及启动器。
Python 补丁版本由中央目录按 runner 平台精确锁定：当前 Linux、Windows 和 macOS 均为 3.14.11。
该版本已在 Action 的 Python 版本清单中提供所需平台构建。
Rust 版本也由中央目录锁定；该 Windows helper 只输出 Rust 版本计划，不安装 Rust。

安装通过实际版本验证后，才为当前 PowerShell 会话设置共用 PATH。
用此会话启动各 Agent，避免其独立配置不同的工具路径；新会话可直接使用启用模式。
显式增加 `-PersistPath` 才更新当前用户 PATH 和 pnpm 版本不匹配策略，不修改系统 PATH 或 PowerShell 配置文件。
若机器级 PATH、Agent 自带工具或项目配置覆盖该环境，仍需调整 Agent 启动方式或项目声明；
用户级 PATH 不保证优先于机器级 PATH。pnpm 版本不匹配应报告问题而非自动下载，存量项目声明仍待整改。
Git 和 uv 没有中央版本基准，不会自动安装。各项目的依赖、虚拟环境、锁文件继续独立管理。
已存在的管理目录不会自动覆盖或删除，版本不符时明确失败；安装失败可能留下已成功安装的工具，修复后可重试。
此脚本不运行目标仓库安装命令，不获取 GitHub 凭据，也不修改任何远端仓库。

### 业务仓库通用本地预检（无复制脚本）

在本地拥有 `action-worker` 和任一业务仓库的检出目录时，从 Action Worker 运行：

```bash
npm run preflight:business -- ../dsh-plugin quick
npm run preflight:business -- ../dsh-plugin full
```

工具读取业务仓库已有的 `.github/release.manifest.json`、`projects/*/release.manifest.json`、`deploy.json`，校验 Release Manifest 合同、Runner Profile 和本地构建/验收脚本路径。不运行部署。

业务仓库可选声明 `.github/preflight.json`，不必复制脚本：

```json
{ "schema_version": 1, "checks": [
  { "id": "unit", "command": "npm", "args": ["test"], "mode": "quick" },
  { "id": "types", "command": "npm", "args": ["run", "typecheck"], "mode": "full" }
] }
```

`quick` 运行契约及快速声明检查，`full` 还执行完整声明检查。只能调用 npm/pnpm/node/python/python3/cargo，不通过 shell 拼接命令；命令在本机以当前用户权限执行，勿对不可信代码运行。`action-worker` 需先执行 `npm ci`。此工具无法代替 GitHub App 权限、远程 Runner、真实签名与中央 `validate-merge`。

中央 Rust 引擎的 `validate-downstream-compatibility` 在 Runner 政策、发布/部署合同或对应 Rust 逻辑变化时，读取 `fongap-labs` 的公开仓库默认分支清单并进行新旧 Runner 兼容性对比。该步骤使用仓库只读令牌；私有仓库由受保护默认分支上的独立扫描处理。

私有仓库由受保护默认分支上的 `enroll-organization-repositories.yml`（组织仓库接入）在定时检查和相关代码推送时调用同一 Rust 引擎的 `validate-private-downstream-compatibility` 命令，并使用**只读** GitHub App 安装令牌盘点。该命令只检查已安装、未归档私有仓库的发布/部署清单及 Runner 信任域，公开 Actions 日志只公布汇总数量与匿名故障指纹。扫描不在不可信 PR 上使用私有令牌，因此其结果是合并后的审计，不代表 PR 阶段对私有仓库的预合并兼容保证。
## 5. 持续集成

能够从仓库外部运行的测试，保存在 Action Worker 的测试包中（[TEST_PACKS.md](TEST_PACKS.md)）；其余测试保留在业务仓库中。所有测试默认都在 Action Worker 的沙箱中运行。

```text
仓库事件
→ 薄分发
→ Action Worker
→ 检出不可变源码
→ 项目测试 / 构建
→ CI Evidence
```

如果 GitHub 平台要求目标仓库自行创建必需检查，可以保留一个极薄的 `validate-merge` 桥接。该桥接不运行任何产品测试，只负责连接中央的 `CI Evidence` 与 `PR Governance`。

## 6. 运行器

项目代码不得绑定具体的 Runner 基础设施。项目只声明 `runner_profile`；Action Worker 的 Runner 策略负责解析为实际的 GitHub 托管或 self-hosted 后端。

新增 self-hosted Runner 不得要求修改业务仓库。详细规则见 [RUNNER_POLICY.md](RUNNER_POLICY.md)。

## 7. 工作流变更

工作流变更至少检查以下内容：

- 权限是否最小化；
- 密钥是否可能到达不可信的执行域；
- 触发器是否可能被 fork 或 PR 输入滥用；
- 并发是否正确；
- 源 SHA 是否不可变；
- Runner 是否由中央策略选择；
- 产物与证据是否绑定到源 SHA。

此外还要通过确定性的 Security Gate、actionlint、合同测试，以及在需要时的 ShellCheck。


Security Gate 独立于 AI Review，至少阻止以下内容：新增的高置信度凭据、敏感密钥文件、`toJSON(secrets)`、`pull_request_target`、`permissions: write-all`，以及未固定到提交 SHA 的外部 action。

控制逻辑使用 Rust 编写，集中在 `rust-engine/`。Shell 只能作为简短的 Runner 胶水代码，或明确的外部引导边界。

## 8. 人工智能 与门禁

AI 负责审查、建议与发现问题；它既不决定权限边界，也不决定合并门禁。AI Review 在确定性 PR 门禁结论之后运行，无论严重程度如何，每个 AI 发现都只是仅供参考的证据。AI Review 超时、模型不可用或审查引擎故障，既不能改变门禁，也不能延迟门禁的结论。

门禁只信任确定性策略、Security Gate、CI Evidence、PR Policy、Release / Deploy Policy、当前的 GitHub 事实以及执行 provenance。

Agent 不得通过重新运行、更换模型、更换 Runner 或调整任何审查参数来改变确定性门禁。

## 9. 主分支来源审计

每个进入正式 Release 或 Deploy 的源 SHA，都必须先通过 Main Write Guard。名为 `main` 的分支本身不构成可信来源的证明。

直接 push、未知写入，或无法关联到已通过门禁的已合并 PR 的 SHA，都失败即关闭。

## 10. 发布与部署

业务仓库负责项目脚本；Action Worker 负责中央执行、凭据与治理。

```text
Release：不可变源码 → 中央构建 / 打包 → 产物 + provenance → Release Governance → 发布 / 验证 / 回滚
Deploy： 不可变源码 → 中央源门禁 → 项目部署脚本 → Runner 解析 → 受控部署 → 健康检查 / 回滚
```

## 11. 完成定义

在结束一项任务之前，确认：

- 没有新增按仓库名或项目名划分的分支；
- 没有在业务仓库中新增重型执行；
- 没有把 Runner 基础设施写入项目合同；
- 不存在第二个密钥、门禁或发布权威；
- 合同测试覆盖了新边界；
- 文档区分了"当前实现"与"目标边界"；
- 旧的入口已被删除，或已明确列入迁移清单；
- 新增或修改的文档，没有项目背景的人也能读懂（见 [01_SHARED_GOVERNANCE.md](01_SHARED_GOVERNANCE.md) §2）。
