# 全局停机控制候选（未启用）

## 结论和实际边界

这是隔离施工候选，`policies/global-operation-control.json` 为 `staged`。它不是生产停机开关，不批准任何合并、发布、部署、权限修改或白名单扩展。现有门禁仍独立、完整生效。默认分支不作任何变更。

本候选实际接入中央现存的三条特权路径：

- `.github/workflows/handle-pr-dispatch.yml`：普通 PR 提前补齐分支之前完成准入，在原 PUT 前重新读权威状态；自动合并 job 授权前准入、原脚本内对分支刷新、直接 squash、GitHub 原生 auto-merge arm、merge queue enqueue、重用队列成功状态和 wake dispatch 逐次复核。
- `.github/workflows/deploy-source-script.yml`：正常中央部署（包括定时调度转发的 repository_dispatch 与手动 workflow_dispatch）在依赖安装之前准入；部署 Environment 通过后复核同一 receipt；暂存 scoped Secret 之前在独立可信步骤进行最终实时复核，并交付同 run/attempt 的 30 秒本地 checkpoint；源脚本执行器在读 Secret 前和实际 spawn 前验证这个 checkpoint。原产品执行步骤没有新增环境变量或控制凭据，避免破坏原有 Secret 隔离门禁。validation_only 仍为只读，不要求特权准入。
- `scripts/global-operation-control.ts`：唯一共同实现，不搭新服务、不引入新的自动执行路径。

尚未覆盖：中央总控的普通入站任务和补偿调度、已被 Github queue/native auto-merge 接受的操作与其他签名状态发布路径（这些状态可能独立触发合并），中央 Release/npm/engine 发布、Mirror 推送、Agent/依赖修复/Skill 写入、仓库设置及批准清单、其他 GitHub App/人工操作、外部进程已经接受的命令。也没有接入独立的 Rust 写入路径。不能用本候选替代上述库存、原生队列排空、在途运行取消及完整演练；**当前不可激活**。

## 阶段覆盖矩阵

| 权威入口 / 效果 | 现有路径与候选接入 | 隔离验收 |
|---|---|---|
| 全局事件接入（PR/push/CI replay） | `intake.yml`、`central-ci-dispatch.yml`、下游通知桥接保持原样；未全覆盖 | BLOCKED |
| repository_dispatch | `handle-pr-dispatch.yml`的分支刷新、自动合并，以及`deploy-source-script.yml`正常部署进入控制准入；其它派发入口不变 | PARTIAL |
| 定时调度 | `intake.yml`现有调度不变；仅其转发到正常中央部署的下游执行受控。未禁止调度派发、占租约或读取任务状态 | PARTIAL |
| 特权写入 | 刷新/merge-queue/arm/squash、该队列复用成功状态、queue wake 及部署脚本启动前检查；其余 GitHub API、独立 Rust 写入、PR创建未覆盖 | PARTIAL |
| 合并及已排队操作 | `auto-merge-pr.ts`、`merge-queue-execution.ts`新写入受控；`publish-merge-group-gate.ts`、其它签名成功状态、原生 GitHub 已接受队列及原生 auto-merge 仍可推进 | PARTIAL |
| Release / npm / engine | `handle-release-dispatch.yml`、`release-app.yml`、`release-npm-auto.yml`、`engine-distribution.yml`本候选未改 | BLOCKED |
| source deploy | `deploy-source-script.yml`早期准入、环境审批后复核及最终实时 checkpoint，`run-scoped-deploy.ts`本地校验；已启动外部脚本/请求无法撤销；deployment 状态持久化仍保留作审计 | PARTIAL |
| Mirror 同步 | `intake.yml`镜像 dispatch、`dsh-mirror-reconcile.ts`及下游镜像写入未覆盖 | BLOCKED |
| AW 状态与审计 | `state-ledger.ts`、`prune-stale-state.yml`和读取审计不改；普通调度 lease/状态变更尚未统一控制 | BLOCKED；审计保留 |
| 其他受保护操作 | `apply-repository-settings.yml`、`enroll-organization-repositories.yml`、`propose-privacy-allowlist.yml`等均不改，尚未接入 | BLOCKED |
| 取消、排空与恢复 | `cancel-pr-work.yml`、状态恢复、已执行外部请求无自动排空；模拟代际推进可阻止陈旧 receipt，不能代替真实取消 | PARTIAL；真实演练 BLOCKED |

状态 PARTIAL 表示本候选对列明路径已实现并完成隔离验证，不等于上线、全局覆盖或发布验收；BLOCKED 为缺口或尚无批准。当前 `staged` 状态下输出明确 `STAGED_NOT_ENFORCED`，既有门禁照常。启用后拒绝动作输出 `GLOBAL_OPERATION_CONTROL=BLOCKED`，原自动合并操作 job 的 `continue-on-error` 仍保持不变，不写入任何伪成功签名/状态；其 workflow 总结即便按既有语义容忍 operational 错误，也不能当作合并或停机通过证据。

## 控制状态及准入

将来拟使用中央仓库的 GitHub Actions repository variable `AW_GLOBAL_OPERATION_CONTROL` 作为运行时单一权威，使用已有 GitHub 控制面，不使用每个 job 的冻结变量快照，也不使用目标项目提供的参数。仅经过授权的维护者可更新这项中央变量。结构：

```json
{"schema_version":1,"generation":1,"mode":"running","decision_ref":"approved/initial"}
```

