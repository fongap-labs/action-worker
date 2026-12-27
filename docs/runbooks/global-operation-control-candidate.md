# 全局停机控制候选（未启用）

## 结论和实际边界

这是隔离施工候选，`policies/global-operation-control.json` 为 `staged`。它不是生产停机开关，不批准任何合并、发布、部署、权限修改或白名单扩展。现有门禁仍独立、完整生效。默认分支不作任何变更。

第一阶段（#2970 初始草稿）实际接入中央现存的三条特权路径：

- `.github/workflows/handle-pr-dispatch.yml`：普通 PR 提前补齐分支之前完成准入，在原 PUT 前重新读权威状态；自动合并 job 授权前准入、原脚本内对分支刷新、直接 squash、GitHub 原生 auto-merge arm、merge queue enqueue、重用队列成功状态和 wake dispatch 逐次复核。
- `.github/workflows/deploy-source-script.yml`：正常中央部署（包括定时调度转发的 repository_dispatch 与手动 workflow_dispatch）在依赖安装之前准入；部署 Environment 通过后复核同一 receipt；暂存 scoped Secret 之前在独立可信步骤进行最终实时复核，并交付同 run/attempt 的 30 秒本地 checkpoint；源脚本执行器在读 Secret 前和实际 spawn 前验证这个 checkpoint。原产品执行步骤没有新增环境变量或控制凭据，避免破坏原有 Secret 隔离门禁。validation_only 仍为只读，不要求特权准入。
- `scripts/global-operation-control.ts`：唯一共同实现，不搭新服务、不引入新的自动执行路径。

第一阶段尚未覆盖（第二阶段新增范围见末尾）：中央总控的普通入站任务和补偿调度、已被 Github queue/native auto-merge 接受的操作与其他签名状态发布路径（这些状态可能独立触发合并），中央 Release/npm/engine 发布、Mirror 推送、Agent/依赖修复/Skill 写入、仓库设置及批准清单、其他 GitHub App/人工操作、外部进程已经接受的命令。也没有接入独立的 Rust 写入路径。不能用本候选替代上述库存、原生队列排空、在途运行取消及完整演练；**当前不可激活**。

## 第一阶段覆盖矩阵（历史基线）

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


## 第二阶段：发布及镜像（仍未启用）

施工基线为已存在的 #2970 Draft head `211b0e564d341e73745fa231b77df4aa45d4fb9d`。保留第一阶段同一 `AW_GLOBAL_OPERATION_CONTROL`、版本化 `staged` 策略、live API、read credential、代际 receipt；只扩展固定 operation 类型 `release`、`release-dispatch`、`npm-release`、`engine-release`、`mirror-dispatch`，不另造服务/状态/变量/权限。没有执行发布、部署、镜像写入、真实停止或配置操作。

| 权威入口 / 效果 | 第二阶段实际接入 | 覆盖状态（非线上验收） |
|---|---|---|
| 全局事件接入 | 下游 PR、source CI、task ingress 尚未全部进入同一控制门禁；新上线事件仍可能来自历史工作流 | BLOCKED |
| repository_dispatch / 手动发布 | `release-app.yml` prepare（非 validation_only），`release-tool.yml` 准入；实际 `run-release` POST 前重读控制；`handle-release-dispatch.yml` stable/Beta 独立准入 | PARTIAL |
| 定时调度 | `intake.yml`常规 scheduler/lease 不改，仅现有镜像恢复步骤增加控制与 checkpoint。已接收的异步事件不会被撤回 | PARTIAL |
| Release 特权写入 | `publish-release.ts` 新 draft POST、原资产上传进程、npm dispatch、正式 PATCH、既有 draft 回滚 DELETE 前分别重读；原 CI、hash、artifact、签名、来源及目标授权不变。停止后保留 draft，不自动删除；原 PATCH 不确定性仍不得自动回滚 | PARTIAL；真实发布不做 |
| npm | `release-npm-auto.yml` 独立准入；`release-npm-dispatch.ts` 可信控制代码将只读 credential/receipt 从子进程环境分离，`npm-publish.ts`实际 publish、`republish-release-npm.ts`共享 dist-tag add 各检查。独立手工运行 republish 脚本的入口仍未接入 | PARTIAL；真实 registry 不做 |
| engine | `engine-distribution.yml`仅未发布 fingerprint 准入，已发布 fingerprint 原只读复验不变；attestation 前单独重读，shell 每个现有 draft/tag DELETE、draft POST、每个 asset POST、最终 PATCH 前重读。shell 本地保存控制凭据不 export，不传给其他 gh 命令 | PARTIAL；真实发布不做 |
| source deploy | 第一阶段真实脚本启动前短时 checkpoint，原部署 Secret 隔离不变 | PARTIAL |
| Mirror 中央 dispatch | `intake.yml`在既有 DSH candidate 工作后，仅增加相邻准入和同代际实时 checkpoint；`dsh-mirror-reconcile.ts`仅在实际 POST 前验证 proof。原 mirror step 仍不接收任何新增 secret 或 target write token；`always()` read-only NO_CHANGE/PENDING 仍可执行。必须同时有 checkpoint step 成功且 proof ≤30秒；步骤失败/跳过，拒绝陈旧本地文件。实际读超时/限流、状态变更或 checkpoint 过期保守拒绝新派发 | PARTIAL |
| Mirror 最终写入 | 实查 Delta `19471c6f974ba756629600396bf217976a799d97` 的 `.github/workflows/dsh-engine-mirror.yml` blob `71ccc52bba4969a6e0b876d97dfae5e9571c9b41`：独立 workflow_dispatch、配置专用 mirror App 在目标仓以现有内容/工作流写权限运行。其 `engine/mirror/dsh-engine-mirror.mjs` blob `53e11f8f9d8cb29a57b396e70d11052eda2f7d2f` 833-854/972-984 实际 force-with-lease push 和回读。中央 gate 无权中断已派送或人工发起的该 workflow，不能视为最终镜像硬停机。本候选不修改 Delta/纯净镜像或 mirror App 权限 | BLOCKED |
| 原生 Merge Queue / auto-merge | 第一阶段只覆盖 enqueue/arm 及部分签名 gate；已入队/已 arm 的 GitHub 原生操作可在中央工作流停止后继续。独立 `publish-merge-group-gate.ts`/其他签名状态仍未全部覆盖 | BLOCKED |
| AW 状态、保护、白名单、只读审计 | 不修改 state ledger、README badges、audit-config-scope、仓库设置、权限、批准清单；现有控制仍需逐项审计 | BLOCKED；只读保留 |
| 取消/排空与恢复 | 既有 `cancel-pr-work.yml`只接受真实 closed PR，保护已合并 PR 的证明，利用 GitHub concurrency 取消旧 governance/review/CI run；没有全局取消、native dequeue/disable auto-merge、npm/Cloudflare 已接收请求的回滚能力，本阶段不改 | BLOCKED |

