# aw-state 状态存储生命周期与容量治理

本文是 `aw-state` 数据分支的存储契约、保留规则、容量控制线和历史整理预演的权威说明。
`main` 保存治理规则与代码；`aw-state` 只保存当前必要的治理状态。

## 1. 架构与范围

- 状态账本：`scripts/state-ledger.ts`，每个受管仓库一个活跃核心分片 `state/v1/repo-<digest>.json`
  与一个低频归档分片 `state/v1/repo-<digest>-archive.json`，另有 `state/v1/dsh-upstream.json`；
  GitHub Contents API 的文件 SHA 是每个分片的 CAS 令牌。核心分片保存 `tasks`、`leases`、
  `budgets`、`dedupe`；归档分片保存 `terminal`、`recovery`、`dsh_upstream`。
  单任务更新只重写核心分片，未变化分片的密文与 Git Blob 保持不变。
- 加密：AES-256-GCM（`scripts/task-state.ts` 的 `sealBytes`/`openBytes`），每次写入使用随机 IV。
  因此**相同明文也会得到不同密文**，去重必须在加密之前按语义完成。V4 封装在确定性 JSON
  序列化与语义去重之后、加密之前使用运行时 `zlib.gzipSync`（level 6），仅对 ≥1 KiB 且
  压缩收益 ≥10% 的文档启用；`payload` 类型与格式版本绑定进 AAD，解压受
  `STATE_LEDGER_MAX_PLAINTEXT_BYTES` 上限保护。V1–V3 密文继续可读并在首次真实写入时
  就地升级为 V4，不维持双权威状态。
- 读写入口：
  - `scripts/governance-ledger-cli.ts`（`reconcile` / `reconcile-event` / `recover` / `recover-all` / `capacity`）
  - `governance/readme-badges/refresh-state.mjs`（Badge 状态，Git Data API + 非强推 ref 更新）
  - `scripts/dsh-upstream-discovery.ts` 等 DSH 状态调用方
- 事件驱动与私有仓库轮询补偿机制不变；本治理不新增数据库、Redis、服务器或第二套状态系统。

## 2. 实测基线（2026-12-23，只读测量）

| 指标 | 实测值 | 方法 |
|---|---|---|
| 当前状态文件数量 | 17（7 个 Badge JSON、`state/v1/*.json` 9 个、`.keep` 1 个） | `git ls-tree -r origin/aw-state` |
| 当前状态快照大小 | 709,934 字节（约 0.68 MiB） | `git ls-tree -r -l origin/aw-state` 求和 |
| 单仓库最大分片 | `repo-e7c89c…` 加密文件 349,394 字节 | 同上 |
| aw-state 提交数 | 1,125（分支创建于 2026-12-17，全部在最近 7 天内） | `git rev-list --count origin/aw-state` |
| 最近 7 天状态提交 | 1,125 | `git rev-list --count --since='7 days ago'` |
| 无实质变化提交比例 | **不可直接测量** | 状态已加密且 IV 随机，本地无生产密钥，无法比较明文；结构性事实是旧 `StateLedgerStore.update` 每次调用都会重新加密并提交 |
| aw-state 独占 Git 历史 | 90,040,011 字节（约 85.87 MiB 压缩对象） | `git rev-list --objects origin/aw-state --not origin/main` + `git cat-file --batch-check=%(objectsize:disk)` |
| 整个仓库容量 | GitHub `size` 99,086 KiB（约 96.8 MiB）；本地对象库约 98 MiB | `gh api repos/fongap-labs/action-worker` / `git count-objects -v` |
| API 请求次数 | **不可直接测量** | 仅有运行次数代理：近 7 天 `intake.yml` 2,500 次、`handle-pr-dispatch.yml` 2,500 次、`validate-ci.yml` 571 次 |
| 并发冲突及重试次数 | **不可测量（改动前）** | 重试计数没有写入日志；本次改动后 `reconcile` 输出 `retries`/`written` |

单分片历史版本（压缩对象只反映真实存储，明文大小需生产密钥）：

