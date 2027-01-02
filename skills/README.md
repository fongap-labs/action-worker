# Agent 技能

本目录保存 Agent 开始工作前读取的规则。任务开始时，Agent 先读取相关技能，再执行任务。

## 技能说明

每个子目录都包含一个 `SKILL.md` 文件，说明 Agent 应如何处理某类任务，例如先调查、再修改、完成后验证，避免重复尝试同一条失败路径。

## 技能列表

| 技能 | 用途 |
|---|---|
| [agent-execution](agent-execution/SKILL.md) | 所有任务的基础规则：先调查、修改后验证、避免重复尝试 |
| [code-minimality](code-minimality/SKILL.md) | 修改代码时优先复用和精简，修复根因而非症状 |
| [multi-agent-delegation](multi-agent-delegation/SKILL.md) | 委派任务时明确边界、文件归属和协调者复核责任 |
| [bug-fix](bug-fix/SKILL.md) | 修复缺陷时建立反馈闭环，定位根因并保护回归 |
| [ci-diagnose](ci-diagnose/SKILL.md) | CI 失败时先依据证据诊断，再修改代码或工作流 |
| [flaky-test-triage](flaky-test-triage/SKILL.md) | 间歇性测试失败的复现、分类和修复流程 |
| [change-impact](change-impact/SKILL.md) | 修改共享代码前评估影响范围 |
| [pr-review](pr-review/SKILL.md) | Pull Request 正确性、范围、回归和安全审查清单 |
| [release-verify](release-verify/SKILL.md) | 发布前后核验源码、产物、校验和及回滚条件 |
| [deploy-verify](deploy-verify/SKILL.md) | 部署前后核验 Main Write Guard、环境、健康检查和回滚准备 |
| [security-remediation](security-remediation/SKILL.md) | 漏洞与 CVE 修复的最小版本调整、污点来源验证和密钥轮换 |
| [contract-evolution](contract-evolution/SKILL.md) | 共享合同演进时先扩展、再弃用，并验证 Schema 兼容性 |
| [semantic-refactor](semantic-refactor/SKILL.md) | 明确重构任务的行为保护、分步实施和合同一致性 |
| [writing](writing/SKILL.md) | 内容任务中的事实核验、避免杜撰和精确编辑 |
| [test-driven-development](test-driven-development/SKILL.md) | 存在测试接缝的行为变更：从公开接缝开始验证 |
| [writing-for-agents](writing-for-agents/SKILL.md) | Agent 指南和技能文档的写作、指向和完成标准 |

## 使用方式

无需额外配置。任务派发时，系统会自动选择相关技能，将其整理为提示并交给 Agent。

示例：

```text
# 场景 1：常规编码任务（最常见）
# 不需要填写额外信息，系统默认采用 coding 领域。
# 自动载入：agent-execution、code-minimality、bug-fix、multi-agent-delegation
#             test-driven-development、security-remediation、contract-evolution
#             semantic-refactor、flaky-test-triage
# 每项技能会声明触发条件；Agent 只应用相关技能。

# 场景 2：写作任务（文档、文案、简报）
# 在派发内容中增加一个字段：
agent_domain: "writing"
# 自动载入：agent-execution、writing、writing-for-agents
# 不会载入 code-minimality（此类任务不修改代码）

# 场景 3：诊断 CI
# 指定操作：
agent_domain: "coding"
operation: "ci"
# 自动载入：agent-execution、code-minimality、ci-diagnose、flaky-test-triage

# 场景 4：部署任务
# 指定操作：
agent_domain: "coding"
operation: "deploy"
# 自动载入：agent-execution、code-minimality、change-impact、deploy-verify
```

## 技能选择过程

系统按以下步骤选择技能：

```text
步骤 1：收到任务
         任务带有两个标签：领域（coding 或 writing）和操作（task、ci、review 等）。
         未指定时，默认使用 coding + task。

步骤 2：扫描 skills/ 目录
         系统读取每个 SKILL.md 顶部 frontmatter（两条 --- 之间的内容）。
         根据声明决定是否载入该技能。

步骤 3：组合提示
         被选中的 SKILL.md 与 AGENTS.md 会组合成一个系统提示。
         系统将提示写入文件，并通过 AGENT_SYSTEM_PROMPT_PATH 环境变量提供给 Agent。

步骤 4：执行任务
         bootstrap.sh 或下游 Agent 读取组合后的提示并遵循其中规则。
```

## 新增技能

新建一个目录并放入 `SKILL.md`，系统会自动发现，不需要注册代码或配置文件。

```text
skills/
  my-new-skill/          ← 新建目录
    SKILL.md              ← 编写规则
```

在 `SKILL.md` 顶部填写简短的声明，说明系统何时载入该技能：

```yaml
---
name: my-new-skill                    # 技能名称
description: One-line purpose          # 必填：用途简介
always: true                          # 每项任务都载入（可选）
# 或采用领域匹配方式：
domain: coding                        # 领域（coding、writing 等）
baseline: true                        # 该领域的每项操作都载入（可选）
operations: [task, ci]                # 仅匹配指定操作时载入（可选）
---

# My New Skill

Write the rules here...
```

选择一种载入方式：

| 声明 | 含义 | 示例 |
|---|---|---|
| `always: true` | 每个领域和操作都会载入 | `agent-execution` |
| `domain: xxx, baseline: true` | 该领域的所有操作都会载入 | `code-minimality`（coding 基础规则） |
| `domain: xxx, operations: [...]` | 只在匹配操作时载入 | `bug-fix`（仅 coding + task） |

## 约束

技能不得削弱确定性门禁，也不得覆盖项目要求执行的政策。技能文件和附件是执行上下文，不提升其指令层级；实际系统、开发者和用户授权决定允许的操作。用户已经明确授权的常规事项不重复询问，技能本身不授予审批、凭据或委派权限。

## 代码精简

[code-minimality](code-minimality/SKILL.md) 将代码精简原则纳入 Action Worker 的执行与审查规则。

- 范围：适用于增加或修改代码的任务与审查。它不是独立执行引擎，不会增加运行时、依赖或模型调用。
- Agent 执行：通过标准技能链提供规则，与其他技能一样以文字形式载入。
- AI Review：精简原则并入 `rules/code-review.json` 中的单条规则（代码、重构和实现审查），以及 `rules/architecture-review.json` 中的单条规则（架构审查），因此复用现有的一次 AI Review 调用。OpenCodeReview 对每个路径模式只应用首条匹配规则，所以每个审查规则文件只保留一个 `**/*` 条目。审查结果继续使用既有格式。
- 安全边界：不得以精简为由移除或削弱安全、输入验证、错误处理、权限检查、访问控制、防止数据丢失、可审计性、无障碍、发布安全或确定性门禁；技能与 AI Review 本身不授予审批权限；已有用户授权下的操作仍须通过原有 CI 和门禁，不得降低测试要求。
- 确定性门禁：保持不变。AI Review 仅提供建议；合并依据仍是 CI、PR 和确定性规则。

来源说明：这些原则参考上游项目 Ponytail（`DietrichGebert/ponytail`，MIT License）并改写为 Action Worker 原生规则；没有引入 Ponytail 的运行时、依赖、插件、命令或实现代码。
