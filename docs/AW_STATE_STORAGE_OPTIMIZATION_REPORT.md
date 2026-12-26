# aw-state 状态存储与仓库容量优化 — 一页纸交付报告

基线：`origin/main @ dcb504ba`，`origin/aw-state @ f1b43d5e`（2026-12-26 实测）。
施工分支：`refactor/aw-state-storage-optimization`。本优化只降低未来增长，不删改现有历史。

## 1. 根本原因与源码证据

| 证据 | 实测 / 源码 |
|---|---|
| GitHub 报告容量 | 123,605 KiB ≈ 120.71 MiB；本地对象库 122.33 MiB |
| aw-state 独占 Git 历史 | 110.56 MiB（115,931,631 B），占本地对象库约 90.5% |
| 状态提交 | 1,475 次（近 7 天 792 次），无变化 tree-identical 提交 0 次 |
| 当前快照 | 19 文件、0.84 MiB（11 个 `state/v1/*.json` + 7 个 Badge + `.keep`） |
| 单文件热点 | `state/v1/repo-e7c89c…json`：546 版本、104.04 MiB 历史、当前 348,378 B |
| 增长估计 | 约 13.23 MiB/天 |
| 加密放大 | `scripts/task-state.ts:199-238` `sealBytes` 每次 12 字节随机 IV；`scripts/state-ledger.ts:1418-1437` 将整份 JSON 重新加密并 base64 封装，Git 无法对随机密文做 delta 压缩 |
| 单文档上限已触顶 | `STATE_LEDGER_MAX_PLAINTEXT_BYTES = 256 KiB`；热点密文 348,378 B ≈ 256 KiB 明文 + 35 B 头/base64 膨胀，新任务写入接近拒绝边界 |

结论：现有语义去重（`stateLedgerContentFingerprint`）与生命周期清理（`maintainStateLedger`）已生效，
膨胀来自「大文档整体重加密 + 随机 IV + 无压缩 + 无分片」，而非重复的无意义提交。

## 2. 优化前后状态存储架构

```mermaid
flowchart LR
  subgraph Before["Before: V3 单文件整体重加密"]
    A1["逻辑文档<br/>tasks/leases/budgets/dedupe<br/>terminal/recovery/dsh_upstream"]
    A2["JSON.stringify"]
    A3["AES-256-GCM<br/>随机 IV"]
    A4["state/v1/repo-&lt;digest&gt;.json<br/>348 KiB 密文 / 每次全量重写"]
    A1 --> A2 --> A3 --> A4
  end
  subgraph After["After: V4 压缩 + 核心/归档双分片"]
    B1["确定性序列化 + 语义指纹去重"]
    B2["gzip level 6<br/>≥1 KiB 且节省≥10% 才启用"]
    B3["AES-256-GCM<br/>随机 IV + payload 绑定 AAD"]
    B4["核心分片 repo-&lt;digest&gt;.json<br/>tasks/leases/budgets/dedupe"]
    B5["归档分片 repo-&lt;digest&gt;-archive.json<br/>terminal/recovery/dsh_upstream"]
    B1 --> B2 --> B3
    B3 --> B4
    B3 --> B5
  end
```

## 3. 实际代码与配置变更

- `scripts/task-state.ts`：`SealKind` 新增 `state-ledger-v4`；`sealBytes`/`openBytes` 支持可选 AAD 扩展（仅合法短 ASCII，禁止 NUL），V1–V3 AAD 保持不变。
- `scripts/state-ledger.ts`：
  - Schema V4，envelope 增加 `payload: "raw"|"gzip"`；解压受 `maxOutputLength = 256 KiB` 与长度上限保护；V1–V3 继续可读并就地迁移。
  - `StateLedgerStore` 透明拆分为核心/归档分片：单任务更新仅写核心；归档优先写入且幂等，核心 CAS 切换保证崩溃恢复不丢终态摘要；`listShards` 仅返回核心，`listEntries` 包含全部物理文件。
- `scripts/governance-ledger-cli.ts`：`capacity` 输出单列 `archive_shards`/`archive_bytes` 与每分片 `archive_encrypted_bytes`，快照总量仍覆盖全部物理文件。
- `scripts/state-history-audit.ts`：新增分片数量、payload 分布（gzip/raw/legacy）、近 7 天独占对象字节，复用现有每周一审计工作流，不产生状态写入。
- `tests/state-ledger.test.ts`、`tests/state-sharding.test.ts`、`tests/state-storage-capacity.test.ts`：覆盖压缩往返、V1–V3 迁移、篡改/AAD/解压上限、单分片更新、多分片崩溃恢复、无变化零写入与 Git Pack 对照。
- `docs/STATE_LEDGER_LIFECYCLE.md`：补充 V4 格式、分片契约、迁移与回滚边界。

