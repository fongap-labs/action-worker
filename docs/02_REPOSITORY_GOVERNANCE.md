# 仓库治理规范

## 1. 仓库设置

所有受管仓库使用中央默认设置。

### ❌ 错误做法 / 反面教材

各仓库手动维护不同的合并方式。

```text
项目甲：允许合并提交
项目乙：允许变基合并
```

### ✅ 正确做法 / 规范范例

从唯一策略文件统一下发。

```text
policies/repository.json
  → 禁用合并提交与变基合并
  → 启用自动压缩合并与合并后删除分支
  → 无须人工或独立 AI 审查批准；草稿 PR 不自动合并
```

运行时授权由 Environment 变量 `AW_REPOSITORY_POLICY` 提供。无管理凭据需求的消费者使用仅承载非敏感策略的 `governance-policy` Environment；必须读取管理凭据的旧消费者暂时继续使用 `admin-ops` 中同步的副本。策略变量不含 Secret；缺失时 GitHub Actions 必须失败关闭，不得退回仓库内映射继续执行。迁移期间保留的 `policies/repository-access.json` 用于核对环境策略与本地合同。仓库发现只提交基础 PR 授权，不能直接改写 GitHub Actions 变量。

中央合同测试在测试命令内显式从版本化映射装载 fixture；此测试夹具不会改变 GitHub Actions 运行时对受保护 Environment 变量的强制校验。

## 2. 应用权限

共享设置仅由中央授权写入。

### ❌ 错误做法 / 反面教材

使用普通控制令牌修改设置。

```text
AW_CONTROL_TOKEN → 修改仓库设置
```

### ✅ 正确做法 / 规范范例

使用独立管理凭据，缺失即失败。

```text
AW_ADMIN_TOKEN → 应用 policies/repository.json
```

合并前只读预览：

```bash
node scripts/apply-repository-settings.ts <owner/name> true
```

## 3. 合并门禁

仅中央检查有权批准合并。

### ❌ 错误做法 / 反面教材

用智能体审查或本地状态代替门禁。

```text
人工评价通过 → 直接合并
```

### ✅ 正确做法 / 规范范例

全部确定性证据成功后才合并。

```text
安全校验 + 中央持续集成证据 + 合并请求策略
                  ↓
    当前 HEAD 的 PR Governance / CI Evidence / validate-merge 签名状态全部成功
                  ↓
         Action Worker 自动 squash 合并（精确 HEAD SHA）
```

被取消或过期的运行不得冒充成功证据。独立 AI Review 仅可作非阻断性建议，不是合并条件；不得要求第二名审核者、代码所有者 Review 或待处理 Review 线程结束后才合并。未获写入权限的外部 PR 仍须先通过对其代码执行权限的信任准入，这不是对可信维护者的第二人审核。

分支保护按 `policies/rulesets.json` 中的仓库分支记录生成：每条受治理分支拥有独立规则集、必需检查与合并队列；合并状态来自 `policies/gate-contract.json` 的“仓库 + 分支”记录。GitHub Actions 自检与业务仓库 App 状态由应用时的仓库身份选择。分支是否可发布 Stable/Beta 由其 `channels` 决定，而不是分支名称或默认分支身份；同一分支可同时承载两个渠道。仓库没有某条声明分支时，不要求创建。平台无法提供原生保护时，中央写入与合并路径必须保留对应验证。

### 仓库根目录防呆

根目录以 `AGENTS.md` 为智能体规则唯一入口，`CLAUDE.md` 统一使用英文指路句 `Read and follow [AGENTS.md](AGENTS.md) as the single source of agent rules; read it in full before modifying any code or document.`；不得另建 `AGENT_CONTEXT.md`、`AGENT_POLICY.md` 或其他规则文档。所有受管仓库的根 `AGENTS.md` 必须与 Action Worker 根 `AGENTS.md` **内容逐字一致**，不得各自增删规则或改成仅放链接；中央更新后由 `scripts/propose-dependency-update.ts` 通过既有 `audit-config-scope.yml` 自动下发小 PR，中央门禁逐字校验一致性。仓库/项目级规则作为 `AGENTS.md` 的补充写在各自 `docs/PROJECT_POLICY.md`，不得与中央 `AGENTS.md` 冲突；发生冲突必须人工确认，并在该文件内以**加粗标红注释**标明冲突内容后方可处理。仓库事实、边界与验收证据写在 `README.md` 与其他人读 `docs/` 文档中。机器阅读的文档（`AGENTS.md`、`CLAUDE.md`、`docs/PROJECT_POLICY.md`、`SKILL.md`、契约、策略、JSON、YAML、脚本与 CI 配置）必须用英文；人读文档用简体中文；提交正文用中文，PR 标题、代码、接口与日志用英文。npm 和 pnpm 根锁文件不得同时存在；非 Node.js 仓库不要求锁文件，子目录独立锁文件不在此规则范围。

