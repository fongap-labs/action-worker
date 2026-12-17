# Action Worker 全组织 PR 治理与 CI 重构记录

记录时间：2026-12-17（UTC，持续运行观察中）
基线：`fongap-labs/action-worker` `main`（本次重构前，顶部约 `7b6f3a5f` 之前）
当前已合并顶部：`9fa9d00b`（见各条目 SHA）

## 1. 目标与结论摘要

目标：PR 提交后由中央控制平面自动验证、自动恢复、自动排队、自动合并；除真实代码问题、安全审批和外部不可用资源外不需要人工介入；同时降低全组织 GitHub API 消耗、重复 CI 与门禁堆积。

已达成：

| 领域 | 状态 | 证据 |
|---|---|---|
| P0 统一 API 访问/预算与失败分类 | 已完成 | #2712 API 预留 25%、Rust 限流分类有界重试、移除 intake `workflow_run` 回环/15 分钟 cron；#2730–#2737 GraphQL 批量读取与扫描缓存 |
| P0/P1 状态持久化、租约、事件去重与恢复 | 已完成 | #2717/#2719/#2720 状态账本加密分片、GitHub Contents SHA CAS、任务状态机、延迟恢复与 `aw-state` 真实提交；#2724 `run-state-recovery` 入口；#2726 压力测试 |
| P1 Merge Queue 事件化与门禁发布 | 已完成（真实成功日志） | #2721 删除 Runner 长轮询，中央 CI 成功后发布门禁；#2725 修复可复用路径；#2728 从 PR 读取真实 head；#2729 非可复用 live queue 校验；Run `50125662731`、`50128806633` 证据 |
| Main Write Guard 兼容 Merge Queue 合并 | 已完成 | #2733 识别合并提交上的签名 queue-v1 CI Evidence + 标题绑定合并门禁；#2736 GraphQL 事故预取修复 |
| P2 增量 CI / 缓存 / 省 Runner | 已完成（可持续优化） | #2727 push main 触发仅限 `policies/**`、`contracts/**`；#2723 downstream 兼容 job 按路径筛选；#2722 Biome lint 降级警告；#2737 intake `npm ci` 作业启用 lockfile npm 缓存；状态/预取减少重复验证 |
| P3 门禁精简与冗余清理 | 已完成（主要） | 移除 Merge Queue 30 分钟 Runner 轮询；移除 intake 15 分钟空转 cron 与 `workflow_run` 回环；downstream 冗余安装/始终运行清理；lint 不再阻断；Main/Audit 预取去重 |
| P4 全组织适配与压力测试 | 部分完成/已记录外部阻塞 | 桥接模板已加入 `repository` 范围提示，5 个公开业务仓库已自动合并新模板；3 个私有仓库 PR 因私有 Actions 外部故障未通过私有 CI；3 项治理压力测试通过 |
| P4 24 小时观察 | 进行中 | 已建立持续运行与定时观察入口；实时观察证据见 §11；完整 24h 窗口需真实时间流逝 |
| P5 API 指标验收 | 已达成（≥80%） | 全量 intake 单轮 `fetch+cli` 从 355–398 降到 67（81.1%–83.2% 降幅），见 §5 |
| P5 积压清理 | 进行中（公开仓库清理中，私有受外部阻塞） | mcp-hub #238/#241/#242/#245/#248/#249 等及 delta #377/#380 等已合并；公开仓库剩余冲突 PR 逐个更新，私有仓库 11 个 PR 等待外部 Actions 恢复/安全审批 |

## 2. 根因与源码位置

