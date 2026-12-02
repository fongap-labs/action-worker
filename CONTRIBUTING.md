# 贡献指南

本仓库是 fongap-labs 组织的治理中枢：中央 CI、PR 门禁、发布 / 部署流水线、任务执行与仓库设置都由它承载并分发给各业务仓库。

所有变更一律通过 Pull Request 进入 `main`（Squash merge）。组织级治理合同见 `docs/01_SHARED_GOVERNANCE.md`；本文只列贡献者立即需要的内容。

## 提交信息

- 提交（即 Squash merge 后的 PR 标题）使用 `type(scope): summary` 格式，类型只允许三种：`feat`、`fix`、`chore`。
- 破坏性变更用 `!`（如 `feat(api)!: drop the v1 protocol`）或正文中的 `BREAKING CHANGE` 脚注声明；安全、迁移等只用中文 CHANGELOG 条目的属性标注，不增加新类型。
- 摘要使用英文工程文本；标题须符合三类格式，不允许其他类型或图标前缀。
- Commit 标题和 PR 标题使用英文；Commit 正文和 PR 描述正文使用中文，说明修改原因与内容。
- 权威定义见 `docs/04_CHANGELOG_CONVENTIONS.md`；本仓库与中央 PR 门禁执行同一套规则，本地的 `.githooks/commit-msg` 与 `commitlint.config.cjs` 用于提前校验格式，CI 仍是唯一门禁。

文档、Agent 指令和维护说明使用简体中文；代码标识符、注释、日志、错误信息及技术接口使用英文。产品界面只提供 `zh-CN` 和 `en-US`，并通过统一资源管理。完整标准见 `docs/01_SHARED_GOVERNANCE.md`，各仓库不得维护重复翻译规范。

本地安装消息校验：

```bash
git config core.hooksPath .githooks
# 或使用 commitlint 做整段历史检查（无额外依赖安装，只有 npx 下载）：
npx --yes --package=@commitlint/cli@19 commitlint --from origin/main --to HEAD
```

## 变更记录

`feat`、`fix`、`chore` 都必须在 `CHANGELOG.md` 的 `[Unreleased]` 下新增匹配类别的中文条目（专用 `chore(release)` 只执行已记录条目的发布迁移）。类别固定为“新增、修复、维护”，摘要不超过 140 个 Unicode 码点；`# 更新日志` 与 `## [Unreleased]` 是固定标题，门禁禁止改名；禁止 `changelog.d/`。

## 合并请求

1. 常规开发从 `main` 创建 `feat/*`、`fix/*`、`chore/*` 分支。
2. 一个 PR 只有一个目标；PR 标题遵守上面的提交格式。
3. 本地验证：`npm run check`（typecheck + lint + 全量测试，需要 Node 24 与 `npm ci`）。

## 受治理保护的变更

改动以下内容时，先阅读 `docs/GOVERNANCE_CHANGE_CHECKLIST.md`，并在 PR 描述中说明影响面：

- `docs/`（组织治理与操作手册）、`policies/`、`contracts/`、`templates/`
- `.github/workflows/`（工作流的类、命名、并发与权限由测试固化）
- `scripts/` 中承担门禁 / 发布 / 部署责任的脚本

行为变更必须有测试覆盖；门禁语义只允许收紧（fail closed），放宽需要明确的治理说明。