- `running`：允许既有治理流程自行判定；控制准入绝不代替原规则。
- `draining`：停止接受新的特权动作，对已准入运行不再允许新的外部特权副作用；读、审计、清理和授权恢复仍可走原路径。需人工确认原生队列及在途副作用收敛。
- `stopped`：继续拒绝特权动作；只读、审计及授权恢复保留。不会误报为已完成。
- 缺变量、缺独立只读凭据、无权限、异常状态或 API 不可读：启用后 fail closed。每次调用仅一次最长五秒读取，不持续重试或复用缓存。
- 操作以中央实际的 workflow run id/attempt 和 operation 绑定准入；receipt 包含入场代际和对服务端 updated_at 及内容的摘要。合并、分支刷新每次特权操作前重新读取中央记录；部署在 Secret staging 前作最后实时读取（之后只核验最长 30 秒短时 checkpoint，因为源执行步骤禁止注入控制凭据）；任何状态、代际、决定引用或更新时间变化即拒绝。恢复必须生成新的运行/attempt，原 receipt 不得复用。调用方 input 不能关闭启用的权威开关。

`staged` 是代码审查与未配置凭据的安全迁移状态，**不是“停机正常”证明**：代码不会读取变量、不会改变现有行为、不会把未配置变量意外当作停止。`enforced` 只允许经过另一次明确审批的受控代码改动启用，运行时没有临时绕过变量。启用前缺失或格式不正确不会通过；启用后必须保留原有门禁。独立 `AW_GLOBAL_CONTROL_READ_TOKEN` 只读中央仓库该变量（Variables: read）；不读取目标仓、不回退到调度/合并/管理等写凭据，不传入产品脚本或 Agent。现有代码 `scripts/gateway-repository-vars.ts:111-201` 已能使用同一中央 App 发行仅限 action-worker 仓的 `actions_variables:read` + metadata 的短时 token 并撤销；线上中央部署 run 52083876256 的对应变量读取 job 已成功，说明既有 App 授权本身可复用。不应扩 App 的权限。候选没有修改该稳定的部署读取流程；实际将独立只读、短时凭据安全供给不同受信任步骤尚缺核验，尤其 source deploy job 目前隔离 App 私钥，不能为了复用方法把 App 私钥传给产品 Runner。先复用现有 Scoped App token 发行/校验机制，在受信任控制边界解决最小凭据分发及寿命问题，必须另行批准；没有安全既有渠道则保持 BLOCKED。不自行新增 Secret 或扩大授权。

## 何时才能激活（须另行批准）

1. 独立证明现有授权可以提供最小只读控制凭据；核查中央各 Environment 的同名 secret 来源，若不能证明或缺权限则 BLOCKED，不增权。只在明确批准后初始化变量（状态 running、generation 1、真实批准引用）及配置中央限定的 Secret。
2. 通过受管的完整特权入口审计，覆盖尚未覆盖的中央写入与发布路径，并完成原生 queue/auto-merge、已开始的外部部署和历史未护栏运行的 drain/cancel 方案。确保旧控制 SHA 的运行全部结束，不能从旧 workflow rerun 绕开下一版停机。
3. 在 mock/隔离环境执行新增仓/默认分支身份无关、三类事件、失效/超时/并发/旧代际/同代际篡改、回退、操作前二次检查、恢复等演练；对既有真实 GitHub 能力只读核对。测试故意拒绝回滚代际；写变量时操作人员须串行校验旧 generation 并严格递增。GitHub repository variables 接口没有本候选可确认的原子 CAS，若有多人写入/回滚风险，必须在启用前另证串行授权和记录一致性；本候选没有声称能检测所有跨新运行的恶意变量回写。
4. 审批受管策略 `staged → enforced` 的 PR、正常跑门禁，另外批准受控生产演练（禁止本候选自动激活）。读、审计、告警、恢复仍保留，不应通过删规则、清空 grants 或撤 App 权限实现暂停。

## 不能承诺原子撤销

授权检查和真实 GitHub/Cloudflare 副作用不是同一原子事务。刚通过检查后外部 API 可能已经接受动作，新状态只能拒绝后续受控动作；模型不谎称瞬时终止所有已发送请求。停机完成必须核对实际队列、运行与外部结果；恢复要重新验证新生成代际下的源码、业务授权、CI 与结果。对于已经开始的产品子进程，本候选部署路径保证启动前核验短时 checkpoint，最多存在 30 秒实时读取与启动之间的风险窗口，不能保证这段窗口或子进程执行期间立即停止；尚无在途排空自动化。

## 本候选验证

`node --test tests/global-operation-control.test.ts` 以 mock 动态权威和现有实际 workflow 入口检查进行隔离模拟：默认 staged 零网络、running/draining/stopped、403/429/超时、无效/缺失、两运行并发、代际/attempt/replay、同代际变化、原生合并 transport 拒绝不 fall through、部署 Secret 隔离、workflow 顺序与真实 CLI staged receipt。它不是生产停机演练，不自动创建 PR、合并、发布或部署。除此之外复用当前中央测试，不新增任何门禁豁免。


## 本地证据边界

运行 `npm run typecheck`、`npm run lint` 及相关中央测试均不得改动既有测试。全量 Node 测试需要可用 Rust engine、Bubblewrap 运行环境与允许在源码树外生成测试密钥的环境；本地施工环境缺这些条件。对同一未修改基线重新运行失败用例作对照，不把环境错误当成新候选通过。中央真实CI和产品/生产验收仍未运行。
