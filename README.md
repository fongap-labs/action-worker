<div align="center">

# 中央自动化工作器

Fongap Labs 的 GitHub 中央控制平面，统一负责 PR 治理、任务分发、AI 审查与发布部署治理。

<!-- README badges: generated centrally at fongap-labs/action-worker/governance/readme-badges. Do not edit colors locally. -->
[![CI](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Ffongap-labs%2Faction-worker%2Faw-state%2Fbadges%2Fv1%2Faction-worker%2Fmain%2Fvalidate-ci.yml.json)](https://github.com/fongap-labs/action-worker/actions/workflows/validate-ci.yml) [![License](https://img.shields.io/badge/License-MIT-376D9C?style=flat-square&labelColor=19283E)](LICENSE)

[快速开始](#快速开始) · [系统架构](#系统架构) · [接入指南](docs/05_INTEGRATION_GUIDE.md) · [文档导航](#文档导航) · [安全策略](SECURITY.md)

</div>

## 项目定位

业务仓库保留产品代码与专属规则；共用治理集中在本仓库。

| 职责 | 原则 |
|---|---|
| PR 与 CI | 以可信 CI 证据和确定性门禁决定合并；AI 审查仅供参考 |
| 任务分发 | 控制域校验身份与权限；不可信代码仅在隔离环境执行 |
| 发布与部署 | 校验不可变源码、构建产物与来源证明，阻断未经验证的发布 |
| 仓库治理 | 合同、策略、规则集中定义；仓库按授权能力接入 |

## 系统架构

```mermaid
flowchart LR
    subgraph Biz["业务仓库"]
        Trigger["PR / 任务 / 发布请求"]
    end

    subgraph Control["控制域：持有中央凭据，不执行 PR 代码"]
        Entry["中央入口<br/>工作流"]
        Rules["机器权威<br/>合同 · 策略 · 规则"]
        Engine["确定性引擎<br/>aw-engine · 脚本"]
        Gate{"可信 CI 证据<br/>+ 确定性门禁"}
    end

    subgraph Sandbox["沙箱域：执行 PR 代码，不持有中央凭据"]
        CI["中央 CI<br/>构建与测试"]
    end

    Review["AI 审查<br/>仅供参考"]
    Outcome["合并 / 发布 / 部署"]

    Trigger --> Entry
    Entry --> Rules
    Entry --> Engine
    Engine --> Gate
    Engine -->|隔离调度| CI
    CI -->|CI 证据| Gate
    Gate -->|通过| Outcome
    Gate -.->|通过后触发| Review
```

实现细节见[系统架构文档](docs/ARCHITECTURE.md)，长期边界见[架构治理](docs/ARCHITECTURE_GOVERNANCE.md)。

## 快速开始

### 接入仓库

1. 按[接入指南](docs/05_INTEGRATION_GUIDE.md)确认仓库已获授权。
2. 使用[标准通知模板](templates/bridge/notify-action-worker.yml)接入；入口、身份与权限以接入指南和现行策略为准，不从 README 复制凭据配置。
3. 创建 PR 验证中央 CI、PR Governance 与合并门禁；未完成验收不得视为放行。

扩展任务、发布或部署能力，见[执行合同](docs/EXECUTION_CONTRACT.md)与[发布部署指南](docs/06_RELEASE_DEPLOY_GUIDE.md)，不要复制中央工作流实现。

### 本地开发

Node.js 26.13.1（以 `package.json` 为准）：

```sh
npm ci
npm run check
```

完整预检使用 `npm run preflight -- full`；Rust 检查使用 `cargo test --manifest-path rust-engine/Cargo.toml`。规范见[贡献指南](CONTRIBUTING.md)与[开发指南](docs/DEVELOPMENT_GUIDE.md)。

## 目录结构

| 路径 | 用途 |
|---|---|
| `.github/workflows/` | 入口与工作流编排 |
| `contracts/`、`policies/`、`rules/` | 机器合同、确定性策略、审查规则 |
| `rust-engine/` | 中央执行引擎 `aw-engine`：策略、门禁、变更规划与安全校验 |
| `scripts/` | 未迁入 Rust 引擎的 GitHub I/O、运行时编排与引导入口 |
| `tests/` | 控制平面与受管仓库测试 |
| `skills/` | 智能体执行技能 |
| `templates/` | 接入与 README 模板 |
| `docs/` | 治理、架构与运维文档 |

## 文档导航

| 分类 | 入口 |
|---|---|
| 规则与治理 | [治理总览](docs/00_GOVERNANCE_OVERVIEW.md) · [共用治理](docs/01_SHARED_GOVERNANCE.md) · [主分支写入保护](docs/07_MAIN_WRITE_GUARD.md) |
| 接入与运维 | [接入指南](docs/05_INTEGRATION_GUIDE.md) · [执行合同](docs/EXECUTION_CONTRACT.md) · [发布部署指南](docs/06_RELEASE_DEPLOY_GUIDE.md) · [运行器策略](docs/RUNNER_POLICY.md) |
| 架构与开发 | [系统架构](docs/ARCHITECTURE.md) · [架构治理](docs/ARCHITECTURE_GOVERNANCE.md) · [开发指南](docs/DEVELOPMENT_GUIDE.md) · [测试包](docs/TEST_PACKS.md) |
| 协作与变更 | [智能体指令](AGENTS.md) · [技能索引](skills/README.md) · [贡献指南](CONTRIBUTING.md) · [更新日志](CHANGELOG.md) |

完整列表见[文档索引](docs/README.md)。

## 贡献与安全

- 保护分支通过 PR 更新；标题保留 `feat`、`fix`、`chore` 分类，日志要求见[贡献指南](CONTRIBUTING.md)。
- 治理变更须同时满足机器合同、策略与 CI 校验；不以人工审查代替 CI 门禁。
- 安全问题勿公开披露，使用[私密安全报告](SECURITY.md)；许可证为 [MIT](LICENSE)。
