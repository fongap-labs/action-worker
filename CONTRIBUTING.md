# 贡献指南

Action Worker 是组织级中央治理仓库。保护分支通过 PR 更新；仓库分支角色由 `policies/rulesets.json` 定义，并根据目标仓库的现有分支应用。

PR 标题保留 `feat`、`fix`、`chore` 分类，供变更分类与发布流程使用。只有用户可见的功能和缺陷修复需要在 `CHANGELOG.md` 的 `[Unreleased]` 区域记录；维护、CI、测试、重构及文档变更无需记录。

本地验证使用 `npm run check`。运行与变更相关的 Rust 检查时，使用 `cargo test --manifest-path rust-engine/Cargo.toml`。
