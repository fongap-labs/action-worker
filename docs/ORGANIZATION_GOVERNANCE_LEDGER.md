# 组织级治理重构台账

更新时间：2026-12-10（Asia/Shanghai）
状态：**进行中；全组织重构尚未完成。** 本台账只记录已取得的证据、正在执行的工作、阻塞项和未验收目标。

## 二〇二六年十二月九日策略环境运行时复核

- 只读复核 Action Worker 的 38 个工作流后，发现 20 个作业直接调用授权策略解析器却没有取得 `AW_REPOSITORY_POLICY`：19 个没有策略 Environment，另一个已绑定 `admin-ops` 但未注入变量。主分支运行 [48231410112](https://github.com/fongap-labs/action-worker/actions/runs/48231410112) 与 [48231309635](https://github.com/fongap-labs/action-worker/actions/runs/48231309635) 明确报错 `AW_REPOSITORY_POLICY is required in GitHub Actions.`；本次修复为缺少 Environment 的作业绑定 `governance-policy`，不授予该环境 Secret，也不改动现有 `admin-ops` Secret 绑定。
- 登录后的 Action Worker 设置页显示 `governance-policy` 仅含变量 `AW_REPOSITORY_POLICY`；`admin-ops` 含 3 个环境 Secret 和 3 个环境变量。只读取名称与作用域，未读取 Secret 或变量值。仓库/组织级列表分组因设置页读取超时仍未完全核实，保留在 P0 审计限制中。
- 本次设置页复核使此前“组织级 Variables/Secrets 均为空”的记录暂不作为当前结论：仓库 Actions 页面显示多组名称列表，但读取区块标题时超时，无法确认每组归属组织、仓库或其他作用域。组织级数量与访问范围需重新核实；不读取任何值。

## 当前摘要

### 2026-12-10 阶段最新执行快照

- 阶段验收仍为 0/6 完成；P0–P4 有部分进展，P5 尚未开始。以下逐项结果仍须通过各阶段完整验收，不能把已合并的单项改动等同于阶段完成。
- P1 PR [#2448](https://github.com/fongap-labs/action-worker/pull/2448) 已合并。合并后中央 CI 运行 [48450416688](https://github.com/fongap-labs/action-worker/actions/runs/48450416688) 的 `Prepare Central CI`、Linux、Windows 和状态发布成功；该运行没有验证部署授权。PR [#2449](https://github.com/fongap-labs/action-worker/pull/2449) 已合并，内容为 P2 OCR 下载超时与重试修复；其安装测试 7/7 通过。
- Action Worker 工作流只读扫描记录到 38 个工作流文件和 104 处显式作业权限声明；未发现未固定到 40 位 SHA 的 `uses` 引用。该静态扫描不代表全组织门禁或 Actions 用量验收。
- PR #2448 合并前的只读验证 [#272–#275](https://github.com/fongap-labs/action-worker/actions/workflows/deploy-source-script.yml) 均成功、`validation_only=true` 且跳过部署 Job，但不能作为合并后的动态授权证据。合并后又对四个目标执行 validation-only 验证，运行 [48461970327](https://github.com/fongap-labs/action-worker/actions/runs/48461970327)、[48461978211](https://github.com/fongap-labs/action-worker/actions/runs/48461978211)、[48461987128](https://github.com/fongap-labs/action-worker/actions/runs/48461987128)、[48461996084](https://github.com/fongap-labs/action-worker/actions/runs/48461996084) 均授权检查成功，部署任务跳过。已在草稿 PR [#2458](https://github.com/fongap-labs/action-worker/pull/2458) 清理两份无运行时消费者的旧部署映射，等待 PR 门禁和合并后验证。
- 对应只读运行证据：[AI Gateway #272](https://github.com/fongap-labs/action-worker/actions/runs/48301829602)、[FongapCDN #273](https://github.com/fongap-labs/action-worker/actions/runs/48301954453)、[Server Edge #274](https://github.com/fongap-labs/action-worker/actions/runs/48302025290)、[MCP Hub #275](https://github.com/fongap-labs/action-worker/actions/runs/48302090692)。四次均为 `validation_only=true`，没有启动部署 Job。
- 九个受管仓库均以 main 为默认分支；6 个公开仓库共有 27 条活动规则集。3 个私有仓库的分支保护 API 均返回 protected=false；GitHub Free 不支持私有仓库 Rulesets，平台强制保护能力存在缺口。软件门禁只是补偿，不宣称等价。
- 55 个工作流文件在九个仓库各自固定 main 提交上全部读取。仓库分布为 Action Worker 38、AI Gateway 2、External Vault 1、Delta Suite 2、App Source 3、Internal Vault 4、Plugins 2、MCP Hub 1、Delta 2。工作流—事件关联数为 workflow_dispatch 15、push 20、workflow_run 6、schedule 9、repository_dispatch 14、workflow_call 6、pull_request 4、pull_request_target 11、merge_group 2；一个工作流可关联多个事件。Action Worker 有 5 个本地 reusable workflow 调用点。此前静态扫描记录 489 个 uses 引用，其中 339 个外部 Action 固定到完整 SHA、150 个为本地引用，未发现可变外部引用、write-all 或缺少 permissions 块。重复派发、死锁和轮询效率仍未完成动态追踪。
- Actions Variables/Secrets 元数据：Action Worker 仓库级 5 个变量名、17 个 Secret 名称；其他 8 仓库各 0 个变量名、各 1 个 Secret 名称。Action Worker 六个 Environment 的变量/Secret 名称数分别为 admin-ops 3/3、ai-gateway-ops 21/15、governance-policy 1/0、internal-vault-ops 0/0、mcp-hub-ops 9/6、production 0/0。这里只公布计数，不公布 Secret 名称；没有读取 Secret 值。组织级 Variables/Secrets API 与仓库 Actions 权限 API 返回 403，不能据此推断为空或使用默认权限。此前登录 UI 观察到组织级列表为空，但本轮 UI 读取超时，需保留为历史证据。
- 每仓库最近 100 个 Actions run 的样本跨度不同，混合 PR、push、merge queue、调度和派发事件，不是统一 30 日成功率。P50/P90 为 run_started_at 到 updated_at 的秒数。

| 仓库 | 成功 | 失败 | 取消 | 跳过/启动失败 | P50/P90 秒 |
|---|---:|---:|---:|---:|---:|
| action-worker | 47 | 31 | 7 | 跳过 15 | 38/87 |
| ai-gateway | 97 | 0 | 3 | 0 | 8/11 |
| external-vault | 98 | 0 | 2 | 0 | 9/11 |
| delta-suite | 47 | 52 | 1 | 0 | 10/58 |
| app-source | 77 | 18 | 5 | 0 | 15/1336 |
| internal-vault | 94 | 2 | 0 | 跳过 4 | 13/120 |
| plugins | 56 | 0 | 7 | startup_failure 37 | 7/11 |
| mcp-hub | 100 | 0 | 0 | 0 | 9/11 |
| delta | 95 | 0 | 5 | 0 | 9/12 |

- 当前可验证的根因边界：Action Worker run 48250024717 的 Dev CI Evidence 指向失败下游 run 61063498924，但该 run 不能映射到九个受管仓库，根因未知。Delta Suite run 47765356570 与 App Source run 47765379601 的私有验证 job 返回 logs_url=null、steps=null；此前诊断曾报告付款/支出门槛，但本轮 API 无法重新验证。Plugins run 48038752962 为 startup_failure 且没有 job 记录。不得把未验证原因归结为额度、网络或代码错误。
- 仍遵守维护者选择：mcp-hub-ops 的允许分支列表保持为空，不执行 MCP Hub 生产部署。生产凭据、Secrets、部署授权、私有额度及不可访问下游证据均未被绕过。

### 当前阶段状态

| 阶段 | 状态 | 仍缺的验收 |
|---|---|---|
| P0 全量审计 | 部分完成 | Actions 计费/额度、若干下游失败日志与组织权限 API 受限；工作流故障根因及基线覆盖仍需补齐。 |
| P1 参数与动态发现 | 部分完成 | 参数解析、动态发现、配置审计测试 24/24 通过；PR #2448 合并后中央 CI 成功；四个目标只读授权验证通过且部署步骤均跳过。PR #2458 已清理旧部署映射并合并，合并后 CI、主分支审计及总控调度成功。仍需迁移中央能力/发布固定映射并完成参数消费者全量审计。 |
| P2 中央治理引擎 | 部分完成 | 38 个中央工作流的整体收敛、可靠性恢复演练和真实任务链路验收未完成。 |
| P3 分支、CI、发布与部署 | 部分完成 | 发布、回滚、Runner 与私有仓库平台保护的完整实测未完成。 |
| P4 全组织迁移 | 部分完成 | 公开/私有、跨仓库发布、特殊渠道与部署型服务仍缺完整代表性试点验收。 |
| P5 清理与稳定性 | 尚未开始 | 旧实现、重复配置、安全/隐私回归、故障恢复、正式/Beta 发布、性能和免费额度对比均未完成。 |

## 历史主分支与运行记录

- 2026-12-09 最新复核：Action Worker PR [#2422](https://github.com/fongap-labs/action-worker/pull/2422) 已合并，当前 `main` 为 `c10d824682b26c8ebf97d5d0dbfae1c625a4a499`；主分支 CI [48235892718](https://github.com/fongap-labs/action-worker/actions/runs/48235892718)、审计 [48235892599](https://github.com/fongap-labs/action-worker/actions/runs/48235892599) 与总控调度 [48235892590](https://github.com/fongap-labs/action-worker/actions/runs/48235892590) 成功。仓库设置 [48236032694](https://github.com/fongap-labs/action-worker/actions/runs/48236032694) 与 PR 治理 [48235938892](https://github.com/fongap-labs/action-worker/actions/runs/48235938892) 仍因 `AW_REPOSITORY_POLICY is required in GitHub Actions.` 失败。
- PR [#2423](https://github.com/fongap-labs/action-worker/pull/2423) 保持草稿。完整扫描的 43 个策略消费者中有 20 个未取得策略变量（19 个此前无 Environment，1 个既有 `admin-ops` 作业缺变量）；PR 为这 20 个消费者补齐 `governance-policy` 或策略变量。首轮 CI [48235978324](https://github.com/fongap-labs/action-worker/actions/runs/48235978324) 因 changelog 历史条目被替换而失败；修复标题后 [48237515720](https://github.com/fongap-labs/action-worker/actions/runs/48237515720) 的合同测试发现台账标题含英文 `Environment`；台账标题修复后的 [48238222561](https://github.com/fongap-labs/action-worker/actions/runs/48238222561) 因 `docs` 提交类型不符合仓库卫生规则而失败，分支最后一笔文档提交已在未受保护的 PR 分支上以 `chore(governance): refresh policy audit ledger` 更正并保留相同文件树。最新完整 CI [48239230751](https://github.com/fongap-labs/action-worker/actions/runs/48239230751) 的安全、命名、变更治理、静态分析、合同测试、私有沙箱、下游兼容和 `validate-merge` 全部成功；自动合并因 PR 保持草稿而跳过。
- `governance-policy` 已核实只有 `AW_REPOSITORY_POLICY` 变量且没有 Secret；`admin-ops` 原有 Secret/Variable 作用域不变。本次未读取 Secret 值，不写入 main，也不执行生产部署。

- Action Worker PR [#2416](https://github.com/fongap-labs/action-worker/pull/2416) 的仓库授权运行时失败关闭修复通过完整 CI [48200832150](https://github.com/fongap-labs/action-worker/actions/runs/48200832150)，并于 2026-12-09 合并至 `main`，merge commit 为 `e52e1118bc5dd17f6092b3ceb9f81bed2efa2b51`。缺失受保护变量时失败关闭的约束已进入主分支。
- Action Worker PR [#2419](https://github.com/fongap-labs/action-worker/pull/2419) 修复打包目标诊断误报、Biome 格式和治理文档标题后，PR CI [48225758057](https://github.com/fongap-labs/action-worker/actions/runs/48225758057) 全部成功并自动 squash 合并至 `838722034c64f610cc11241185eaf383a64a4d14`。合并后 CI [48226126645](https://github.com/fongap-labs/action-worker/actions/runs/48226126645)、审计 [48226126450](https://github.com/fongap-labs/action-worker/actions/runs/48226126450) 与接入检查 [48226126466](https://github.com/fongap-labs/action-worker/actions/runs/48226126466) 成功；总控调度 [48226126499](https://github.com/fongap-labs/action-worker/actions/runs/48226126499) 因策略变量缺失失败。PR #2420 合并后总控调度 [48231241144](https://github.com/fongap-labs/action-worker/actions/runs/48231241144) 已成功，但仓库设置与 PR 分发又暴露其他未绑定作业，见本轮记录。
- 2026-12-09：PR [#2420](https://github.com/fongap-labs/action-worker/pull/2420) 已于 04:48 UTC 合并至 `fdce534615d5bc39fe4241bb06d0e8fe93299868`。head `4957859` 的全门禁 [48228814989](https://github.com/fongap-labs/action-worker/actions/runs/48228814989) 成功；合并后 CI [48231240833](https://github.com/fongap-labs/action-worker/actions/runs/48231240833)、主分支审计 [48231240792](https://github.com/fongap-labs/action-worker/actions/runs/48231240792) 与总控调度 [48231241144](https://github.com/fongap-labs/action-worker/actions/runs/48231241144) 成功。仓库设置 [48231410112](https://github.com/fongap-labs/action-worker/actions/runs/48231410112) 与 PR 分发 [48231309635](https://github.com/fongap-labs/action-worker/actions/runs/48231309635) 随后暴露更多未绑定 `AW_REPOSITORY_POLICY` 的作业；本次按完整工作流扫描补齐。Windows 本地预检仍受 GNU tar、Unix `cat` 与临时 Git/归档测试限制；未读取或输出 Secret 值。
- Action Worker PR [#2421](https://github.com/fongap-labs/action-worker/pull/2421) 于 05:17 UTC 合并至 `8256457e8241ead06a669b3b0e330d287c5355d9`，增加便携目录组装入口。合并后主分支 CI [48234890859](https://github.com/fongap-labs/action-worker/actions/runs/48234890859)、审计 [48234890860](https://github.com/fongap-labs/action-worker/actions/runs/48234890860) 与总控调度 [48234890722](https://github.com/fongap-labs/action-worker/actions/runs/48234890722) 成功；仓库设置 [48235033261](https://github.com/fongap-labs/action-worker/actions/runs/48235033261) 和 PR 分发 [48234960698](https://github.com/fongap-labs/action-worker/actions/runs/48234960698) 再次因 `AW_REPOSITORY_POLICY` 未注入而失败，确认作业级缺口仍存在。
- Action Worker 中央治理 PR [#2350](https://github.com/fongap-labs/action-worker/pull/2350)、[#2351](https://github.com/fongap-labs/action-worker/pull/2351)、[#2353](https://github.com/fongap-labs/action-worker/pull/2353)、[#2354](https://github.com/fongap-labs/action-worker/pull/2354) 均已合并并通过各自门禁。
- Action Worker PR [#2356](https://github.com/fongap-labs/action-worker/pull/2356) 通过中央运行 [47644593733](https://github.com/fongap-labs/action-worker/actions/runs/47644593733) 全部检查后自动 squash 合并，合并提交为 `ef0de037cda76b8a9ab26c289769d1599eba5c9f`。Windows CI 命令现在来自固定目标基线执行清单；中央仓库/分支静态路由表及 Linux 兼容路径中的最后一处同类校验已移除。
- Action Worker 仓库策略迁移 PR [#2358](https://github.com/fongap-labs/action-worker/pull/2358) 与 [#2359](https://github.com/fongap-labs/action-worker/pull/2359) 均通过安全、命名、变更治理、静态分析、合同测试、私有沙箱集成和公开下游兼容检查后由中央自动 squash 合并：#2358 运行 [47651723477](https://github.com/fongap-labs/action-worker/actions/runs/47651723477) 合并提交 `b8ad7c688fc675de198ba2be1f07eacb534946f2`；#2359 运行 [47652547966](https://github.com/fongap-labs/action-worker/actions/runs/47652547966) 合并提交 `40f19053e9802005246f4a65a61b18c149a85ef7`。Intake 的三个主控作业和 Central CI 准备作业现优先读取 `admin-ops` Environment 的 `AW_REPOSITORY_POLICY`；AW_REPOSITORY_POLICY 已由维护者配置；主分支运行 [47654090408](https://github.com/fongap-labs/action-worker/actions/runs/47654090408) 第 2 次尝试验证 Intake 三个主控作业读取 Environment 策略且 App token 签发成功。迁移回退仍保留。
- Action Worker 策略漂移守卫 PR [#2362](https://github.com/fongap-labs/action-worker/pull/2362) 已合并；环境变量与版本回退不一致时会在签发令牌前失败。主分支 canary 已从 `admin-ops` Environment 读取策略并成功签发 GitHub App 令牌。
- Action Worker PR [#2363](https://github.com/fongap-labs/action-worker/pull/2363)、[#2364](https://github.com/fongap-labs/action-worker/pull/2364)、[#2365](https://github.com/fongap-labs/action-worker/pull/2365)、[#2366](https://github.com/fongap-labs/action-worker/pull/2366)、[#2367](https://github.com/fongap-labs/action-worker/pull/2367) 均已合并。只读策略消费者已统一；Plugins Windows 诊断和 resolver 隔离已修复；策略 Environment 同步与 JSON 对象比较修复已合并。运行 [47722491707](https://github.com/fongap-labs/action-worker/actions/runs/47722491707) 的 Environment token 签发及 `AW_REPOSITORY_POLICY` 同步步骤成功，复用了现有 `vars.AW_APP_CLIENT_ID` 和 `secrets.AW_APP_PRIVATE_KEY`，没有在 `admin-ops` 新增 `AW_APP_CLIENT_ID`。
- Action Worker PR [#2370](https://github.com/fongap-labs/action-worker/pull/2370) 已合并：onboarding 同步会先校验 Environment 当前值与父版本策略，漂移时失败关闭，同步后回读确认；主分支验证运行 [47740924404](https://github.com/fongap-labs/action-worker/actions/runs/47740924404) 成功。PR [#2371](https://github.com/fongap-labs/action-worker/pull/2371) 与 [#2372](https://github.com/fongap-labs/action-worker/pull/2372) 分别将策略传入既有 `admin-ops` 审计作业及其余已绑定作业；#2372 在 12 个作业、12 个工作流约束下完成 21 处变量引用合同检查，中央运行 [47743151222](https://github.com/fongap-labs/action-worker/actions/runs/47743151222) 全绿并自动合并至 `9dc3ecff35803a93c594335423aa31993ab09018`。主分支仓库设置运行 [47743391098](https://github.com/fongap-labs/action-worker/actions/runs/47743391098)、主分支 CI [47743391079](https://github.com/fongap-labs/action-worker/actions/runs/47743391079)、总控调度和主分支审计均成功。所有变更复用现有 `vars.AW_APP_CLIENT_ID` 与 `secrets.AW_APP_PRIVATE_KEY`，没有向 `admin-ops` 添加 App client ID 或扩大环境绑定。
- Action Worker PR [#2374](https://github.com/fongap-labs/action-worker/pull/2374) 已合并，提供经授权的单文件 `promotion_path` 晋升路径和 merge-group 引导能力；合并提交为 `d579ce7218c939575fc93c4af209d587e11ce6e8`，PR 检查及主分支运行 [47760343908](https://github.com/fongap-labs/action-worker/actions/runs/47760343908) 通过。
- 九个受管分支的根指南迁移 PR 中，**6 个已合并、2 个仍开放、1 个关闭未合并**。Delta `dev` PR [#183](https://github.com/fongap-labs/delta/pull/183) 已在中央安全、Linux、Windows CI 和 `validate-merge-dev` 全绿后由治理工作流 squash 合并；Delta `next` PR [#184](https://github.com/fongap-labs/delta/pull/184) 也已合并。
- Delta Suite #107 与 App Source #248 仍开放；Plugins #628 已关闭未合并。Delta Suite #108 私有调用器升级已合并。最新 Delta Suite 私有 CI 运行 [47765356570](https://github.com/fongap-labs/delta-suite/actions/runs/47765356570) 与 App Source 运行 [47765379601](https://github.com/fongap-labs/app-source/actions/runs/47765379601) 的检查注释已确认账户近期付款失败或支出限额导致作业未启动（Delta Suite [Verify caller 检查](https://github.com/fongap-labs/delta-suite/actions/runs/47765356570/job/146449153215)、[Final gate 检查](https://github.com/fongap-labs/delta-suite/actions/runs/47765356570/job/146449177583)，App Source [Verify caller 检查](https://github.com/fongap-labs/app-source/actions/runs/47765379601/job/146449230413)）。不是代码测试失败；Linux、Windows 与安全作业均跳过，未形成私有代码测试证据；另两次中央派发的 Dev CI Evidence 运行分别失败：App Source #248 的 [60968534267](https://github.com/fongap-labs/app-source/actions/runs/60968534267) 对应中央运行 [48056606115](https://github.com/fongap-labs/action-worker/actions/runs/48056606115)；Delta Suite #107 的 [60968520676](https://github.com/fongap-labs/delta-suite/actions/runs/60968520676) 对应中央运行 [48056583145](https://github.com/fongap-labs/action-worker/actions/runs/48056583145)。两个源 run 的步骤详情当前仍返回 404；检查注释已定位启动拦截原因为账户计费/支出限额，账户实际状态仍待所有者核验。两个 PR 正文已记录已知证据。
- Plugins #628 的中央安全、Linux、Windows 检查在 [47728500440](https://github.com/fongap-labs/action-worker/actions/runs/47728500440) 通过。当前开发合并尝试 [47765399604](https://github.com/fongap-labs/action-worker/actions/runs/47765399604) 的 `Dev PR Governance` 与 `validate-merge-dev` 通过，但 `Development squash merge (operational)` 因 `Merge queue entry changed` 失败；PR #628 后续于 2026-12-08 关闭未合并。`plugins/main` 的 `notify-action-worker.yml` 已由 PR #636 加入 `merge_group: checks_requested` 和无权限观察作业；最近 10 次 merge-group 运行均为 `startup_failure`，尚无成功验证。PR [#629](https://github.com/fongap-labs/plugins/pull/629) 因普通 PR 不得以 `main` 为目标而被中央策略拒绝并关闭。Action Worker PR [#2374](https://github.com/fongap-labs/action-worker/pull/2374) 已在 [提交 d579ce7](https://github.com/fongap-labs/action-worker/commit/d579ce7218c939575fc93c4af209d587e11ce6e8) 合并，提供受限的 `promotion_path` 单文件晋升入口。PR [#630](https://github.com/fongap-labs/plugins/pull/630) 仅作为来源控制 PR，指定 `.github/workflows/notify-action-worker.yml`，不可直接合并；随后关闭未合并；受控单文件转移最终由 PR #636 完成。
- 2026-12-08 只读复核（使用 `fongap` 身份和系统代理）：9 个组织仓库中 3 个私有；Action Worker 当前只有 `main`，含 38 个工作流文件。最近 100 条 Actions 运行样本中，26 条由 `workflow_run` 触发仓库设置工作流，20 条由 `workflow_run` 触发 Intake；API 的 `total_count=40000` 是可读取上限，不能作为真实累计用量。仓库级 Actions 元数据可读：Action Worker 有 5 个仓库变量、17 个仓库密钥和 6 个 Environment；另外 8 个仓库各有 0 个仓库变量、1 个仓库密钥，API 未列出 Environment。Action Worker 的 Environment 为 `admin-ops`（3 变量/3 密钥，允许 `main`）、`ai-gateway-ops`（21/15，无分支策略）、`governance-policy`（1/0，无分支策略）、`internal-vault-ops`（0/0，无分支策略）、`mcp-hub-ops`（9/6，自定义分支策略但允许分支列表为空）和 `production`（0/0，允许 `main` 并等待 5 分钟）。只读取名称与作用域；密钥值未读取，公开台账不列密钥名称。主分支 `validate-ci` 运行 [48013710160](https://github.com/fongap-labs/action-worker/actions/runs/48013710160) 成功。部署运行 [48014179192](https://github.com/fongap-labs/action-worker/actions/runs/48014179192) 虽成功，但跳过 MCP Hub 专属步骤，不能证明 MCP Hub 部署可用；`mcp-hub-ops` 的零分支配置应按 GitHub 的 [自定义部署分支策略](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments#deployment-branches-and-tags) 继续核实，未擅自修改。分支/标签/发布快照：9 个仓库默认分支均为 `main`；六个公开仓库主分支均返回 `protected=true`，三个私有仓库所有当前分支均返回 `protected=false`。Delta 同时有 `dev/next`，Plugins 有 `dev`、没有 `next`。GitHub Tags/Releases 计数：Plugins 7/7（Beta）、Delta 2/2（Beta）、External Vault 37/37（含正式与预发布包）、AI Gateway 1/0，其他仓库 0/0。开放 PR 头分支均已识别；Delta Suite #104 已关闭且未合并，`aw-transfer/dev/104/47021568112` 保留为待审清理候选，未删除任务或队列分支。Action Worker 仓库级 Actions 权限端点 `actions/permissions` 与 `actions/permissions/workflow` 返回 403，因此仓库级覆盖项未知；组织级 Actions 默认值和策略已通过登录 UI 核实。私有仓库 Rulesets API 明确要求升级套餐；组织级 Variables/Secrets API 与 Actions 账单 API 对当前 token 返回 403，但组织设置 UI 确认组织 Variables/Secrets 均为空；实际用量仍未知，P0 仍部分受阻。
- Action Worker PR [#2398](https://github.com/fongap-labs/action-worker/pull/2398) 已于 2026-12-08 合并，合并提交为 `b27358bff68e71c845d214274afdbe727d9806c3`。该 PR 将 `MAIN_WRITE_AUDIT_REPOSITORY` 范围用于定向 `repository_dispatch` Intake：目标由运行时 `AW_REPOSITORY_POLICY` 校验；缺少目标时保留全组织巡检。Head `bdfa10b` 的中央 CI 运行 [48024655058](https://github.com/fongap-labs/action-worker/actions/runs/48024655058) 中安全、变更治理、命名、静态分析、私有沙箱集成、合同测试、公开下游兼容和 `validate-merge` 全部通过。合并后的 `main` 提交 `a3512e9` 之 `validate-ci` [运行 48030840713](https://github.com/fongap-labs/action-worker/actions/runs/48030840713) 与主分支审计 [运行 48030840600](https://github.com/fongap-labs/action-worker/actions/runs/48030840600) 成功；目标仓库实际运行与性能变化仍待验证。
- Action Worker PR [#2400](https://github.com/fongap-labs/action-worker/pull/2400) 已于 2026-12-08 合并，合并提交为 `0c8043250c3ffec383b6f7b4bd277b53337fbc29`。PR 运行 [48036321711](https://github.com/fongap-labs/action-worker/actions/runs/48036321711) 的安全、变更治理、命名与 `validate-merge` 通过；该文档变更按快速计划跳过静态分析、合同测试、私有沙箱及下游检查。合并后的 `main` CI [48038294232](https://github.com/fongap-labs/action-worker/actions/runs/48038294232) 与主分支审计 [48038294584](https://github.com/fongap-labs/action-worker/actions/runs/48038294584) 成功。之后两次自动私有 `dev` CI 证据派发 [48038438700](https://github.com/fongap-labs/action-worker/actions/runs/48038438700)、[48038487973](https://github.com/fongap-labs/action-worker/actions/runs/48038487973) 因来源证据缺失、过期或不完整失败；日志遮罩了仓库身份，不能归因到具体 PR。
- Action Worker PR [#2402](https://github.com/fongap-labs/action-worker/pull/2402) 已于 2026-12-08 12:06 UTC 由 fongap-bot 自动 squash 合并（合并提交 `f4153aa3de9fb6cb8073d46e45e4aff6dac3d35d`）。PR Head `e05c2beff04a43bf0948b13e5f4af5a40e397cab` 的中央运行 [48055791646](https://github.com/fongap-labs/action-worker/actions/runs/48055791646) 全部检查通过；合并后 Main CI [48056206456](https://github.com/fongap-labs/action-worker/actions/runs/48056206456)、主分支审计 [48056206440](https://github.com/fongap-labs/action-worker/actions/runs/48056206440) 和配置作用域审计 [48056206518](https://github.com/fongap-labs/action-worker/actions/runs/48056206518) 均成功。PR 以组织仓库 API 动态发现替代固定配置审计目标，复用稳定仓库 ID 和默认分支，且不授予能力；同时移除无运行流调用、将自声明 Actions Variables 错当能力授权的旧原型。组织仓库配置审计变更已合并，中央授权映射与发布/部署策略仍待后续迁移验证。
- 合并后两个 `repository_dispatch` PR Governance 运行 [48056606115](https://github.com/fongap-labs/action-worker/actions/runs/48056606115) 与 [48056583145](https://github.com/fongap-labs/action-worker/actions/runs/48056583145) 在 `Validate CI evidence` 失败；注释分别指出 Dev CI Evidence run `60968534267` 和 `60968520676` 失败。中央日志记录 PR #248/App Source 与 PR #107/Delta Suite 的编号、标题及 dev 目标；当前 token 无法读取两个源 run 详情（404），失败作业及根因仍待账户所有者核验。
- 此台账不能证明完整组织审计、参数迁移、发布/部署验收或量化性能目标已完成。

## 阶段台账

| 阶段 | 状态 | 已核实结果 | 未完成的验收 |
|---|---|---|---|
| P0 全量审计与基线 | 部分完成 | 已列出 9 个受管仓库、分支、标签/Release 与当前 PR 状态；9 个仓库默认分支均为 `main`。六个公开仓库主分支受保护；Delta Suite、App Source、Internal Vault 的当前分支均返回 `protected=false`。已核对仓库级变量/密钥计数及 Action Worker 六个 Environment 的作用域、计数和分支保护。最近 100 条 Actions 样本及 `total_count=40000` 上限均未作为累计用量结论。 | 组织级 Variables/Secrets 与 Actions 账单 API 对当前 token 返回 403；已登录设置页的多组名称列表存在作用域标题读取超时，组织级归属和数量仍未知；此前“为空”的记录不作为当前结论。Actions 账单与 Action Worker 仓库级权限 API 仍受 403 限制，实际用量及仓库级覆盖项未知；私有仓库 Rulesets API 明确要求升级套餐。`mcp-hub-ops` 自定义分支策略当前无任何分支条目，目标部署尚未获验证；Delta Suite #104 关闭未合并后仍留临时分支，待确认再清理。维持 GitHub Free；Secrets 值不读取，公开台账不记录 Secret 名称。 |
| P1 参数与动态发现 | 部分完成 | 已有 GitHub App 安装仓库清单发现、`.github/execution-manifest.json` 执行能力声明、统一参数解析器和失败关闭的配置审计。相关测试 24/24 通过；PR #2448 已合并，合并后中央 CI 运行 [48450416688](https://github.com/fongap-labs/action-worker/actions/runs/48450416688) 的 Prepare、Linux、Windows 和状态发布成功。PR #2402 的配置审计按稳定仓库 ID 动态发现目标，不自动授予能力。合并后对 ai-gateway、internal-vault/FongapCDN、internal-vault/server-edge、mcp-hub 的四次 `validation_only=true` 工作流均通过授权校验，部署步骤跳过（runs [48461970327](https://github.com/fongap-labs/action-worker/actions/runs/48461970327)、[48461978211](https://github.com/fongap-labs/action-worker/actions/runs/48461978211)、[48461987128](https://github.com/fongap-labs/action-worker/actions/runs/48461987128)、[48461996084](https://github.com/fongap-labs/action-worker/actions/runs/48461996084)）。 |
| P2 Action Worker 核心 | 部分完成 | Intake、PR 幂等、签名门禁、集中 CI 与可信执行包已有实现；治理策略的环境同步、漂移拒绝及已绑定 `admin-ops` 的消费者迁移已通过中央门禁和主分支运行。PR #2398 的目标仓库审计范围、无目标全量回退和授权检查已合并至主分支。 | 中央治理引擎与 38 个工作流尚未完成整体收敛、依赖/权限审计、故障恢复演练或工作流数量优化；目标仓库真实运行与性能基线比较仍待验证。中央 PR Governance 运行 [48056606115](https://github.com/fongap-labs/action-worker/actions/runs/48056606115) 记录 PR #248、标题 `chore(agent): centralize repository instructions`、目标 `dev`，对应 App Source #248；其 Dev CI Evidence run 为 [60968534267](https://github.com/fongap-labs/app-source/actions/runs/60968534267)。另一中央运行 [48056583145](https://github.com/fongap-labs/action-worker/actions/runs/48056583145) 记录 PR #107、相同标题和目标 `dev`，对应 Delta Suite #107；其 Dev CI Evidence run 为 [60968520676](https://github.com/fongap-labs/delta-suite/actions/runs/60968520676)。两个源 run 的步骤日志对当前连接仍返回 404；检查注释已确认失败发生在作业启动前，原因为 GitHub 账户近期付款失败或支出限额门槛，因而没有代码测试结果；账户实际状态仍待所有者核验。 |
| P3 分支、CI、发布、任务治理 | 部分完成 | 根 Agent 入口、PR/提交规范、中央 CI 调用器已在多个仓库接入。 | 原生规则集受 GitHub Free 与管理权限限制；软件补偿不能替代平台强制保护。正式与 Beta 发布、npm 双渠道、部署回滚和任务状态恢复尚未完成全量实测。MCP Hub #125 已合并至 `936c4b5eb571d1f4c12cad5a47589e8498ee4df9`；合并后中央 Linux/安全检查成功，但私有证据与 Windows 作业跳过，未证明产品部署。Plugins #638 当前 `Dev PR Governance` 与 `validate-merge-dev` 失败于 run [48080597828](https://github.com/fongap-labs/action-worker/actions/runs/48080597828)，PR Governance 仍待定于 [48084891107](https://github.com/fongap-labs/plugins/actions/runs/48084891107)；最近 merge-group 运行仍为 `startup_failure`，根因及成功队列验收待维护者复跑。Action Worker PR [#2406](https://github.com/fongap-labs/action-worker/pull/2406) 已于 2026-12-08 13:19 UTC 自动 squash 合并，提交 `ef8763ce478e20d3238ea8ecfe24bff1a6f07194`；PR 全套检查通过，main CI [48068983081](https://github.com/fongap-labs/action-worker/actions/runs/48068983081) 与主分支审计 [48068982906](https://github.com/fongap-labs/action-worker/actions/runs/48068982906) 成功，脱敏错误类别诊断已上线。 |
| P4 全组织迁移 | 进行中 | 九个根指南迁移 PR 中 6 个已合并、1 个关闭未合并、2 个仍开放；Delta Suite #108 私有调用器升级已合并；Action Worker #2374 已建立受限单文件转移入口。Plugins #628/#630 已关闭未合并。 | Delta Suite #107 与 App Source #248 仍缺新的成功私有 CI 证据；常规 PAT/REST 检查读取返回 403，但 GitHub 检查诊断注释确认账户付款/支出限额门槛使作业未启动，私有测试作业被跳过。Plugins #628/#630 已关闭未合并，PR #636 已加入 `merge_group` 触发器；最近 10 次队列运行均为 `startup_failure`，当前仍缺成功证据。 |
| P5 清理与稳定性验收 | 未开始完整验收 | PR #2402 已清理一处无调用的旧能力发现原型；全量清理验收尚未开始。 | 废弃实现清理、隐私/安全全量回归、故障复现恢复、正式及 Beta 发布验证、性能与免费额度对比均未完成。 |

## 已确认的架构冲突

以下是当前代码中的待重构项，不表示已修复：

- `policies/repository-access.json` 仍保留迁移回退与 onboarding 写入器所需的权限映射；PR #2362 已加入环境策略漂移拒绝。四个只读消费者改用统一策略入口；迁移回退和 onboarding 写入器仍保留，未绑定更多作业到 `admin-ops`。
- `policies/rulesets.json` 仍维护开发分支禁用仓库名单和 Plugins 合并队列试点名单。
- 任务密钥、部署密钥及 Beta 发布/部署目标策略仍有任务、产品或仓库级映射。
- `docs/ARCHITECTURE_GOVERNANCE.md` 已要求名单与能力不进入中央源码，但当前策略尚未完全符合该边界。PR #2402 删除了无调用方的 `governance-discovery-engine.ts` 原型；该原型通过仓库可自行修改的 Actions Variables 推导授权，且吞掉 API 错误。移除它没有改变现行 `AW_REPOSITORY_POLICY` 授权，也没有完成中央固定授权映射迁移。

重构须将**动态发现与明确授权分离**，从可信仓库能力声明、平台权限及最小作用域凭据解析任务；未经授权不得因自动发现而取得写入、发布或部署权限。迁移过程中不能删除尚未被替代和验证的旧授权路径。

## 外部阻塞与权限边界

- Delta Suite #107 与 App Source #248 仍开放且当前 merge 状态为 UNSTABLE；常规 PAT/REST 对私有检查 API 返回 403。GitHub 检查诊断已读取 [Delta Suite #107 作业注释](https://github.com/fongap-labs/delta-suite/actions/runs/47765356570/job/146449153215) 与 [App Source #248 作业注释](https://github.com/fongap-labs/app-source/actions/runs/47765379601/job/146449230413)：作业因账户近期付款失败或支出限额门槛未启动，Linux/Windows/安全验证跳过，没有代码测试结果。保持 GitHub Free、不提高支出上限；账户所有者核对状态后，在免费额度范围内重跑。
- Plugins #628 的开发合并尝试 [47765399604](https://github.com/fongap-labs/action-worker/actions/runs/47765399604) 因 `Merge queue entry changed` 失败，随后 #628 于 2026-12-08 关闭未合并；#630 也关闭未合并。Action Worker #2374 提供受限 `promotion_path` 转移；Plugins PR #636 于 2026-12-07 14:56 UTC 将单文件通知 workflow 的 `merge_group` 触发器合并至 `main`。最近 10 次队列运行均为 `startup_failure`；最近运行 [48038752962](https://github.com/fongap-labs/plugins/actions/runs/48038752962) 没有 job 记录，仍无成功验收。
- 通过系统代理和 `fongap` CLI 身份可读取仓库级 Actions 元数据；组织级 Variables/Secrets API 与 Actions 账单 API 返回 403。登录后的组织设置 UI 确认组织 Variables/Secrets 均为空，不能把该结论归因于 API 403；实际 Actions 用量仍未知。Action Worker 仓库级 Actions 权限 API 返回 403，仓库级覆盖项未知。私有仓库 Rulesets API 明确受 GitHub Free 限制，三个私有仓库当前分支 API 均返回 `protected=false`。`mcp-hub-ops` 的自定义分支策略启用但分支条目为零；最新成功部署跳过 MCP Hub 专属步骤，尚未验证实际部署影响。维护者选择保持当前空分支允许列表，不执行生产部署；若以后需要开放，建议仅允许 Action Worker `main`，并另行授权部署验证。Delta Suite #104 关闭未合并后仍留 `aw-transfer/dev/104/47021568112`，仅作为待审清理候选。
- GitHub Free 下私有仓库原生保护能力有限。已观察到的中央软件门禁、审计与写入控制属于补偿措施，不等于合并前平台强制保护。
- Plugins Windows CI 失败后的详细私有测试日志被中央执行器隐藏；目前只有失败结论，未将原因推断为产品缺陷或环境故障。

## 尚未达成的量化目标

工作流减少比例、无效 CI 降幅、CI 耗时下降、免费 Actions 额度、参数重复率、常规自动化率、治理可用性和故障复发率都**尚未建立可比较的完整前后数据**。不得宣称 0% 硬编码、100% 一致性、99% 自动化、99.99% 可用性或任何性能改善，直到统计口径、基线和真实证据齐备。

## 下一步顺序

1. 保持免费账户约束，待账户所有者核对付款/额度状态，且确认仍符合 GitHub Free 使用范围后重跑 Delta Suite #107 与 App Source #248；不提升支出限额。
2. Plugins 的 `merge_group` 触发器已随 PR #636 合并。待 GitHub Actions 能启动队列 job 后，复核一次真实成功的 merge-group 运行，不重复转移文件。
3. 组织级 Variables/Secrets 已由 UI 确认为空，且当前计划不支持私有仓库使用这些组织配置；向账户所有者核对 Actions 账单/额度及 GitHub Free 下私有仓库平台能力；`mcp-hub-ops` 保持当前空分支允许列表，直到维护者另行授权；不以实际生产部署作为只读审计手段。`admin-ops` 的策略变量和受信任主分支 canary 已通过；保持密钥值不可读，公开台账不记录 Secret 名称。
4. 依据现有执行清单与 GitHub App 安装授权，设计并测试能力发现/授权合同；在迁移验证前保留当前回退路径，再逐步替换剩余固定仓库名单和能力映射。
5. 按信任域审计并收敛重复工作流、轮询、工具链安装及 CI 派发；每批变更用中央和目标仓库真实门禁验收。
6. 完成发布/部署、私有任务恢复、故障重试与回滚的安全演练后，清理已验证退役的旧实现，并更新本台账中的实测数据。
## 2026-12-09 实时治理基线补充

- 使用 fongap GitHub 连接器复核九个非归档仓库：均以 `main` 为默认分支；当前 `.github/workflows` 文件数为 action-worker 38、ai-gateway 2、external-vault 1、delta-suite 2、app-source 3、internal-vault 4、plugins 2、mcp-hub 1、delta 2，合计 55。静态扫描记录 489 个 `uses:` 引用，其中 339 个外部 Action 全部固定到 commit SHA，150 个为本地 Action 引用；未发现可变外部 Action 引用或缺失 workflow/job 权限声明，也未发现 `write-all`。对含高信任触发器的 14 个工作流（5 个 `workflow_run`、11 个 `pull_request_target`，有重叠）已完成工作流层的输入、源码检出、权限与调用关系复核；通知桥均不检出或执行 PR 源码。中央脚本与 GitHub App 实际授权仍需进一步静态审计，不能由 YAML 声明单独证明。
- 六个公开仓库共有 27 条活动仓库规则集。六个 `main` 规则集都要求 Pull Request、仅允许 squash，并要求对应的 `validate-merge` 状态；配置的审批数为 0，未要求 CODEOWNERS 审核或 review thread resolution。Delta、Plugins、External Vault 的正式标签规则均保护创建、更新和删除，并排除 Beta 标签；相应发布集成拥有规则集绕过能力。此审批配置是否继续适用于单人维护模式属于维护者决策，本轮未更改。
- Delta Suite、App Source、Internal Vault 的 Rulesets API 均明确返回 GitHub Free 升级套餐提示；这些私有仓库当前分支 API 返回 `protected=false`。维持免费账户，不把中央软件门禁描述为等同平台强制保护。组织 Variables/Secrets API 仍返回 403，但设置 UI 已确认两者为空；Actions 账单和仓库级 Actions 权限 API 仍返回 403；没有读取任何 Secret 值。
- 实时 PR 状态更正：Action Worker #2408 以 squash 合并，merge commit `8b272a26c15b48ed72eaa9eb136cda6b718c6abd`；合并后 CI [48157550218](https://github.com/fongap-labs/action-worker/actions/runs/48157550218)、主分支审计 [48157550106](https://github.com/fongap-labs/action-worker/actions/runs/48157550106) 与调度 [48157550135](https://github.com/fongap-labs/action-worker/actions/runs/48157550135) 成功。Action Worker #2411 以 `174e5e5647703f9e2db2af4aa14e34bf70c44af9` 合并；PR CI [48155465952](https://github.com/fongap-labs/action-worker/actions/runs/48155465952)、合并后 CI [48155895025](https://github.com/fongap-labs/action-worker/actions/runs/48155895025)、审计 [48155894976](https://github.com/fongap-labs/action-worker/actions/runs/48155894976) 和调度 [48155895052](https://github.com/fongap-labs/action-worker/actions/runs/48155895052) 成功。Action Worker #2412 以 `67ac20114c23fc5f48f071c424c52008c1dbdaa8` 合并；GitHub API 记录该 PR 的 squash auto-merge 由 fongap 启用，PR 中央 CI [48158118767](https://github.com/fongap-labs/action-worker/actions/runs/48158118767) 成功。合并后 Delta Chromium Ubuntu [48158118920](https://github.com/fongap-labs/action-worker/actions/runs/48158118920) 成功、macOS 作业当时仍在排队；新主分支 CI [48158532332](https://github.com/fongap-labs/action-worker/actions/runs/48158532332) 当时运行中，审计 [48158532351](https://github.com/fongap-labs/action-worker/actions/runs/48158532351)、调度 [48158532577](https://github.com/fongap-labs/action-worker/actions/runs/48158532577) 和配置作用域审计 [48158532427](https://github.com/fongap-labs/action-worker/actions/runs/48158532427) 成功。
- Delta #194 已关闭且未合并；合并提交 SHA 字段不是 merge（`merged=false`），Delta `main` 仍精确位于原 base `db1cf043cb94e17b1780160a8c55660e25a3c1dd`。不将其 4,142 文件的 dev→main 候选变更带入生产。
- 历史开放 PR 快照（8 项）已过期；此前列为 dirty 的 Action Worker #2413 后续已合并，合并后 CI [48194978508](https://github.com/fongap-labs/action-worker/actions/runs/48194978508)、审计 [48194978538](https://github.com/fongap-labs/action-worker/actions/runs/48194978538) 与调度 [48194978432](https://github.com/fongap-labs/action-worker/actions/runs/48194978432) 成功。截至 2026-12-09 最新组织搜索共有 5 项开放 PR：Action Worker #2423、AI Gateway #644、Plugins #638、App Source #248、Delta Suite #107；Action Worker #2420、#2421、#2422 均已合并。
- `mcp-hub-ops` 继续保持空分支允许列表，不执行生产部署。以上状态是本次只读快照，不代表 P0–P5 或量化验收完成。
## 2026-12-09 后验收状态

- Action Worker #2412 合并后的 Delta Chromium smoke [48158118920](https://github.com/fongap-labs/action-worker/actions/runs/48158118920) 已完成；Ubuntu 与 macOS 作业均成功。合并后 Action Worker 主分支 CI [48158532332](https://github.com/fongap-labs/action-worker/actions/runs/48158532332) 也已成功；此前记录的主分支审计 [48158532351](https://github.com/fongap-labs/action-worker/actions/runs/48158532351)、调度 [48158532577](https://github.com/fongap-labs/action-worker/actions/runs/48158532577) 与配置作用域审计 [48158532427](https://github.com/fongap-labs/action-worker/actions/runs/48158532427) 均成功。另一个独立主分支 macOS 验收运行 [48158532391](https://github.com/fongap-labs/action-worker/actions/runs/48158532391) 当时仍在执行，不替代已完成的 PR 后验收。
## 2026-12-09 权限与后验收复核

- Delta MCP smoke 的合并后运行 [48158118920](https://github.com/fongap-labs/action-worker/actions/runs/48158118920) 与独立主分支 macOS 运行 [48158532391](https://github.com/fongap-labs/action-worker/actions/runs/48158532391) 均完成成功；主分支 CI [48158532332](https://github.com/fongap-labs/action-worker/actions/runs/48158532332)、审计 [48158532351](https://github.com/fongap-labs/action-worker/actions/runs/48158532351)、调度 [48158532577](https://github.com/fongap-labs/action-worker/actions/runs/48158532577) 和配置作用域审计 [48158532427](https://github.com/fongap-labs/action-worker/actions/runs/48158532427) 均成功。
- 对 55 个工作流的权限块逐项扫描得到 13 个 job 层级写权限块（14 个具体 scope），0 个 workflow 层级写权限块，0 个 `write-all`：8 个通知桥使用 `statuses:write`，其余仅为 Action Worker 内的 `actions:write`、`deployments:write`、`attestations:write` 与 `id-token:write`。这是静态声明盘点，不证明 PAT/Secret 的实际权限；相关设置 API 仍受限。
- 本台账 PR [#2414](https://github.com/fongap-labs/action-worker/pull/2414) 的治理基线提交 [3990470](https://github.com/fongap-labs/action-worker/commit/3990470ee7bb1bc1c72c77fefb7f379c41b310e6) 经文档 CI [48165060901](https://github.com/fongap-labs/action-worker/actions/runs/48165060901) 验证成功：安全、命名、变更治理和 `validate-merge` 通过；静态分析、合同测试、私有沙箱和下游兼容按文档快检计划跳过。PR #2414 随后于 2026-12-09 合并，merge commit 为 `0d7494b61dc69dce517d63bb4499e470b8e8a737`。


## 二〇二六年十二月九日高信任触发器与私有持续集成版本复核

- 复核了 5 个 `workflow_run` 与 11 个 `pull_request_target` 触发面（14 个文件，两个通知桥同时使用两类触发）。八个通知桥均不检出 PR 分支；Pull Request 事件只把仓库身份、PR 编号和提交 SHA 作为环境变量，再用 JSON 构造固定的 Action Worker `repository_dispatch`，目标提交状态权限仅限 `statuses:write`。Delta Suite 与 Internal Vault 的 `workflow_run` 桥还校验运行名中的 PR/base/head 标识，并通过 API 核对 PR 仍开放且 SHA 未变化后才派发；不执行上游源码。
- Action Worker 的 `apply-repository-settings` 只接受成功、同仓库、main 分支的控制器运行；`resolve-dev-settings` 还要求已完成的可信 Intake，并仅选取其精确运行 URL 对应的签名 `Dev Write Guard` 结果。总控 `dev` 写审计只在同仓库 main 上的成功 `repository_dispatch` 合并发布及有效合并收据下继续；组织接入工作流对成功运行使用可信 main，不检出 PR 分支。实际 App 安装权限仍需结合平台设置另行核验。
- 三个私有仓库的私有 CI 调用器均用 `pull_request_target` 和 `contents:read` 调用固定 SHA 的 Action Worker 可复用工作流。中央工作流校验私有仓库身份及事件 base/head SHA，将私有 PR 合并快照与中央策略代码分别检出，设置 `persist-credentials:false`；工程验证在源私有仓库上下文运行。当前因账户付款/额度门槛，Linux、Windows 和安全作业均未启动，因此上述流程仍缺真实私有运行验收。

| 调用分支 | Action Worker 固定 SHA | 与当前 `main` 的提交差距 | 工作流文件比较 |
|---|---|---:|---|
| App Source `main` | `5355b7de15c7b84096a924fc3b41999fdea7e658` | 565 个提交 | 旧版 268 行；当前版 380 行，文件 blob 不同。旧版缺少动态工具链解析、快速源码语法门禁、独立安全/依赖作业、文档专用计划和最终结果聚合。 |
| App Source `dev` | `e66e799ac5ad8af6009dba48d50168262f8529c3` | 131 个提交 | 可复用工作流文件 blob 与当前 `main` 相同；中央脚本、策略及依赖仍使用该固定提交。 |
| Delta Suite `main` | `e66e799ac5ad8af6009dba48d50168262f8529c3` | 131 个提交 | 工作流文件 blob 与当前 `main` 相同；中央脚本、策略及依赖仍使用该固定提交。 |
| Delta Suite `dev` | `ed81d15325c5b8bce2a8faed04c54a928e04eb22` | 51 个提交 | 工作流文件 blob 与当前 `main` 相同；中央脚本、策略及依赖仍使用该固定提交。 |
| Internal Vault `main` | `de881fe4c3dcc214ebee24d31b5f3c213059b9fe` | 133 个提交 | 工作流文件 blob 与当前 `main` 相同；中央脚本、策略及依赖仍使用该固定提交。 |

- 当前只把以上差异作为受控版本漂移记录，不因相同工作流文件 blob 推断整个中央执行包相同。由于私有 CI 尚未真正运行，未改动这些 SHA，也未把任何更新合入源仓库；待账户所有者核对免费额度及付款状态后，先在私有分支运行每个目标 lane 的 CI，再决定是否更新并晋升。

## 2026-12-09 发布与部署工作流静态复核

- 范围：只读检查 Action Worker 的 `.github/workflows/release-app.yml`、`handle-release-dispatch.yml`、`release-npm-auto.yml`、`private-release-preflight.yml`、`deploy-source-script.yml` 及对应校验/发布脚本；未派发发布、npm 发包或生产部署，也未读取任何 Secret 值。
- 应用发布入口绑定完整源提交 SHA；中央校验读取该提交上的产品清单、校验 schema/路径和发布目标，并要求受管仓库能力授权。正式 main 发布还要求中央 CI 成功证据与可信 PR 合并写入凭据；dev Beta 走单独授权策略。私有手动发布预检要求私有仓库、workflow_dispatch、main 和事件 SHA 与请求 SHA 完全一致。
- 构建矩阵只允许中央 runner 策略标记为 sandbox 的执行环境，源码构建/验收脚本所在 job 声明 `contents:read`，没有 OIDC 或 attestation 写权限；私有 checkout 使用专用读取凭据且 `persist-credentials:false`。隐私扫描发生在首个构建产物上传前。后续独立 attestation job 不检出或执行源代码；正式发布包作业按签名工作流与控制提交校验构建证明，逐个比较资产 SHA256，并要求实际文件集合与产品清单完全相符。
- 发布分发会验证产物运行属于请求仓库且最终成功、产物唯一且未过期、清单和 provenance 与请求中的源仓库/SHA/运行 ID 一致；发布写 token 限于解析出的目标仓库。Plugins 稳定 npm 路径只接受受治理的 Draft Release，核对源提交、CI 与主分支写入证明、精确 tarball/checksum 和 SHA256；npm token 只注入独立 publish 步骤，脚本拒绝继承 GitHub 写 token，并在正式 GitHub tag 前核验 Registry integrity 与 `latest` dist-tag。
- source-script 部署要求中央主控从 `main` 运行；验证目标源的精确 SHA、分支 HEAD、中央 CI 成功证据及可信 PR 合并写入凭据，再按中央策略选取已存在的凭据 Environment。部署只给源入口传入固定基础环境、授权变量和按仓库/环境/产品解析的 Secret 列表；MCP Hub 变量采用硬编码名称白名单，AI Gateway 生产变量来自 `ai-gateway-ops`。Secret 文件设为仅当前用户可读写，遮罩后在启动源入口前删除暂存文件，结束时再次清理。成功生产部署的 GitHub Deployment 记录在受保护部署完成后另行写入。
- 未发现本轮静态检查范围内需要立即修补的发布/部署代码缺陷；结论仅覆盖源码结构，不证明 GitHub App/PAT 的实际安装权限、Environment 审批者、Secrets 作用域或真实生产成功。组织级 Secrets/Actions 权限接口仍返回 403，私有 CI 当前又被账单/额度拦截，相关运行验收继续受阻。
- 按维护者已选决定，`mcp-hub-ops` 的允许分支列表保持为空且不触发生产部署；该配置仍列为发布前阻塞项。恢复验收前需由维护者明确允许哪些受信任的 Action Worker 分支，并在不改变 GitHub Free 方案的条件下确认实际保护语义。
- 工具镜像发布与密钥预检补充复核：`release-tool.yml` 仅遍历显式工具清单，要求分发仓库 default HEAD 提交签名有效且中央 CI Evidence 成功；GitHub Release 镜像校验上游 checksum 与可用的 GitHub asset digest，CRAN 文件从审核过的 HTTPS URL 下载并比对策略中固定 SHA256，随后派发仍进入统一发布治理。发布密钥预检只在 main push 运行：先拒绝仓库级未保护私钥，再在 `admin-ops` 检查 RSA-3072+ 公私钥配对；GitHub App canary 核对 token 精确只包含单一目标仓库。发布密文烟测在普通 runner 用公钥封装、只上传密文，再由独立受保护 runner 用私钥解封并校验请求身份绑定。以上只读审阅源码，本轮未触发工具同步或密钥 canary，也未读取密钥材料；未取得这些专用工作流的新运行验收。


## 2026-12-09 仓库授权运行时失败关闭复核

- Action Worker PR [#2416](https://github.com/fongap-labs/action-worker/pull/2416) 将受保护的 `admin-ops` Environment 变量设为 GitHub Actions 授权的必需运行时来源。缺失时拒绝从版本化文件继续授权；Node 测试上下文不再绕过此检查，中央测试命令显式提供本地策略 fixture。
- Linux CI [48182893631](https://github.com/fongap-labs/action-worker/actions/runs/48182893631) 的安全、变更治理、命名、静态分析、合同测试、隔离沙箱、公开下游兼容和 `validate-merge` 全部通过。定向测试与 TypeScript/Biome 检查通过；Windows 本地全量 npm 测试仍受临时 Git、符号链接和系统 tar 限制。
- PR #2416 随后于 2026-12-09 合并至 `e52e1118bc5dd17f6092b3ceb9f81bed2efa2b51`；该变更本身未修改 Environment、授权 grant 或生产部署设置。

## 二〇二六年十二月九日组织级自动化设置复核

- 登录后的组织设置页面确认组织级 Actions Secrets 与 Variables 均为空；这是 UI 直接显示的结果，不是从此前 API 403 推断。页面说明当前计划下，组织级配置不能被私有仓库使用，因此私有参数与凭据继续留在仓库或受控 Environment 作用域。
- 组织 Actions 策略覆盖全部仓库，允许 Actions 与 reusable workflows。55 个 workflow 文件的静态扫描记录 489 个 `uses:` 引用，其中 339 个外部 Action 已固定到完整 commit SHA、150 个为本地 Action 引用，未发现可变外部 Action 引用。基于此基线，已启用完整 SHA 固定要求；GitHub 返回 `Allowed actions policy updated.`。本次没有收窄 Action 来源范围。
- 组织 `GITHUB_TOKEN` 默认权限为只读内容与 Packages，Actions 创建/批准 PR 的选项关闭；外部 PR 工作流要求首次贡献者审批。

## 2026-12-09 最新主分支与运行失败复核

- PR #2413 于 00:19 UTC 合并到 `3d7a06827358d6b76ec8c9b3751c69e4996a6ba9`；合并后的 CI [48194978508](https://github.com/fongap-labs/action-worker/actions/runs/48194978508)、主分支审计 [48194978538](https://github.com/fongap-labs/action-worker/actions/runs/48194978538) 与调度 [48194978432](https://github.com/fongap-labs/action-worker/actions/runs/48194978432) 成功；此前记录的 #2413 旧 base/dirty 状态已过期。
- 主分支 CI 对 App Source #248 与 Delta Suite #107 的私有验证分别运行 [48195178165](https://github.com/fongap-labs/action-worker/actions/runs/48195178165) 与 [48195119563](https://github.com/fongap-labs/action-worker/actions/runs/48195119563)；`Verify native private CI evidence (pilot)` 检查因不可验证的私有 CI 快照失败，Linux、Windows、安全作业跳过。随后的 PR 治理运行 [48195348659](https://github.com/fongap-labs/action-worker/actions/runs/48195348659)（App Source #248）与 [48195309166](https://github.com/fongap-labs/action-worker/actions/runs/48195309166)（Delta Suite #107）因目标 `Dev CI Evidence` 失败而拒绝放行；它们是 fail-closed 结果，不是 Action Worker 编译失败。
- 较早目标 CI 运行 `61040015816` 与 `61039995964` 的私有 run 详情经 API 和已登录 UI 均返回 404；无法确认这两次运行的具体失败根因。不得把此前付款/额度检查注释自动套用于这两个 run；等待账户所有者可读后复核。
- 后续中央主分支 CI 派发 [48200714982](https://github.com/fongap-labs/action-worker/actions/runs/48200714982) 与 [48200687675](https://github.com/fongap-labs/action-worker/actions/runs/48200687675) 在验证不可变源 CI 证据时失败，Linux、Windows 与安全作业跳过；PR Governance [48200873253](https://github.com/fongap-labs/action-worker/actions/runs/48200873253) 与 [48200864686](https://github.com/fongap-labs/action-worker/actions/runs/48200864686) 的 `Validate CI evidence` 也失败，中央日志引用源端 `Dev CI Evidence` run `61042553498` 和 `61042548566` 为失败。日志对源仓库与 PR 身份做了遮蔽，当前无法将 run 归属到具体仓库或核实失败步骤；这是源证据未通过导致的 fail-closed，不是 Action Worker 编译测试失败。
- AI Gateway PR [#644](https://github.com/fongap-labs/ai-gateway/pull/644) 的中央 PR 治理运行 [48195022942](https://github.com/fongap-labs/action-worker/actions/runs/48195022942) 因 `Change type chore must update CHANGELOG.md [Unreleased].` 失败。该 PR 同时修改协议请求处理代码；本次治理范围不授权产品行为变更，保持其待单独兼容性审阅，不通过只补 Changelog 来替它解除合并门禁。
- `mcp-hub-ops` 继续保持空分支允许列表，不运行生产部署。

## 2026-12-09 动态发现与授权边界复核

- `scripts/organization-repository-discovery.ts` 从组织 API 返回仓库数值 ID、完整名称、可见性、归档状态和默认分支；代码注释明确发现只提供身份/生命周期元数据，不授予能力。当前中央能力授权仍以仓库全名键入 `AW_REPOSITORY_POLICY` / `policies/repository-access.json`，因此稳定 ID 发现尚未贯通到授权协议。 对 `delta`、`plugins`、`mcp-hub`、`app-source`、`internal-vault`、`external-vault` 当前可读的执行清单进行抽查，均只声明 `operations.ci`；`action-worker`、`delta-suite`、`ai-gateway` 的请求返回 404，无法区分文件缺失与权限不可见。中央部署环境映射仍有 4 个目标条目、凭据环境路由 3 条、`deploy-only` 模式 1 条；未将这些生产关系改写成未经授权的自声明。
- PR #2416 合并前的日志曾报告 `Repository policy source: versioned migration fallback`。PR #2419 合并后的调度 [48226126499](https://github.com/fongap-labs/action-worker/actions/runs/48226126499) 暴露缺变量作业；PR #2420 合并后调度曾通过，但仓库设置/PR 分发运行 [48231410112](https://github.com/fongap-labs/action-worker/actions/runs/48231410112) 与 [48231309635](https://github.com/fongap-labs/action-worker/actions/runs/48231309635) 再次失败。PR #2423 对 38 个工作流完整扫描后补齐作业级 Environment。
- 截至 main 提交 `fad5aef584aa97b1c20edbd44185c6f98bc62140`，部署环境与凭据路由原分别保存在 `policies/deploy-environments.json` 和 `policies/deploy-credential-environments.json`；任务模式仍保存在 `policies/task-execution-modes.json`。PR #2458 删除两份无运行时消费者的旧映射并加入回归测试，已合并至 `987ac8a0e6799c995dff159ac0a0319277c6c063`。合并后 CI [48467151762](https://github.com/fongap-labs/action-worker/actions/runs/48467151762)、主分支审计 [48467151802](https://github.com/fongap-labs/action-worker/actions/runs/48467151802) 和总控调度 [48467151813](https://github.com/fongap-labs/action-worker/actions/runs/48467151813) 均成功。任务模式迁移及其他 P1 映射审计仍未完成。
- P1 阶段尚未完成验收。尚有 `repository-access.json` 静态对照/回退、中央仓库能力与发布固定映射，以及参数作用域和剩余消费者的全量迁移审计；新增常规仓库免改中央核心代码和不必要硬编码为零也尚未验收。

## 二〇二六年十二月九日合并后基线

- PR #2409 于 00:44 UTC 合并；PR #2410 于 00:56 UTC 合并，当前 `main` 位于 `58ddad7ee6c2c7b2b83db060b264d9eb611c3635`。#2410 合并后的 CI [48200516545](https://github.com/fongap-labs/action-worker/actions/runs/48200516545)、主分支审计 [48200516542](https://github.com/fongap-labs/action-worker/actions/runs/48200516542) 和总控调度 [48200516571](https://github.com/fongap-labs/action-worker/actions/runs/48200516571) 均成功。
- 组织治理台账 PR #2414 已合并至 `0d7494b61dc69dce517d63bb4499e470b8e8a737`；其原记录“仍为草稿”已过期。


## 二〇二六年十二月九日最新组织快照

- PR #2419/#2420/#2421/#2422 均已合并；当前 Action Worker `main` 为 `c10d824682b26c8ebf97d5d0dbfae1c625a4a499`。PR #2422 合并后的主分支 CI、审计和总控调度成功，但仓库设置与 PR 治理运行仍因缺少 `AW_REPOSITORY_POLICY` 失败；后续缺口由草稿 PR #2423 修复。
- PR #2420 在合并前保持草稿；前一 head [48221251920](https://github.com/fongap-labs/action-worker/actions/runs/48221251920) 与同步当时 main 后的全门禁 [48228369537](https://github.com/fongap-labs/action-worker/actions/runs/48228369537) 均成功，随后于 2026-12-09 合并至 `fdce534615d5bc39fe4241bb06d0e8fe93299868`。
- MCP Hub #125 已合并。合并提交上的 Action Worker `Main Write Guard` [48072674879](https://github.com/fongap-labs/action-worker/actions/runs/48072674879) 与 `CI Evidence` [48072784557](https://github.com/fongap-labs/action-worker/actions/runs/48072784557) 成功；中央安全和 Linux 检查成功，Windows 与私有原生证据作业跳过，因此没有部署验收结论。`mcp-hub-ops` 的允许分支列表保持为空，不执行生产部署，按维护者已确认的选择记录。
- Plugins PR #636 已合并，但最近 10 次 `merge_group` 运行仍均为 `startup_failure`；#638 当前失败/待定状态见 P3。Delta Suite #107 与 App Source #248 的私有验证仍因账户付款或支出门槛未能启动，代码测试证据缺失。AI Gateway #644 的 PR Governance 仍为待定，未将其视为通过。
- 组织范围最新搜索发现 5 个开放 PR：#2423、#644、#638、#248、#107。组织级 Variables/Secrets 的当前数量与作用域尚未核实，组织账单与仓库级 Actions 覆盖项仍受 API 403 限制；私有仓库原生 rulesets 受 GitHub Free 限制。秘密值未读取。P0–P5 与量化验收仍未完成。