| 分片 | 历史版本数 | 历史 blob 逻辑字节 | 当前加密字节 |
|---|---|---|---|
| `state/v1/repo-e7c89c…json` | 493 | 91,313,526 | 349,394 |
| `state/v1/repo-c083d1…json` | 183 | 9,494,642 | 96,154 |
| `state/v1/repo-a1f9b7…json` | 154 | 8,155,108 | 91,898 |
| `state/v1/repo-aac005…json` | 168 | 7,173,476 | 77,422 |

估算的 aw-state 历史增速约 15.7 MiB/天（由实测独占历史与分支年龄推导，非承诺值）。

其他核查结论：

- `aw-state` **没有分支保护**（`gh api repos/fongap-labs/action-worker/branches/aw-state`：
  `protected: false`）。写入依赖 App 权限；修改保护规则需要组织管理员授权，本次未改。
- 没有任何工作流以 `aw-state` 的 push 作为触发器（所有 `push` 触发器都限定 `main`），
  因此状态更新不会递归触发 CI、发布或治理任务。该结论由 `.github/workflows/*.yml` 的触发条件扫描得出。

## 3. 写入去重（P1）

`StateLedgerStore.update` 在加密前比较新旧文档的语义指纹：

- 忽略仅有信封意义的 `revision` 与顶层 `updated_at`。
- 对象键先排序，字段顺序不构成变化。
- 任务、租约、去重、预算、恢复记录、DSH 与终态摘要的字段全部参与比较。
- 无实质变化时：不加密、不提交、不 Push，返回原版本号与 `written: false`。
- 加密随机性保持不变；并发冲突仍由 CAS 检测，重试时重新读取最新状态并重新判断是否需要写入。

Badge 刷新本来就按文档文本比较（`planState`），只在展示内容变化时提交；未变化的状态文件不会产生新提交。

## 4. 生命周期与保留规则（P2）

实现：`maintainStateLedger`（`scripts/state-ledger.ts`），在现有 `reconcile`/`recover`/`recover-all`
的同一次状态更新中执行，不新增常驻进程或工作流。

| 状态类型 | 规则 |
|---|---|
| Pending / Running / Retryable / Passed / Queued | 不清理 |
| 有效租约 | 不清理 |
| 过期租约 | 确认过期后清理 |
| 过期去重记录 | 清理；去重保留期不得短于实际重放窗口（当前默认 10 分钟由事件 TTL 决定） |
| 恢复记录 | 保留 7 天，且最多 200 条 |
| API 预算 | 规范化到当前窗口；连续 2 个窗口无活动且未暂停的记录清理 |
| Merged / Superseded 任务 | 7 天后转为最小终态摘要 |
| Failed 任务 | 30 天后转为最小终态摘要（保留截断的诊断原因） |
| 终态摘要 | 保留 180 天，最多 1,000 条；用于阻止旧事件重复执行外部操作 |
| DSH 终态候选 | 30 天后清理；标签观测最多 300 条 |
| Badge | 只保留当前有效的展示文档 |

同一 PR/合并组出现新 head 时，旧的非终态任务会被标记为 `Superseded`（有活动租约的除外，
交给恢复流程处理），从而不再被恢复流程无限重新排队。迟到的旧事件不会反向压制新 head：
只有“全新身份”才会触发该替换。

终态摘要仍会让重复事件得到 `already-merged`/`superseded`/`blocked-failed` 结果；
`valid_input_changed=true` 的失败重试可移除摘要并重新执行。

## 5. 容量控制（P4）

内部治理控制线（不是 GitHub 免费额度）：

| 指标 | 控制值 | 常量 |
|---|---|---|
| 单仓库状态明文 | 512 KiB 上限 | `STATE_LEDGER_MAX_PLAINTEXT_BYTES` |
| 单仓库状态明文预警 | 80% | `STATE_LEDGER_WARNING_RATIO` |
| aw-state 当前快照总量预警 | 5 MiB | `STATE_LEDGER_SNAPSHOT_WARNING_BYTES` |
| 整个 Git 仓库预警 | 300 MiB | `STATE_LEDGER_REPOSITORY_WARNING_BYTES` |
| 整个 Git 仓库专项治理 | 500 MiB | `STATE_LEDGER_REPOSITORY_GOVERNANCE_BYTES` |