## 4. 容量与性能实测对照

脱敏样本（360 任务，约 362 KiB 明文）、相同 49 步事件序列、两个临时 Git 仓库 `git repack -ad`：

| 指标 | V3（优化前） | V4（优化后） | 变化 |
|---|---:|---:|---:|
| 新增 Git Pack 容量 | 11,514,880 B | 1,013,760 B | **-91.20%** |
| 压缩后结构化 JSON | 361,832 B | 10,696 B（gzip 6，0.93 ms） | 2.96% |
| 无变化写入 | — | 0 次写 | 达标 |
| 单任务更新影响范围 | 整份文档 | 仅核心分片，归档 Blob 不变 | 达标 |

容量占比（优化前 aw-state 独占历史 vs 其他）：

```text
aw-state 独占历史  110.56 MiB  ████████████████████████████████████████  90.5%
其他对象 / main     11.77 MiB  ████                                        9.5%
```

资源权衡：每次读取由 1 次 GitHub Contents GET 变为 2 次（核心 + 归档），写入通常为 1 次（仅核心变化），
仅在归档变化时额外 1 次；无新增框架、服务或密钥。

## 5. 安全与可靠性验证

- 随机 IV、GCM 认证标签、AAD 绑定格式与 payload：密文篡改、payload 混淆、跨仓库/分片重放均失败关闭。
- 解压安全：`maxOutputLength` 与明文上限拒绝损坏/超限 gzip，无明文日志或临时文件泄露。
- 并发与恢复：核心分片 CAS 重试、租约/去重/预算/终态摘要语义与现有测试一致；归档先写保证崩溃后幂等恢复；核心写瞬时非 CAS 故障仅有限重试核心交换，不重跑业务 `mutate` 或归档写。
- 定向测试：`state-ledger` 22/22、`state-sharding` 3/3、`state-storage-capacity` 2/2、
  `state-history-audit` 1/1、DSH 与治理恢复相关 36/36 全通过；`npm run typecheck`、`npm run lint` 通过。
- 全量 `npm test`：1609 项，1560 通过，39 失败，10 跳过；39 项失败文件清单与施工前基线逐项一致，
  均为本机 Windows 环境限制（symlink EPERM、缺 Rust engine/bash/docker、BSD tar），无状态存储相关失败。

## 6. 已完成事项与剩余风险

已完成：P0 实测基线、P1 细粒度分片、P2 加密前压缩、P3/P4 既有机制复核、P5 兼容格式与迁移契约、
P6 周度审计指标扩展、P7 Git Pack 实测对照、P8 安全与回归测试。

剩余风险：
1. 生产 `aw-state` 尚未写入 V4；生产密钥仅存于仓库 Secret，本地无法解密生产密文或统计生产明文构成。
2. 切换期间不可新旧版本长期并行写同一分支；首次 V4 写入后不能直接回滚到旧版代码（旧版不识别 V4 与 `-archive`），须在静默窗口部署并前滚修复。
3. 全量 39 项 Windows 环境性失败需 Linux/CI 的权威 `validate-merge` 复核。
4. 读 API 请求翻倍，需在周度容量报告中持续观察。

## 7. PR、CI 与验收结果

施工分支 `refactor/aw-state-storage-optimization` 独立提交 PR，不修改 `main`、不删除历史、
不触发正式发布、不修改其他组织仓库。验收以中央 CI 与 `validate-merge` 为准。

## 8. 现有 Git 历史的独立治理建议

已产生的约 110.56 MiB `aw-state` 独占历史（热点单文件 104.04 MiB）无法由本优化回收。
建议作为独立授权任务评估：复用 `scripts/state-history-audit.ts` 与
`scripts/state-history-compact.ts` 的预演流程，在维护锁与静默窗口下使用
`--force-with-lease` 条件切换并保留 7 天恢复引用；注意 GitHub 不保证立即回收旧对象，
需观察服务端 gc。当前自动整理因缺少共享维护锁证明保持禁用，本任务未执行任何历史重写。