中央实现：`node scripts/check-repository-root.mjs [repository-root]`（无需安装依赖）。Action Worker 自身的全部普通 PR、合并队列和主线 CI 都在现有 Change governance 步骤执行。受管公开下游仓库在现有中央 CI 的 Security 步骤复用同一脚本，以可信控制端检查目标提交；快速及完整 CI 均适用。不修改 DSH 纯净镜像、冻结历史或未授权私有仓库。

## 4. 平台保护

平台保护不可用时仍执行中央规则。

### ❌ 错误做法 / 反面教材

把提醒标签当作平台强制保护。

```text
merge-blocked 标签 → 已禁止合并
```

### ✅ 正确做法 / 规范范例

区分写入前保护与写入后隔离。

```text
公开仓库 → 原生保护 + 中央门禁 + 主分支来源审计
私有仓库 → 中央门禁 + 主分支来源审计
```

免费组织的私有仓库可能缺少强制分支保护。任何未经证明的主分支提交不得进入发布或部署链。

GitHub Free 组织的私有仓库还可能无法开启原生 `allow_auto_merge`；此时中央仓库设置应明确报告能力限制，但不视为其他设置失败。独立的 Action Worker 路径仍必须先验证当前 HEAD 对应的三项签名成功状态，使用受限 GitHub App 执行精确提交 squash 合并。受管 `fongap-ops[bot]` 仅当是真正 Bot 身份且分支来自本组织同一仓库时可直接进入 CI，不要求第二名审查者；未知机器人、外部 Fork 继续保留可信准入。

## 5. 规则修改

单人维护，由所有者明确决定门禁变化。

### ❌ 错误做法 / 反面教材

智能体自行调整、删除或放宽门禁。

```text
Agent 发现 CI 红叉 → 自行降低门禁 → 自动合并
```

### ✅ 正确做法 / 规范范例

修改 Action Worker 的门禁、权限、发布来源验证、分支保护及其执行代码之前，Agent 和其他自动化工具必须获得维护者对具体变更的**明确授权**，包括放宽、更换和删除规则。授权可以在对话或现有 PR 中直接作出，不需要第二名审核者、新增 Actions 工作流或另一套审批配置。没有明确授权时，仅允许提出建议和报告问题，不得自行更改相关代码或设置。

```text
发现问题 → 说明拟修改的门禁和影响 → 所有者明确同意
       → PR + 现有 validate-merge → 按授权范围完成合并
```

确认仅覆盖获批的变更范围；涉及额外放宽必须重新确认。保留 GitHub 原生分支保护，且不允许通过修改测试、工作流或脚本间接绕过门禁。这里的明确授权是人员和自动化执行纪律，不应误称为由 GitHub 原生 Ruleset 强制核验的第二套审批。

策略、测试、文档必须同时更新。

### ❌ 错误做法 / 反面教材

直接在单仓库修改共用规则。

```text
业务仓库设置 → 新增全局合并例外
```

### ✅ 正确做法 / 规范范例

只修改中央权威及相应测试。

```text
policies/repository.json
  → 治理合同测试
  → docs/02_REPOSITORY_GOVERNANCE.md
```

不得创建第二套仓库治理规则；主分支证明详见 `07_MAIN_WRITE_GUARD.md`。

每条受治理分支由仓库记录声明 `line_id`、`release_id` 与 `channels`；默认分支不附加 Tag 分支段，其他分支使用冻结的 `line_id`。不同发布线互不覆盖版本序列，也不能把一条线的发布冒充为另一条线。治理脚本先读取仓库实际分支状态；缺少声明分支时不要求创建。分支巡检不创建、不删除、不更新受管分支；代码流转必须经过相应 PR 或已授权恢复流程。

规则集详细响应的 `bypass_actors` 需要具备规则写权限的读取身份。仓库设置与 Beta 发布复用现有 `admin-ops` 管理凭据，仅对政策允许的仓库规则集执行精确 GET；其他 API 使用独立最小权限 App。缺失字段或读取权限时拒绝执行。普通 main 合并、main 审计、正式发布、沙箱及 Agent 不接收该凭据，管理凭据不作为合并、发布或状态签发令牌。

开发分支初始化与跨分支授权入口已随开发分支退役移除；默认分支写入审计与历史恢复能力保留。管理员凭据仍沿用既有 `admin-ops`，不创建额外 Environment、不修改现有审批规则。