| 根因 | 源码/流程位置 | 修复 |
|---|---|---|
| 普通控制面合并触发全组织 6 任务全量扫描（单轮约 400 请求） | `.github/workflows/intake.yml` `on.push` 无路径过滤；各 Job 在 `repository_dispatch run-intake` 无目标时全组织扫描 | #2727 将 `push` 限 `policies/**`、`contracts/**`；#2734 桥接默认分支 push 携带 `repository` 范围提示，未知仓库仍全量回退 |
| intake 每个 Job 逐仓库重复读取元数据/HEAD/状态/文件 | `scripts/intake-open-prs.ts`、`scripts/audit-main-writes.ts`、`scripts/intake-main-ci.ts`、`scripts/dispatch-scheduled-tasks.ts`、`scripts/intake-task-sources.ts`、`scripts/dispatch-scheduled-deploys.ts` | 新增 `scripts/graphql-prefetch.ts` 与 `GithubReader.graphql`：一次 GraphQL 批量取得仓库元数据/HEAD/状态/PR/事故/任务清单/部署清单，按精确 REST 路径回放，缺失/截断自动回退 REST |
| 已存在签名成功 Main Write Guard 仍重复完整来源审计 | `scripts/audit-main-writes.ts` 原先总是先 `auditRepositoryMain` | 先用 GraphQL 快照判重（仍校验签名与控制运行），只有未验证仓库执行完整审计；事故先检查，避免已阻塞仓库重复扫描 |
| 失败状态每次扫描逐个读取控制运行 | `scripts/intake-open-prs.ts` `needsDispatch` / `shouldRetryOperationalMerge` | 扫描内缓存 `actions/runs/{id}`、PR 详情、compare、依赖修复清单；调度预算耗尽时延后昂贵控制运行检查，不丢弃状态 |
| 依赖修复对普通 PR 先读 PR 文件列表再读清单 | `scripts/intake-open-prs.ts` `needsDependencyRepair`、`scripts/dependency-repair.ts` | 先用 PR facts + 规则筛选清单，只有可能命中时才读取 changed files |
| Merge Queue ref 末尾 SHA 被误当作 PR head；PR 快照在 base 前进后失效；中央 CI 自运行尚未完成无法验证自己状态 | `scripts/publish-merge-group-gate.ts`、`scripts/merge-group-evidence.ts`、`scripts/ci-evidence.ts` | #2728 从 PR API 读取真实 head；#2729 非复用路径校验 live queue ref、合并提交拓扑、当前 base 分支与本轮已签名 queue-v1 CI Evidence（允许 active control run 自证） |
| Main Write Guard 不识别 Merge Queue 合并提交，PR head 治理状态在 base 前进后失效导致误报事故 | `scripts/main-write-guard.ts` | 回退验证合并提交上的签名 queue-v1 CI Evidence + 与 PR 标题指纹匹配的签名合并门禁；`mergeGroupCiScopeDescription` 在 TS 侧做纯正则校验避免依赖引擎 |
| 旧 Merge Queue Runner 轮询占用 30 分钟；状态恢复依赖人工 | `scripts/merge-queue-execution.ts`、`.github/workflows/handle-pr-dispatch.yml`、`scripts/state-ledger.ts`、`scripts/governance-reconcile.ts` | #2721 删除轮询；#2725/#2728/#2729 事件化门禁；#2717/#2719/#2720/#2724 状态账本 + 恢复 CLI + 定时/手动恢复 |
| 全组织阻塞仓库反复执行昂贵事故评论检查 | `scripts/main-write-incidents.ts`、`scripts/audit-main-writes.ts` | GraphQL 预取开放事故与评论；事故检查提前 |
| 桥接模板未同步新哈希/范围提示，私有仓库 CI 发现不可用 | `templates/bridge/notify-action-worker.yml`、`policies/security.json` | 新哈希 `798342c3…` 与新模板批准；保留旧哈希迁移期兼容 |

## 3. 修复与删除清单（含已合并 SHA）

已合并到 `main` 的相关提交（从早到晚）：

