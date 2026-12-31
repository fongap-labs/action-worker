# 贡献指南

Action Worker 是组织级中央治理仓库。保护分支通过 PR 更新；仓库分支角色由 `policies/rulesets.json` 定义，并根据目标仓库的现有分支应用。

PR 与提交标题使用 `<feat|fix|chore>(可选 scope): 英文摘要`；正文使用简短中文，只写变更和验证，存在风险或阻塞时再补充。`CHANGELOG.md` 只记录 `[Unreleased]` 中用户可见的功能和缺陷修复；已发布记录不得改写。

本地验证使用 `npm run check`。运行与变更相关的 Rust 检查时，使用 `cargo test --manifest-path rust-engine/Cargo.toml`。
