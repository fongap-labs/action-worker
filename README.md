<div align="center">

# Action Worker

**Fongap Labs 的中央工程治理与任务编排基础设施。**

规范治理 · 任务调度 · 质量验证 · 安全审计 · 构建发布 · 状态追踪

<!-- README badges: generated centrally at fongap-labs/action-worker/governance/readme-badges. Do not edit colors locally. -->
[![CI](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Ffongap-labs%2Faction-worker%2Faw-state%2Fbadges%2Fv1%2Faction-worker%2Fmain%2Fvalidate-ci.yml.json)](https://github.com/fongap-labs/action-worker/actions/workflows/validate-ci.yml) [![License](https://img.shields.io/badge/License-MIT-005A9C?style=flat-square&labelColor=15171B)](LICENSE)

[项目定位](#项目定位) · [治理能力](#治理能力) · [系统架构](#系统架构) · [快速接入](#快速接入) · [项目治理](#项目治理)

</div>

## 项目定位

Action Worker 将组织共用的工程规则、执行编排和结果治理集中在一个控制平面，项目仓库保留自己的产品源码、专属配置及执行入口。它不承载下游产品业务，也不是产品运行时依赖。

**治理原则：** 单一权威规则、不可变源码、最小权限、信任域隔离；按变更范围和风险选择验证强度，以确定性证据决定放行，AI 仅作为可选辅助。

## 治理能力

| 能力 | 当前职责 |
| :--- | :--- |
| **规范治理** | 维护机器合同、策略、分支与变更规则；校验请求身份、授权与来源。 |
| **任务调度** | 接收事件及待执行任务，解析执行清单、运行器和任务计划；按策略取消、重试或去重。 |
| **质量验证** | 按风险选择快速或完整验证，中央调度项目测试与构建，汇总 CI Evidence。 |
| **安全审计** | 执行确定性安全门禁，隔离不可信代码与中央凭据，证明主分支来源。 |
| **构建发布** | 中央编排构建、打包、产物校验、来源证明及发布部署；项目提供专属脚本。 |
| **状态追踪** | 写回治理结论及执行结果，维护任务状态与 README 徽标、适用分支语言构成。 |

AI 审查在确定性门禁结论形成后提供建议，不替代放行。受控自愈目前包含故障发现、依赖修复流程及公开修复任务入库试点；通用自动根因验证、修复执行及恢复调度尚未闭环，详见[修复试点边界](docs/runbooks/repair-public-intake.md)。

## 系统架构

<div align="center">
<img src="docs/assets/architecture.svg" width="680" alt="Action Worker 工程治理：项目仓库提交执行意图，中央校验、规划和编排，隔离环境执行并回传证据，确定性门禁控制合并发布，AI 仅供辅助；状态和 README 由中央治理。">
</div>

中央负责统一规则、调度、安全与结果治理；项目仓库负责源码相关的测试、构建、打包和发布脚本。执行位置由中央按授权与 Runner 策略解析：公开仓库中央沙箱执行；私有仓库源码 CI 按现行接入策略在来源仓受控执行，中央接受经过验证的证据。

控制域不执行不可信的 PR 代码，沙箱不接收中央管理或生产凭据。详见[系统架构](docs/ARCHITECTURE.md)、[架构治理](docs/ARCHITECTURE_GOVERNANCE.md)及[执行合同](docs/EXECUTION_CONTRACT.md)。

## 快速接入

1. 根据[接入指南](docs/05_INTEGRATION_GUIDE.md)确认仓库授权与分支角色，以中央仓库策略为准。
2. 提供执行清单、项目脚本和适用测试；复用[标准通知模板](templates/bridge/notify-action-worker.yml)，仅转交真实 PR、分支、提交和执行事件。
3. 创建 PR，在 GitHub 检查目标提交对应的 CI Evidence、PR Governance 和 validate-merge；中央门禁通过后方可进入合并或后续发布链。

公开与私有仓库使用同一执行合同，凭据与执行位置有所不同；私有仓库根据[接入指南](docs/05_INTEGRATION_GUIDE.md)采用适用的私有 CI 路径，不直接套用公开仓库的源码检出方式。[发布部署指南](docs/06_RELEASE_DEPLOY_GUIDE.md) · [中央执行记录](https://github.com/fongap-labs/action-worker/actions)

### 本地验证

使用 `package.json` 指定的 Node.js 版本。开发时执行：

```sh
npm ci
npm run check
```

完整预检：`npm run preflight -- full`；Rust 引擎测试：`cargo test --manifest-path rust-engine/Cargo.toml`。详见[开发指南](docs/DEVELOPMENT_GUIDE.md)。

## 项目治理

| 分类 | 权威入口 |
| :--- | :--- |
| 工程规则 | [治理总览](docs/00_GOVERNANCE_OVERVIEW.md) · [共用治理](docs/01_SHARED_GOVERNANCE.md) · [主分支来源审计](docs/07_MAIN_WRITE_GUARD.md) |
| README 治理 | [编写规范与四类模板](governance/readme/README.md) · [徽标与语言统计](governance/readme-badges/README.md) |
| 接入与执行 | [执行合同](docs/EXECUTION_CONTRACT.md) · [运行器策略](docs/RUNNER_POLICY.md) · [工具链策略](policies/dependency-versions.json) · [测试包](docs/TEST_PACKS.md) · [发布部署](docs/06_RELEASE_DEPLOY_GUIDE.md) |
| 协作与安全 | [智能体指令](AGENTS.md) · [技能索引](skills/README.md) · [贡献规范](CONTRIBUTING.md) · [安全策略](SECURITY.md) |
| 版本与文档 | [MIT 许可](LICENSE) · [更新日志](CHANGELOG.md) · [完整文档索引](docs/README.md) |

保护分支通过 PR 更新，发布与部署须通过来源、产物与权限门禁，未经验证不得视为完成。