### 重要边界

- 发布准入与具体特权命令之间仍存在 GitHub 外部事务窗口。已有 gh 批量 release upload 进程可在 stop 后继续；不擅自拆分既有上传机制。npm publish 后而 dist-tag add 前若停止，已发布 registry bytes 不自动回滚；独立下一步 GitHub 正式 tag 仍需运行代际复核与 registry 证明，保留现行防错。engine 的 attestation Action 可能已接受，后续 Release 写入仍逐次实时检查；没有已写外部结果的原子撤销。
- Release 与 npm、Release build 与 handler、中央镜像 dispatch 与 Delta workflow 是不同运行。每个新受控 run 校验自己的 receipt 和原有真实业务证据；但现有事件合同不传发起代际，恢复后旧排队 dispatch 可能再次取得新 receipt。全局启用前必须证明排空旧事件、旧 control SHA 与已放行原生队列，并明确授权恢复/重新准入，或经单独审批收敛同一事件合同，不能声称本阶段已覆盖。release-app 构建产物上传、构建验签/attestation 现有路径仍执行，不是正式发布，但亦需纳入后续全局停机策略。
- Mirror checkpoint 只在中央实际 dispatch 前验证，读取限30秒，因此慢 upstream/read API 检查导致超过预算时可能保守失败；staged 不改变当前行为。单独 checkpoint step 失败时现有 `always()` 镜像观察仍读，不产生新派发；调度可能显式报 BLOCKED（即使最终观察 NO_CHANGE）。不能用其绿/红推断远端镜像已停止。
- 当前用户硬边界内不执行取消、dequeue、关闭 auto-merge、不删除文件，不改变保护/权限。未来排空演练先只读列出已经取得原生 queue、auto-merge 和在途 Runner/镜像真实状态，逐项建立已接收与未接收副作用清单；隔离 mock 下验证受批准取消请求绑定 repo/head/ref/run，确认终止后再暂停，不把取消发出或流程绿当作完成。生产动作各自须明确批准。
- 已有中央 App 的 `actions_variables:read` 真实成功证据：run 52083876256/job 161047014091；本阶段重用同一计划的独立只读凭据名称。**不假定**每个新步骤现有 Environment 能安全提供该凭据，不能为了方便将 App 私钥给 npm/product Runner，也不能给原有限权 token 扩权限。仅可信 control 读取，credential/receipt 不传给 npm CLI，engine shell 内从环境移除，只给再检查子进程，mirror 原步骤无额外秘密。缺少安全既有分发方式即 BLOCKED，不开新授权、不配置实际 Secrets。
- 不能合并此草稿作为激活方式：`engine-distribution.yml` 本身列入 engine 自动触发 path，`intake.yml` 变更还可能促发一次镜像恢复，即使策略 staged，也不能将自动触发等同于用户授权发布/发布演练。保持本地／Draft，不合并。

