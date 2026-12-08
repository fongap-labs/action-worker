# 组织级治理重构台账

更新时间：2026-12-08（Asia/Shanghai）
状态：**进行中；全组织重构尚未完成。** 本台账只记录已取得的证据、正在执行的工作、阻塞项和未验收目标。

## 当前摘要

- Action Worker 中央治理 PR [#2350](https://github.com/fongap-labs/action-worker/pull/2350)、[#2351](https://github.com/fongap-labs/action-worker/pull/2351)、[#2353](https://github.com/fongap-labs/action-worker/pull/2353)、[#2354](https://github.com/fongap-labs/action-worker/pull/2354) 均已合并并通过各自门禁。
- Action Worker PR [#2356](https://github.com/fongap-labs/action-worker/pull/2356) 通过中央运行 [47644593733](https://github.com/fongap-labs/action-worker/actions/runs/47644593733) 全部检查后自动 squash 合并，合并提交为 `ef0de037cda76b8a9ab26c289769d1599eba5c9f`。Windows CI 命令现在来自固定目标基线执行清单；中央仓库/分支静态路由表及 Linux 兼容路径中的最后一处同类校验已移除。
- Action Worker 仓库策略迁移 PR [#2358](https://github.com/fongap-labs/action-worker/pull/2358) 与 [#2359](https://github.com/fongap-labs/action-worker/pull/2359) 均通过安全、命名、变更治理、静态分析、合同测试、私有沙箱集成和公开下游兼容检查后由中央自动 squash 合并：#2358 运行 [47651723477](https://github.com/fongap-labs/action-worker/actions/runs/47651723477) 合并提交 `b8ad7c688fc675de198ba2be1f07eacb534946f2`；#2359 运行 [47652547966](https://github.com/fongap-labs/action-worker/actions/runs/47652547966) 合并提交 `40f19053e9802005246f4a65a61b18c149a85ef7`。Intake 的三个主控作业和 Central CI 准备作业现优先读取 `admin-ops` Environment 的 `AW_REPOSITORY_POLICY`；AW_REPOSITORY_POLICY 已由维护者配置；主分支运行 [47654090408](https://github.com/fongap-labs/action-worker/actions/runs/47654090408) 第 2 次尝试验证 Intake 三个主控作业读取 Environment 策略且 App token 签发成功。迁移回退仍保留。
- Action Worker 策略漂移守卫 PR [#2362](https://github.com/fongap-labs/action-worker/pull/2362) 已合并；环境变量与版本回退不一致时会在签发令牌前失败。主分支 canary 已从 `admin-ops` Environment 读取策略并成功签发 GitHub App 令牌。
- Action Worker PR [#2363](https://github.com/fongap-labs/action-worker/pull/2363)、[#2364](https://github.com/fongap-labs/action-worker/pull/2364)、[#2365](https://github.com/fongap-labs/action-worker/pull/2365)、[#2366](https://github.com/fongap-labs/action-worker/pull/2366)、[#2367](https://github.com/fongap-labs/action-worker/pull/2367) 均已合并。只读策略消费者已统一；Plugins Windows 诊断和 resolver 隔离已修复；策略 Environment 同步与 JSON 对象比较修复已合并。运行 [47722491707](https://github.com/fongap-labs/action-worker/actions/runs/47722491707) 的 Environment token 签发及 `AW_REPOSITORY_POLICY` 同步步骤成功，复用了现有 `vars.AW_APP_CLIENT_ID` 和 `secrets.AW_APP_PRIVATE_KEY`，没有在 `admin-ops` 新增 `AW_APP_CLIENT_ID`。
- Action Worker PR [#2370](https://github.com/fongap-labs/action-worker/pull/2370) 已合并：onboarding 同步会先校验 Environment 当前值与父版本策略，漂移时失败关闭，同步后回读确认；主分支验证运行 [47740924404](https://github.com/fongap-labs/action-worker/actions/runs/47740924404) 成功。PR [#2371](https://github.com/fongap-labs/action-worker/pull/2371) 与 [#2372](https://github.com/fongap-labs/action-worker/pull/2372) 分别将策略传入既有 `admin-ops` 审计作业及其余已绑定作业；#2372 在 12 个作业、12 个工作流约束下完成 21 处变量引用合同检查，中央运行 [47743151222](https://github.com/fongap-labs/action-worker/actions/runs/47743151222) 全绿并自动合并至 `9dc3ecff35803a93c594335423aa31993ab09018`。主分支仓库设置运行 [47743391098](https://github.com/fongap-labs/action-worker/actions/runs/47743391098)、主分支 CI [47743391079](https://github.com/fongap-labs/action-worker/actions/runs/47743391079)、总控调度和主分支审计均成功。所有变更复用现有 `vars.AW_APP_CLIENT_ID` 与 `secrets.AW_APP_PRIVATE_KEY`，没有向 `admin-ops` 添加 App client ID 或扩大环境绑定。
- Action Worker PR [#2374](https://github.com/fongap-labs/action-worker/pull/2374) 已合并，提供经授权的单文件 `promotion_path` 晋升路径和 merge-group 引导能力；合并提交为 `d579ce7218c939575fc93c4af209d587e11ce6e8`，PR 检查及主分支运行 [47760343908](https://github.com/fongap-labs/action-worker/actions/runs/47760343908) 通过。
- 九个受管分支的根指南迁移 PR 中，**6 个已合并、3 个仍开放**。Delta `dev` PR [#183](https://github.com/fongap-labs/delta/pull/183) 已在中央安全、Linux、Windows CI 和 `validate-merge-dev` 全绿后由治理工作流 squash 合并；Delta `next` PR [#184](https://github.com/fongap-labs/delta/pull/184) 也已合并。
- Delta Suite #107、Plugins #628、App Source #248 仍开放。Delta Suite #108 私有调用器升级已合并。最新 Delta Suite 私有 CI 运行 [47765356570](https://github.com/fongap-labs/delta-suite/actions/runs/47765356570) 与 App Source 运行 [47765379601](https://github.com/fongap-labs/app-source/actions/runs/47765379601) 的检查注释均显示账户近期付款失败或支出限额导致作业未启动，未形成测试证据；两个 PR 正文已记录此证据。
- Plugins #628 的中央安全、Linux、Windows 检查在 [47728500440](https://github.com/fongap-labs/action-worker/actions/runs/47728500440) 通过。当前开发合并尝试 [47765399604](https://github.com/fongap-labs/action-worker/actions/runs/47765399604) 的 `Dev PR Governance` 与 `validate-merge-dev` 通过，但 `Development squash merge (operational)` 因 `Merge queue entry changed` 失败；PR 仍开放。`plugins/main` 的 `notify-action-worker.yml` 只响应 `pull_request_target` 与 `push`，没有 `merge_group`，因此默认分支没有可供队列验证的合并组运行。PR [#629](https://github.com/fongap-labs/plugins/pull/629) 因普通 PR 不得以 `main` 为目标而被中央策略拒绝并关闭。Action Worker PR [#2374](https://github.com/fongap-labs/action-worker/pull/2374) 已在 [提交 d579ce7](https://github.com/fongap-labs/action-worker/commit/d579ce7218c939575fc93c4af209d587e11ce6e8) 合并，提供受限的 `promotion_path` 单文件晋升入口。PR [#630](https://github.com/fongap-labs/plugins/pull/630) 仅作为来源控制 PR，指定 `.github/workflows/notify-action-worker.yml`，不可直接合并；尚未触发授权工作流，也未生成暂存 PR。
- 2026-12-08 只读复核（使用 `fongap` 身份和系统代理）：9 个组织仓库中 3 个私有；Action Worker 当前只有 `main`，含 38 个工作流文件。最近 100 条 Actions 运行样本中，26 条由 `workflow_run` 触发仓库设置工作流，20 条由 `workflow_run` 触发 Intake；API 的 `total_count=40000` 是可读取上限，不能作为真实累计用量。仓库级 Actions 元数据可读：Action Worker 有 5 个仓库变量、17 个仓库密钥和 6 个 Environment；另外 8 个仓库各有 0 个仓库变量、1 个仓库密钥，API 未列出 Environment。Action Worker 的 Environment 为 `admin-ops`（3 变量/3 密钥，允许 `main`）、`ai-gateway-ops`（21/15，无分支策略）、`governance-policy`（0/0，无分支策略）、`internal-vault-ops`（0/0，无分支策略）、`mcp-hub-ops`（9/6，自定义分支策略但允许分支列表为空）和 `production`（0/0，允许 `main` 并等待 5 分钟）。只读取名称与作用域；密钥值未读取，公开台账不列密钥名称。主分支 `validate-ci` 运行 [48013710160](https://github.com/fongap-labs/action-worker/actions/runs/48013710160) 成功。部署运行 [48014179192](https://github.com/fongap-labs/action-worker/actions/runs/48014179192) 虽成功，但跳过 MCP Hub 专属步骤，不能证明 MCP Hub 部署可用；`mcp-hub-ops` 的零分支配置应按 GitHub 的 [自定义部署分支策略](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments#deployment-branches-and-tags) 继续核实，未擅自修改。分支/标签/发布快照：9 个仓库默认分支均为 `main`；六个公开仓库主分支均返回 `protected=true`，三个私有仓库所有当前分支均返回 `protected=false`。Delta 同时有 `dev/next`，Plugins 有 `dev`、没有 `next`。GitHub Tags/Releases 计数：Plugins 7/7（Beta）、Delta 2/2（Beta）、External Vault 37/37（含正式与预发布包）、AI Gateway 1/0，其他仓库 0/0。开放 PR 头分支均已识别；Delta Suite #104 已关闭且未合并，`aw-transfer/dev/104/47021568112` 保留为待审清理候选，未删除任务或队列分支。Action Worker 仓库 Actions 权限端点 `actions/permissions` 与 `actions/permissions/workflow` 返回 403，GITHUB_TOKEN 默认权限与 Actions 允许策略未知。私有仓库 Rulesets API 明确要求升级套餐；组织级 Variables/Secrets 与 Actions 账单 API 对当前 token 返回 403，P0 仍部分受阻。
- Action Worker PR [#2398](https://github.com/fongap-labs/action-worker/pull/2398) 已于 2026-12-08 合并，合并提交为 `b27358bff68e71c845d214274afdbe727d9806c3`。该 PR 将 `MAIN_WRITE_AUDIT_REPOSITORY` 范围用于定向 `repository_dispatch` Intake：目标由运行时 `AW_REPOSITORY_POLICY` 校验；缺少目标时保留全组织巡检。Head `bdfa10b` 的中央 CI 运行 [48024655058](https://github.com/fongap-labs/action-worker/actions/runs/48024655058) 中安全、变更治理、命名、静态分析、私有沙箱集成、合同测试、公开下游兼容和 `validate-merge` 全部通过。合并后的 `main` 提交 `a3512e9` 之 `validate-ci` [运行 48030840713](https://github.com/fongap-labs/action-worker/actions/runs/48030840713) 与主分支审计 [运行 48030840600](https://github.com/fongap-labs/action-worker/actions/runs/48030840600) 成功；目标仓库实际运行与性能变化仍待验证。
- Action Worker PR [#2400](https://github.com/fongap-labs/action-worker/pull/2400) 已于 2026-12-08 合并，合并提交为 `0c8043250c3ffec383b6f7b4bd277b53337fbc29`。PR 运行 [48036321711](https://github.com/fongap-labs/action-worker/actions/runs/48036321711) 的安全、变更治理、命名与 `validate-merge` 通过；该文档变更按快速计划跳过静态分析、合同测试、私有沙箱及下游检查。合并后的 `main` CI [48038294232](https://github.com/fongap-labs/action-worker/actions/runs/48038294232) 与主分支审计 [48038294584](https://github.com/fongap-labs/action-worker/actions/runs/48038294584) 成功。之后两次自动私有 `dev` CI 证据派发 [48038438700](https://github.com/fongap-labs/action-worker/actions/runs/48038438700)、[48038487973](https://github.com/fongap-labs/action-worker/actions/runs/48038487973) 因来源证据缺失、过期或不完整失败；日志遮罩了仓库身份，不能归因到具体 PR。
- Action Worker PR [#2402](https://github.com/fongap-labs/action-worker/pull/2402) 仍为草稿，当前提交 `f415e90c3a2b3a197584f4ec27313eb86923b4c2` 的中央运行 [48052936181](https://github.com/fongap-labs/action-worker/actions/runs/48052936181) 所有检查通过。PR 以组织仓库 API 动态发现替代固定配置审计目标，复用稳定仓库 ID 和默认分支，且不授予能力；同时移除无运行流调用、将自声明 Actions Variables 错当能力授权的旧原型。配置审计变更尚未合并，中央授权映射与发布/部署策略仍待后续迁移验证。
- 此台账不能证明完整组织审计、参数迁移、发布/部署验收或量化性能目标已完成。

## 阶段台账

| 阶段 | 状态 | 已核实结果 | 未完成的验收 |
|---|---|---|---|
| P0 全量审计与基线 | 部分完成 | 已列出 9 个受管仓库、分支、标签/Release 与当前 PR 状态；9 个仓库默认分支均为 `main`。六个公开仓库主分支受保护；Delta Suite、App Source、Internal Vault 的当前分支均返回 `protected=false`。已核对仓库级变量/密钥计数及 Action Worker 六个 Environment 的作用域、计数和分支保护。最近 100 条 Actions 样本及 `total_count=40000` 上限均未作为累计用量结论。 | 组织级 Variables/Secrets、Actions 账单和 Action Worker 仓库 Actions 权限 API 对当前 token 返回 403；私有仓库 Rulesets API 明确要求升级套餐。`mcp-hub-ops` 自定义分支策略当前无任何分支条目，目标部署尚未获验证；Delta Suite #104 关闭未合并后仍留临时分支，待确认再清理。维持 GitHub Free；Secrets 值不读取，公开台账不记录 Secret 名称。 |
| P1 参数与动态发现 | 部分完成 | 已有 GitHub App 安装仓库清单发现及 `.github/execution-manifest.json` 执行能力声明；Windows CI 使用固定目标基线执行清单。策略 Environment 同步已失败关闭，12 个已绑定 `admin-ops` 的工作流消费者通过合同检查；相关主分支运行成功。PR #2402 为配置审计新增组织仓库动态发现，完整 CI 通过；该发现只提供审计范围，不授予执行能力。 | 中央授权、能力及发布/部署关系仍含固定映射；Central CI prepare 和其余消费者仍需独立运行验证，统一参数解析及迁移审计未完成。PR #2402 尚未合并。 |
| P2 Action Worker 核心 | 部分完成 | Intake、PR 幂等、签名门禁、集中 CI 与可信执行包已有实现；治理策略的环境同步、漂移拒绝及已绑定 `admin-ops` 的消费者迁移已通过中央门禁和主分支运行。PR #2398 的目标仓库审计范围、无目标全量回退和授权检查已合并至主分支。 | 中央治理引擎与 38 个工作流尚未完成整体收敛、依赖/权限审计、故障恢复演练或工作流数量优化；目标仓库真实运行与性能基线比较仍待验证。 |
| P3 分支、CI、发布、任务治理 | 部分完成 | 根 Agent 入口、PR/提交规范、中央 CI 调用器已在多个仓库接入。 | 原生规则集受 GitHub Free 与管理权限限制；软件补偿不能替代平台强制保护。正式与 Beta 发布、npm 双渠道、部署回滚和任务状态恢复尚未完成全量实测。 |
| P4 全组织迁移 | 进行中 | 6/9 个根指南分支 PR 已合并；Delta Suite #108 私有调用器升级已合并；Action Worker #2374 已建立受限单文件晋升入口。Plugins #628 的中央开发门禁通过。 | Delta Suite #107 与 App Source #248 的私有 CI 被 GitHub 账单状态阻止启动；Plugins #628 的受控开发合并仍未完成，`main` 缺少 `merge_group` 运行。PR #630 控制来源开放，单文件授权转移尚未执行。 |
| P5 清理与稳定性验收 | 未开始完整验收 | 当前合并只覆盖所列治理变更。 | 废弃实现清理、隐私/安全全量回归、故障复现恢复、正式及 Beta 发布验证、性能与免费额度对比均未完成。 |

## 已确认的架构冲突

以下是当前代码中的待重构项，不表示已修复：

- `policies/repository-access.json` 仍保留迁移回退与 onboarding 写入器所需的权限映射；PR #2362 已加入环境策略漂移拒绝。四个只读消费者改用统一策略入口；迁移回退和 onboarding 写入器仍保留，未绑定更多作业到 `admin-ops`。
- `policies/rulesets.json` 仍维护开发分支禁用仓库名单和 Plugins 合并队列试点名单。
- 任务密钥、部署密钥及 Beta 发布/部署目标策略仍有任务、产品或仓库级映射。
- `docs/ARCHITECTURE_GOVERNANCE.md` 已要求名单与能力不进入中央源码，但当前策略尚未完全符合该边界。PR #2402 删除了无调用方的 `governance-discovery-engine.ts` 原型；该原型通过仓库可自行修改的 Actions Variables 推导授权，且吞掉 API 错误。移除它没有改变现行 `AW_REPOSITORY_POLICY` 授权，也没有完成中央固定授权映射迁移。

重构须将**动态发现与明确授权分离**，从可信仓库能力声明、平台权限及最小作用域凭据解析任务；未经授权不得因自动发现而取得写入、发布或部署权限。迁移过程中不能删除尚未被替代和验证的旧授权路径。

## 外部阻塞与权限边界

- Delta Suite #107 与 App Source #248 截至此前最近一次私有 Actions 检查注释明确显示，近期账户付款失败或支出限额导致作业未启动。保持 GitHub Free，不提高支出上限；账户所有者核对账单状态及现有免费额度后，重跑私有 CI 和中央门禁。
- Plugins #628 的开发合并尝试 [47765399604](https://github.com/fongap-labs/action-worker/actions/runs/47765399604) 因 `Merge queue entry changed` 结束，PR 未合并；`plugins/main` 的 `notify-action-worker.yml` 缺少 `merge_group` 事件。Action Worker #2374 已提供 `promotion_path` 受限转移。对 Plugins #630 只以 `operation=transfer`、`repository=plugins`、`pr_number=630`、`confirm=true`、`promotion_path=.github/workflows/notify-action-worker.yml` 触发 `authorize-branch-transfer.yml`，由其生成单文件暂存 PR；不要直接合并 #630。
- 通过系统代理和 `fongap` CLI 身份可读取仓库级 Actions 元数据；组织级 Variables/Secrets、Actions 账单和 Action Worker 仓库 Actions 权限 API 返回 403，不能据此推断配置为空或用量为零。私有仓库 Rulesets API 明确受 GitHub Free 限制，三个私有仓库当前分支 API 均返回 `protected=false`。`mcp-hub-ops` 的自定义分支策略启用但分支条目为零；最新成功部署跳过 MCP Hub 专属步骤，尚未验证实际部署影响。不得在没有目标运行证据与维护者授权的情况下扩大生产环境可部署分支。Delta Suite #104 关闭未合并后仍留 `aw-transfer/dev/104/47021568112`，仅作为待审清理候选。
- GitHub Free 下私有仓库原生保护能力有限。已观察到的中央软件门禁、审计与写入控制属于补偿措施，不等于合并前平台强制保护。
- Plugins Windows CI 失败后的详细私有测试日志被中央执行器隐藏；目前只有失败结论，未将原因推断为产品缺陷或环境故障。

## 尚未达成的量化目标

工作流减少比例、无效 CI 降幅、CI 耗时下降、免费 Actions 额度、参数重复率、常规自动化率、治理可用性和故障复发率都**尚未建立可比较的完整前后数据**。不得宣称 0% 硬编码、100% 一致性、99% 自动化、99.99% 可用性或任何性能改善，直到统计口径、基线和真实证据齐备。

## 下一步顺序

1. 保持免费账户约束，待 Actions 额度或付款状态恢复后重跑 Delta Suite #107 与 App Source #248；不提升支出限额。
2. 对 Plugins #630 运行 Action Worker `authorize-branch-transfer.yml`，仅晋升 `.github/workflows/notify-action-worker.yml`；让生成的单文件暂存 PR 通过现有主分支门禁，随后关闭控制 PR #630、重跑 #628，并核实 `merge_group` 运行及最终受控合并。
3. 继续完成只读组织设置基线，向账户所有者核对组织级 Variables/Secrets、Actions 账单用量及 GitHub Free 下私有仓库平台能力；针对 `mcp-hub-ops` 找到并运行一次实际 MCP Hub 生产部署验证空分支策略的影响，再由维护者决定是否调整分支规则。`admin-ops` 的策略变量和受信任主分支 canary 已通过；保持密钥值不可读，公开台账不记录 Secret 名称。
4. 依据现有执行清单与 GitHub App 安装授权，设计并测试能力发现/授权合同；在迁移验证前保留当前回退路径，再逐步替换剩余固定仓库名单和能力映射。
5. 按信任域审计并收敛重复工作流、轮询、工具链安装及 CI 派发；每批变更用中央和目标仓库真实门禁验收。
6. 完成发布/部署、私有任务恢复、故障重试与回滚的安全演练后，清理已验证退役的旧实现，并更新本台账中的实测数据。