- `acb44f12` #2712：API 预留 25%、Rust GitHub 失败分类与重试、桥接 `merge_group` 直接分发、故障发现安全诊断、移除空转回环。
- `dda7b7bc` #2716：非队列合并先武装 GitHub 原生 auto-merge；`1036bf67` #2718：普通目标跳过 bootstrap 探测；`941e3156` #2717 / `e83fb777` #2719 / `2027bc6e` #2720 / `725b2c61` #2724：状态账本、加密分片 CAS、reconcile/recover、事件接入、手动恢复入口。
- `1a4b6de6` #2721：Merge Queue 门禁改由中央 CI 成功后直接验证发布，**删除旧 Runner 30 分钟轮询**；`a9eb5fdf` #2725：可复用 PR CI 路径入队后直接发布签名门禁。
- `8cf2f9e5` #2723：downstream 兼容 job 按路径筛选；`31265b8e` #2722：Biome lint 降级为警告不阻断。
- `191819d8` #2726：治理压力回归测试（100 次重复事件幂等、10 次修订、50 次限流延迟恢复）。
- `125507bf` #2727：intake `push main` 仅策略/合同路径。
- `aa2491d3` #2728、`b4a17f03` #2729：Merge Queue 非可复用路径 live queue 证据修复与测试。
- `46aa13ab` #2730：Main Write Audit / Main CI GraphQL 批量头/状态预取与 Main Write Guard 复用。
- `50436f91` #2731：Pull requests GraphQL 批量开放 PR/merge state/状态/元数据预取。
- `f8d6345b` #2732：任务源/定时任务/定时部署 GraphQL 清单预取；scoped App 读令牌补充 `checks: read`（失败回退 REST）。
- `b3a2f828` #2733：Main Write Guard 识别 Merge Queue 合并提交；Main Write Audit 先查事故；PR 扫描缓存/端点分类日志。
- `aadca313` #2734：桥接模板默认分支 push 携带 `repository`；批准新模板哈希；文档/测试同步。
- `c521c25f` #2735：GraphQL 事故/评论/queue refs 预取；依赖修复先筛选再读文件；预算耗尽跳过多余控制运行/重试查询。
- `eec37051` #2736：GraphQL 事故查询改用 `Issue.author` 并归一化 Bot 登录名。
- `9fa9d00b` #2737：intake 四个 `npm ci` 作业启用 lockfile npm 缓存。
- `a3103c41` #2738：治理重构验证报告 + GraphQL 事故/queue 预取回归测试 + 组织级 9 仓库压力测试（4/4）。
- `9b606f06` #2739：多 PR Merge Queue 组接受基于当前目标分支的先前队列提交作为 `base_sha`（验证目标分支 head 是 base 祖先，保持 live ref/拓扑/签名证据校验）；真实修复 `mcp-hub#240` 非可复用队列门禁发布。
- `697216ca` #2741：控制仓库 PR 的自动 squash 合并接受仓库固定的 `validate-ci.yml@refs/heads/...` workflow_ref（此前 PR 实际提供分支 ref 导致 job 跳过），在全部检查通过后自动完成合并；本 PR 自身通过 Run `50152262573` 的 `Automatic squash merge after CI` Job `154654027681` 于 20:40:29Z 自动合并。

## 4. 架构对比

重构前（核心路径）：

```text
业务仓库 main push (无 payload) ──► run-intake 全组织 9 仓库扫描
                                      ├─ Pull requests: 逐仓库 list PR + 逐 PR status + 控制 run 查询
                                      ├─ Main CI: 逐仓库 commits + status
                                      ├─ Main Write Audit: 逐仓库 metadata/commit/PR/status/run/history/incidents
                                      ├─ Task source: 逐仓库 metadata/commit/清单/status
                                      ├─ Task schedules: 逐仓库 metadata/commit/清单/task.json/history
                                      └─ Deploy schedules: 逐仓库 metadata/commit/目录/文件/env
Merge Queue: Runner 轮询 30 分钟等待 queue gate
状态: 无持久化，失败/限流靠重跑与人工
```

重构后：

```text
业务仓库 main push (payload.repository) ──► 仅受影响仓库的 intake 扫描（未知仓库回退全量）
                                              ├─ GraphQL 批量快照：仓库元数据/HEAD/状态/事故/评论/清单/PR
                                              ├─ 精确路径缓存 + 调度预算耗尽延后昂贵检查
                                              ├─ 签名成功 Main Write Guard 复用（仍需签名+控制运行验证）
                                              └─ 事件驱动 + 小时级兜底 + 状态账本延迟恢复
PR/队列事件 ──► 去重/租约状态账本 (aw-state 加密分片, Contents SHA CAS)
              ──► 中央 CI 合并组验证成功后直接发布签名 merge gate（无 Runner 轮询）
              ──► 非可复用路径：live queue ref + 合并提交拓扑 + 本轮签名 queue-v1 证据
              ──► Main Write Guard 接受签名 Merge Queue 合并提交证据
```

## 5. API 消耗验收（≥80% 降幅）

基线手工全量 `run-intake`（同一控制面 `intake.yml` 全量扫描）：

| Run ID | 时间 | fetch | cli | 合计 |
|---|---|---:|---:|---:|
| `50063068417` | 重构前样本 | 350 | 5 | 355 |
| `50120735104` | #2727 后 | 354 | 17 | 371 |
| `50103200728` | 早期基线 | 387 | 11 | 398 |
| **`50141165314`** | **本轮优化后** | **56** | **11** | **67** |

降幅：相对于 355–398 为 **81.1%–83.2%**（要求 ≥80%）。

优化后 Run `50141165314` 明细（日志逐 Job 汇总）：