区分：**明文大小**（解密后的 JSON，仅容量命令和写入时可见）、**加密文件大小**（Git blob）、
**当前快照大小**（aw-state HEAD 的全部文件）与 **Git 历史占用**（对象库）。
整个仓库容量包含 `main` 和其他 ref，不能全部归因于 `aw-state`。

检查命令：

```bash
node scripts/governance-ledger-cli.ts capacity           # 每分片明文字节、加密字节、快照总量、整库大小
node scripts/governance-ledger-cli.ts capacity --history # 另加 aw-state 相对 main 的提交数代理
node scripts/state-history-audit.ts "$PWD"               # 只读历史审计与整理预演
```

`.github/workflows/prune-stale-state.yml` 每周一 04:23 UTC 运行一次只读容量与历史审计
（复用现有维护工作流，不产生新的状态历史）。达到预警线时优先在常规维护中安全清理；
无法安全清理时输出明确告警，不截断有效状态，也不会因此停止所有治理任务。
单分片达到上限时，`sealStateLedger` 按现有安全失败策略拒绝写入。
当前上限为 512 KiB；兼容旧版账本写入器仍可能按 256 KiB 拒绝更大的文档，部署后应避免旧版写入任务与新上限写入重叠。

## 6. Git 历史安全整理（P5，受控自动化）

`aw-state` 是运行状态分支。`scripts/state-history-audit.ts` 只读地测量提交、无变化提交、
每路径版本、独占对象字节和当前快照，并生成整理预演：

- 新历史的树必须与审计时的树对象完全一致（内容寻址，可直接比较）。
- 需要先保存恢复引用与 bundle。
- 切换必须使用“旧 HEAD 校验”的条件更新；HEAD 变化就放弃。
- 不得强推、不得覆盖并发写入、不得保留大量备份分支、不得把明文写入日志或公开分支。

`scripts/state-history-compact.ts` 把整理做成受控自动化，默认**只预演**：

- 触发条件：aw-state 历史 ≥ 64 MiB 且整个仓库 ≥ 300 MiB，距上次整理 ≥ 30 天。
- 整理前要求：没有正在运行的状态写入工作流（`intake.yml`、`handle-pr-dispatch.yml`）；
  无法确认活动运行时拒绝执行。
- 维护锁：`refs/tags/aw-state-maintenance-<epoch>`，1 小时 TTL，陈旧锁自动清理。
- 恢复点：`refs/tags/aw-state-recovery-<epoch>` 指向旧 HEAD，保留 7 天后自动删除。
- 切换：`git push --force-with-lease=refs/heads/aw-state:<旧 HEAD>`，有任何并发写入即拒绝，不丢状态。
- 切换后验证远端 HEAD 与树对象，失败保留恢复点并告警。
- 模式：默认自动；`AW_STATE_HISTORY_COMPACTION` 可设 `rehearse`（只预演）或 `off`（关闭），留空即自动。
  需要覆盖时优先设在 `governance-policy` 环境变量（本任务已使用该环境），环境级优先于仓库级；
  默认无需任何手动设置。
- 切换后验证远端 HEAD 与树对象，失败保留恢复点并告警。

自动整理仍受条件切换保护：状态账本使用 Contents API CAS，Badge 刷新使用非强推 ref 更新，
DSH 写入也走同一账本。`--force-with-lease` 保证并发写入时拒绝切换，恢复点保证可回退；
GitHub 是否回收旧对象不作承诺。

人工流程（需要组织授权与维护窗口）仍可用：

1. 获取并持有维护锁，确认没有正在运行的状态写入者。
2. 记录 `aw-state` HEAD 与 tree；在本地创建恢复引用与 bundle。
3. 在隔离克隆中构造只含当前快照的替换提交，验证 tree 与快照清单摘要一致。
4. 使用带旧 HEAD 校验的条件更新切换分支；HEAD 已变化则放弃。
5. 验证账本读取/写入/去重/恢复与 Badge 刷新。
6. 解除维护锁，在安全窗口结束后清理临时恢复引用。
7. GitHub 不会保证立即回收旧对象；容量回收需观察后续 gc。

## 7. 测试与验收映射