### 第二阶段隔离验收

新增 `tests/global-release-operation-control.test.ts`：五种 operation 的 staged 零网络和 active 拒绝、跨操作 receipt、实际 rollback/npm dispatch/npm publish/dist-tag transport 注入 mock（零真实网络写）、控制凭据不进入 npm 子进程、mirror 过期/错 attempt/错 operation proof、实际镜像 reconcile 无变/在途只读和拒绝 dispatch、全部实际 workflow 接线及 engine shell 语法。未改已有用例；沿用中央相关测试，真实生产验证仍 BLOCKED。

## 第三阶段：中央实际写入路径与跨代际补偿（未启用）

本阶段以 #2970 已自动更新的 head `267b8ec4a2945c91c14ba560069a1b8a003deb90` 为施工基线。

- 原生合并队列新的 signed gate 放行已接入同一个控制准入，读取既有成功签名和每一次 status POST 重试前均复核；不再把陈旧授权用于新的队列放行。GitHub 已经接受的队列或 auto-merge 仍可能独立推进，不能将此修改解释为已排空。
- 现有定时任务、定时/推送部署、变更任务、手动任务分发、CI 后续自动部署接入 `scheduler-dispatch`。签名预约写入前及实际 POST 前分别复核，保留已成功发送的结果确认；如预约后停止，不清除 pending 或伪造成功。实时权威的更新时间用于跳过当前代际之前的定时槽，不补跑停机期间旧槽。
- 中央 Release 构建/工具分发至 Release 治理，以及 Release 至 npm 的两条异步 handoff 附带原签发 receipt。启用后接收步骤检查可信 central sender、来源运行身份、对应操作、实时代际及摘要，不因新接收 run 而重新授权过去的事件；staged 保留原 payload，旧事件缺 receipt 仅在 staged 兼容。Release JSON Schema、TypeScript 和 Rust 验证器同步接受格式正确的可选字段。该 receipt 是代际校验而非新身份签名，不代替原产物来源、安全门禁和发布授权。未接入的手工或旧来源要在启用前明确迁移。
- 现存 standalone npm republish CLI 的实际 publish/dist-tag 都改走同一 fence；无合法中央 run receipt 的外部直接执行在 enforced 下不得写入。
- 公共任务接收端在可信可见性核查后验证来源代际，并在实际执行、受控发布前复核；可信发布脚本在 Git push、创建 PR、派发中央治理前复核，控制读凭据不能传入产品或 Git/gh 子进程。公开隔离试点当前不能安全获得实时控制凭据，强制模式拒绝开始；私有任务执行路径保持原样，公开任务已开始的外部子进程仍非原子可撤销。定时/变更任务、任务源中转和授权 Agent 分发附带代际 receipt；部署自动分发同样保留原代际，旧异步事件不能通过接收端重新取得当前授权。手动触发本身若在恢复前已排队及其他未迁移生产者仍需明确核查。
- 原生队列已新增实际排空 transport adapter（暂未接入生产工作流）。读取限定精确公开受管 PR、head/base/队列/auto-merge，强制逐动作 live draining permit，使用既有 GitHub GraphQL 并独立回读，拒绝模糊结果、并发变动和堆叠 auto-merge。GitHub dequeue/disable API 无 expectedHeadOid，不能原子消除竞争；只有当前 PR 的观察能被验证，不能代替组织级库存、排空和另行授权。未启用阶段真实 adapter 直接拒绝。
- 仍未覆盖私有任务执行/发布及全部跨源 CI 事件、其他授权写入、历史 control SHA 的旧运行与在途外部事务。镜像最终写入缺独立可信中央变量读取凭据。上述局限未消除前不能把本阶段当作完整停机能力。

### 镜像最后一跳：明确技术阻塞

Delta `19471c6f974ba756629600396bf217976a799d97` 的独立 `dsh-engine-mirror.yml` 只读 job 和专用镜像 App 按现有中央约束严格限定 Delta 仓的 contents/workflows 写权限；`engine/mirror/dsh-mirror-app-identity.mjs` 拒绝额外仓库和权限。GitHub Variables GET 即便在公开仓也要求对应仓的 Variables:read。现有镜像写入 token 无法读取 action-worker 私有运行变量，已有 dispatch token 没有证据具备该读取权限。不能往事件中复制一个静态停机状态、复用镜像写入凭据或将中央 App 私钥交给下游。需另外批准并核实现有短时、限定 action-worker 仅 Variables:read 的安全凭据分发，使可信镜像执行器在最终 push 前检查实时权威、代际并保留原纯净树验证；若不可安全供给则保持 BLOCKED。这不是修改镜像源码树或扩大 mirror App 权限的理由。

当前政策始终是 staged，无任何真实变量初始化、凭据分发、队列撤销、发布、部署、镜像写入或停机；不能合并启用。真实并发事务已被外部 API 接受时无法原子撤销，必须明确处理已接受结果。