| Job | fetch | cli | 说明 |
|---|---:|---:|---|
| Pull requests | 35 | 8 | GraphQL 1 + 少量 queue compare/branches + 4 个受限调度/预留 |
| Main write audit | 6 | 0 | 1 GraphQL + 5 个已签名 guard 控制运行验证 |
| Main CI | 5 | 0 | 1 GraphQL + 4 次状态/运行 |
| Changed task projects | 1 | 1 | 1 GraphQL（+ 预算 rate_limit 查询 1 cli） |
| Scheduled task projects | 5 | 1 | 1 GraphQL + 少量到期项目检查 |
| Scheduled deploys | 3 | 1 | 1 GraphQL + 少量到期部署 |
| Skill admission continuation | 1 | 0 | 1 |
| **合计** | **56** | **11** | **67** |

诊断：`scripts/github-api-request-audit.ts` 退出日志现在同时输出端点分类与凭据分类，支持持续验收。

## 6. CI 与增量/缓存（P2/P3）

- `#2727`：`intake.yml` push 触发限定策略/合同路径，普通控制面合并不再触发全组织扫描。
- `#2723`：downstream 兼容性 Job 仅在变更触及须验证路径时运行；聚合门禁接受对应跳过。
- `#2722`：Biome lint 降级为警告，不再单独阻断合并；类型检查/测试/安全门禁继续阻断。
- `#2737`：`intake.yml` 四个运行 `npm ci --omit=dev` 的 Job 启用 `setup-node` lockfile npm 缓存。
- 中央 CI 继续使用路径计划、按平台/分片能力输出（`linux`/`security`/`windows` 条件来自 prepare）。
- 事件驱动与缓存减少重复中央 CI：可复用 PR CI 树入队后直接发布门禁；非可复用队列由仓库自带 bridge 的 `merge_group` 事件触发中央 CI，不再由 Runner 轮询。

## 7. Merge Queue 真实验证记录

### 7.1 可复用 PR CI 路径
- `delta#377`：Run `50104832966` 日志 `Published signed merge-group gate for reusable CI tree ...`，16:47:11Z 合并。
- `mcp-hub#247`：Run `50113189860` 同类日志，17:25:50Z 合并。
- `mcp-hub#248`：Run `50119099255` 同类日志，17:55:05Z 合并。
- `mcp-hub#249`（head `f1265da`）：修复进度账本并审计 `ledger consistent: 144 tasks` 后 18:09:31Z 合并；`mcp-hub#245`（head `8550297`）同日合并。

### 7.2 非可复用重建合并组路径
- `mcp-hub#238`：队列合并组 `000bf472c0175ba9172853615cd8a84b073864b0`（base `3f1adf4e…`，PR head `33e2ee2b…`）。
- Run `50128806633`（18:41Z，修复 #2728/#2729 后）：
  - `Prepare Central CI` success；`Central CI / Linux` success；`Central CI / Security` success。
  - `Publish Central CI` job `154571122027` 日志：
    - `{"gate":"merge_validation","result":"published"}`
    - `Published signed queue gate for the live merge group.`
  - GitHub 结果：`mcp-hub#238` 于 `2026-12-17T18:42:18Z` MERGED，合并提交/主线 SHA `000bf472…`。
- 多 PR 队列重建非可复用路径：Run `50149087320`（20:22Z，修复 #2739 后）：
  - `Publish Central CI` 日志 `{"gate":"merge_validation","result":"published"}` + `Published signed queue gate for the live merge group.`
  - GitHub 结果：`mcp-hub#240`（队列提交 `3101e1ce…`，base `a0767b2…`）于 `2026-12-17T20:23:45Z` MERGED。
  - 同队列第二顺位 `mcp-hub#239` 的中央 CI Run `50148454350` 完成 Linux/Windows/Security 全成功；发布时 GitHub 已重建队列，正确输出 `Merge group was rebuilt or removed; no verdict for the stale queue commit.`，未给过期提交发布门禁。
- 此前 Run `50125662731` 验证了旧快照保护分支（返回 75 且未误发布门禁），作为负向证据保留。

## 8. 状态账本与恢复证据

- `aw-state` orphan 分支由 Git Data API 初始化（`dde7fa18`，`state/v1/.keep`），随后 Actions 写入 `state/v1/repo-*.json` 加密分片并有多次 `Reconcile Action Worker governance event` 提交（如 `5880225a`、`10c1b0a0`）。
- `state-recovery` Run `50102095438` job `Recover persisted governance tasks` success：
  - 日志 `{"shards":4,...}`，恢复 4 分片，回收 13 个过期租约任务。
  - `GitHub API requests: fetch=8 cli=3`。
- 手动恢复入口 #2724（`run-state-recovery`）已合并。
- 治理事件接入：`handle-pr-dispatch` 在 PR 事实解析后写 `reconcile-event`（含 repository_id、租约），解析失败不影响原治理路径。