| 编号 | 覆盖 |
|---|---|
| T01/T02 | `tests/state-ledger.test.ts`：相同状态不写，真实变化写入 |
| T03 | CAS 冲突重试后基于最新状态重新判断；有限重试仍会失败 |
| T04/T05 | `maintainStateLedger` 归档终态；终态摘要阻止重放；新 head 替换旧任务 |
| T06/T07 | `tests/governance-reconcile.test.ts`：孤儿任务恢复、租约过期 |
| T08/T09 | 预算与去重清理测试 |
| T10 | `tests/kit/readme-badges.test.mjs`：Badge 语义不变时不产生写入 |
| T11 | 容量测量与 80% 预警线测试 |
| T12/T14 | `tests/state-history-audit.test.ts`：只读审计、版本统计、整理预演不改变 ref |
| T13/T14 | `tests/state-history-compact.test.ts`：维护锁、恢复点过期清理、等价替换提交不移动原 ref |
| T15 | v1/v2 加密文档向 v3 兼容迁移；跨仓库/分片/密钥拒绝测试 |
| T16 | 私有仓库轮询补偿工作流未改动 |
| T17 | 迁移测试保证整理后可正常打开与更新 |
| T18 | GitHub 限流退避沿用 `scripts/status-write-retry.ts` 与 `github-api.ts` 的既有有界重试 |

## 8. 未完成 / BLOCKED 事项

| 事项 | 状态 | 原因 |
|---|---|---|
| 生产 `aw-state` 实际明文构成统计 | BLOCKED | 生产密钥只存在于仓库 Secret，本地无法解密；不输出密钥或私有数据 |
| 无实质变化提交比例的精确历史值 | BLOCKED | 同上；改动前没有明文可比，只能给出结构性分析 |
| API 请求与并发冲突的精确计数 | BLOCKED | 历史上没有聚合指标；本次改动只在 `reconcile` 输出中新增 `retries`/`written` |
| 生产历史重建 | 默认自动，可降级 | 条件切换、维护锁与恢复点已实现；变量 `AW_STATE_HISTORY_COMPACTION=rehearse` 只预演、`off` 关闭 |
| `aw-state` 分支保护 | 未修改 | 需要组织管理员权限；本次不改组织设置 |

## 9. V4 压缩与分片迁移（P1/P2/P5）

- **格式版本**：V1–V3 envelope 为 `{schema_version,shard,sealed}`，AAD =
  `state-ledger\0<namespace>\0<shard>`。V4 envelope 为
  `{schema_version:"4",shard,payload:"raw"|"gzip",sealed}`，AAD =
  `state-ledger-v4\0<namespace>\0<shard>\0<payload>`。随机 12 字节 IV 与 16 字节
  GCM 认证标签保持不变，密钥仍由 `AW_STATUS_KEYRING` 派生。
- **压缩边界**：确定性序列化 → 语义指纹去重 → gzip（≥1 KiB 且节省 ≥10% 才启用）→
  AES-256-GCM。`gunzipSync` 设置 `maxOutputLength = 512 KiB`，并拒绝损坏或超限输入；
  小文档跳过压缩，避免无收益开销。
- **分片迁移**：`StateLedgerStore.read` 自动合并核心与归档分片。`update` 在首次真实
  变更时按「先写幂等的归档分片，再以核心分片 CAS 切换」的顺序拆分旧单文件；若核心
  切换失败，重试会读取已写入的归档分片并幂等完成，不会丢失终态摘要或造成重复执行。
  只有业务内容变化的分片会加密和提交。
- **受控切换**：在维护静默窗口先停止全部旧版 `aw-state` 写入者，再部署包含本版本
  的 `main`。不建议新旧版本长期并行写同一分支；旧版无法解析 V4 envelope 与
  `-archive` 分片。首次 V4 写入后禁止直接回滚到旧版代码，需前滚修复或用兼容新版
  受控回写，切换后产生的业务更新不得丢弃。
- **容量对照**：`node --test tests/state-storage-capacity.test.ts` 用同一脱敏样本
  与同一 49 步事件序列在两个临时 Git 仓库上执行 `git repack -ad` 对照：
  V3 11,514,880 字节 → V4 1,013,760 字节，新增 Git Pack 降低 91.20%。
- **历史边界**：本优化只降低未来增长，不删除或重写现有 `aw-state` 历史；约
  110.56 MiB 独占历史的治理仍按 §6 作为独立授权任务处理。