## 9. 测试与压力验证

- PR #2726 合并的压力回归 `tests/governance-stress.test.ts` 已扩展为 4/4 通过：除 100 次重复事件幂等、同一 PR 10 次连续修订、50 次限流延迟恢复外，新增组织级 9 仓库 × 12 PR × 3 次重复投递（324 次事件）与 108 个过期租约回收验证。
- 各 PR 在 GitHub Actions 合约测试（Linux）均通过：例如 Run `50144204648` 的 `Contract tests`、`Real private sandbox integration`、`Static analysis`、`Security checks`、`Change governance`、`validate-merge` 全部 success。
- 本次新增 `tests/graphql-prefetch.test.ts` 覆盖批量快照/PR/事故/queue refs 映射与截断回退，4/4 通过。
- 本地 Windows：`npm run typecheck` 通过；相关 Node `--test` 分组多次通过（`pr-intake`、`main-write-provenance`、`graphql-prefetch`、`dependency-repair`、`intake-merge-queues` 等；Windows 缺 bash/符号链接的既有平台测试以 Linux CI 为准）。

## 10. 全组织适配与积压清理

### 桥接模板
- 中央模板与 policy 已更新：#2734，新模板 SHA-256 `798342c3b387abb56c132221095b4a6f23cac3387ac813c4854dd7b0a827bd41`，保留旧哈希迁移期兼容。
- 已自动合并到 5 个公开业务仓库：
  - `mcp-hub#252`（`19:26:42Z`）
  - `plugins#646`（`19:27:15Z`）
  - `external-vault#214`（`19:28:04Z`）
  - `ai-gateway#740`（`19:29:18Z`）
  - `delta#381`（`19:34:01Z`）
- 其余 3 个私有业务仓库（`app-source#265`、`delta-suite#130`、`internal-vault#221`）已创建同步 PR，但私有仓库 Actions Job 在步骤开始前失败（`steps=[]`，与私有限额/账单类外部资源不可用一致），PR 处于 `UNSTABLE/UNKNOWN`；需要私有 Actions 恢复或人工安全审批后才能完成。

### 公开仓库积压清理
- 已通过修复冲突/进度账本后合并：`mcp-hub#238/#240/#241/#242/#245/#248/#249`、`delta#377/#379/#380` 等。
- `mcp-hub#239` 已完成中央 CI 全平台成功，发布时队列已被重建（旧队列提交拒绝写入门禁）；后续队列过期/重建等待 GitHub 队列机制处理。
- `mcp-hub#246` 的中央 CI 在 Linux 测试 `tool search p95 6.166ms exceeds 5ms` 失败（产品仓库真实性能测试阈值/抖动问题），按“真实代码问题”保留为需要代码修复。
- `delta#378` 已于 `20:40:54Z` 合并；`delta#376` 已更新到最新 main 并进入中央 CI；`delta#375` 等待重新合并最新 main；`delta#374/#373` 目标为 `next` 分支，保留单独处理。
- 私有仓库 11 个开放 PR 受上述外部 Actions 故障与安全审批阻塞。
- 安全遗留：多个仓库存在历史 Main Write Incident（例如 mcp-hub `#224/#244/#250/#251`、app-source `#261/#263`、delta-suite `#123/#124/#126/#128`、internal-vault `#217/#219`）；按策略必须由维护者复核并 `/resolve`，本轮不绕过。

## 11. 真实运行记录与 SHA 索引

- 控制面合并 SHA：`9fa9d00b`（npm cache）、`eec37051`（GraphQL incident fix）、`c521c25f`、`aadca313`、`b3a2f828`、`f8d6345b`、`50436f91`、`46aa13ab`、`b4a17f03`、`aa2491d3`、`125507bf`、`191819d8`、`a9eb5fdf`、`725b2c61`、`31265b8e`、`1a4b6de6` 等。
- API 验收 Run：`50141165314`（67）；基线 `50120735104`（371）、`50103200728`（398）、`50063068417`（355）。
- 非可复用 Merge Queue 成功 Run：`50128806633`（mcp-hub#238，合并提交 `000bf472…`）。
- 状态恢复 Run：`50102095438`。
- 24h 观察：已从重构后时间窗开始持续采集运行/恢复/合并日志，并创建一次性 24h 观察自动化 `aut_285a253cf001kPM23S4nd481NV`（2026-12-18T20:15:00Z 触发复核，写入同一会话）；完整 24 小时窗口为时间相关验收项，仍在进行中，不由单次运行伪造。
