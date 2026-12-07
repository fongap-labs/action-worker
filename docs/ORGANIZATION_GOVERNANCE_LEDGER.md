# 组织级治理重构台账

更新时间：2026-12-07 11:38（Asia/Shanghai）
状态：**进行中；全组织重构尚未完成。** 本台账只记录已取得的证据、正在执行的工作、阻塞项和未验收目标。

## 当前摘要

- Action Worker 中央治理 PR [#2350](https://github.com/fongap-labs/action-worker/pull/2350)、[#2351](https://github.com/fongap-labs/action-worker/pull/2351)、[#2353](https://github.com/fongap-labs/action-worker/pull/2353)、[#2354](https://github.com/fongap-labs/action-worker/pull/2354) 均已合并并通过各自门禁。
- Action Worker PR [#2356](https://github.com/fongap-labs/action-worker/pull/2356) 通过中央运行 [47644593733](https://github.com/fongap-labs/action-worker/actions/runs/47644593733) 全部检查后自动 squash 合并，合并提交为 `ef0de037cda76b8a9ab26c289769d1599eba5c9f`。Windows CI 命令现在来自固定目标基线执行清单；中央仓库/分支静态路由表及 Linux 兼容路径中的最后一处同类校验已移除。
- Action Worker 仓库策略迁移 PR [#2358](https://github.com/fongap-labs/action-worker/pull/2358) 与 [#2359](https://github.com/fongap-labs/action-worker/pull/2359) 均通过安全、命名、变更治理、静态分析、合同测试、私有沙箱集成和公开下游兼容检查后由中央自动 squash 合并：#2358 运行 [47651723477](https://github.com/fongap-labs/action-worker/actions/runs/47651723477) 合并提交 `b8ad7c688fc675de198ba2be1f07eacb534946f2`；#2359 运行 [47652547966](https://github.com/fongap-labs/action-worker/actions/runs/47652547966) 合并提交 `40f19053e9802005246f4a65a61b18c149a85ef7`。Intake 的三个主控作业和 Central CI 准备作业现优先读取 `admin-ops` Environment 的 `AW_REPOSITORY_POLICY`；AW_REPOSITORY_POLICY 已由维护者配置；主分支运行 [47654090408](https://github.com/fongap-labs/action-worker/actions/runs/47654090408) 第 2 次尝试验证 Intake 三个主控作业读取 Environment 策略且 App token 签发成功。迁移回退仍保留。
- Action Worker 策略漂移守卫 PR [#2362](https://github.com/fongap-labs/action-worker/pull/2362) 已合并；环境变量与版本回退不一致时会在签发令牌前失败。主分支 canary 已从 `admin-ops` Environment 读取策略并成功签发 GitHub App 令牌。
- Action Worker PR [#2363](https://github.com/fongap-labs/action-worker/pull/2363)、[#2364](https://github.com/fongap-labs/action-worker/pull/2364)、[#2365](https://github.com/fongap-labs/action-worker/pull/2365)、[#2366](https://github.com/fongap-labs/action-worker/pull/2366)、[#2367](https://github.com/fongap-labs/action-worker/pull/2367) 均已合并。只读策略消费者已统一；Plugins Windows 诊断和 resolver 隔离已修复；策略 Environment 同步与 JSON 对象比较修复已合并。运行 [47722491707](https://github.com/fongap-labs/action-worker/actions/runs/47722491707) 的 Environment token 签发及 `AW_REPOSITORY_POLICY` 同步步骤成功，复用了现有 `vars.AW_APP_CLIENT_ID` 和 `secrets.AW_APP_PRIVATE_KEY`，没有在 `admin-ops` 新增 `AW_APP_CLIENT_ID`。
- Action Worker PR [#2370](https://github.com/fongap-labs/action-worker/pull/2370) 已合并：onboarding 同步会先校验 Environment 当前值与父版本策略，漂移时失败关闭，同步后回读确认；主分支验证运行 [47740924404](https://github.com/fongap-labs/action-worker/actions/runs/47740924404) 成功。PR [#2371](https://github.com/fongap-labs/action-worker/pull/2371) 与 [#2372](https://github.com/fongap-labs/action-worker/pull/2372) 分别将策略传入既有 `admin-ops` 审计作业及其余已绑定作业；#2372 在 12 个作业、12 个工作流约束下完成 21 处变量引用合同检查，中央运行 [47743151222](https://github.com/fongap-labs/action-worker/actions/runs/47743151222) 全绿并自动合并至 `9dc3ecff35803a93c594335423aa31993ab09018`。主分支仓库设置运行 [47743391098](https://github.com/fongap-labs/action-worker/actions/runs/47743391098)、主分支 CI [47743391079](https://github.com/fongap-labs/action-worker/actions/runs/47743391079)、总控调度和主分支审计均成功。所有变更复用现有 `vars.AW_APP_CLIENT_ID` 与 `secrets.AW_APP_PRIVATE_KEY`，没有向 `admin-ops` 添加 App client ID 或扩大环境绑定。
- 九个受管分支的根指南迁移 PR 中，**6 个已合并、3 个仍开放**。Delta `dev` PR [#183](https://github.com/fongap-labs/delta/pull/183) 已在中央安全、Linux、Windows CI 和 `validate-merge-dev` 全绿后由治理工作流 squash 合并；Delta `next` PR [#184](https://github.com/fongap-labs/delta/pull/184) 也已合并。
- Delta Suite #107、Plugins #628、App Source #248 仍开放。Delta Suite 私有源码调用器升级 PR [#108](https://github.com/fongap-labs/delta-suite/pull/108) 已于 2026-12-07 合并。#107 与 #248 的私有 CI 作业未启动；GitHub 标注近期付款失败或支出限额阻止执行。
- Plugins #628 的中央安全、Linux、Windows 检查均在运行 [47728500440](https://github.com/fongap-labs/action-worker/actions/runs/47728500440) 通过；受控开发合并在 [47731715891](https://github.com/fongap-labs/action-worker/actions/runs/47731715891) 两次因 `Merge queue entry changed` 退出。`plugins/dev` 工作流有 `merge_group`，但默认分支 `main` 没有，仓库未产生对应 merge_group 运行。PR [#629](https://github.com/fongap-labs/plugins/pull/629) 试图将中央已批准的通知模板同步到 `main`，被 Action Worker 中央 PR 治理运行 [47736520216](https://github.com/fongap-labs/action-worker/actions/runs/47736520216) 按“Ordinary PR must target dev; main requires authorized dev transfer”拒绝后已关闭。现有 `authorize-branch-transfer.yml` 只接受 `main`/`dev` 间的受管 PR，并锁定分支快照或经过验证的合并树；它不能只晋升单个文件，当前 `dev` 整体树也包含其他变更，因此没有启动转移或写入。
- 此台账不能证明完整组织审计、参数迁移、发布/部署验收或量化性能目标已完成。

## 阶段台账

| 阶段 | 状态 | 已核实结果 | 未完成的验收 |
|---|---|---|---|
| P0 全量审计与基线 | 部分完成 | 已列出 9 个受管仓库及当前分支/PR 状态。当前快照统计 Action Worker 38 个工作流、全组织 55 个工作流、32 个并发组、9 个定时任务；Action Worker 含 15/30 分钟轮询任务。 | 需核对组织及仓库 Variables/Secrets 的名称与作用域、Environments、原生分支保护、Actions 免费额度及真实用量。维护者指定并配置 `admin-ops` Environment；主分支运行 [47654090408](https://github.com/fongap-labs/action-worker/actions/runs/47654090408) 第 2 次尝试验证成功。连接器缺少配置元数据读取权限，Secrets 值不读取。 |
| P1 参数与动态发现 | 部分完成 | 已有 GitHub App 安装仓库清单发现及 `.github/execution-manifest.json` 执行能力声明；Windows CI 使用固定目标基线执行清单。策略 Environment 同步已失败关闭，12 个已绑定 `admin-ops` 的工作流消费者通过合同检查；相关主分支运行成功。 | 中央授权、能力及发布/部署关系仍含固定映射；Central CI prepare 和其余消费者仍需独立运行验证，统一参数解析及迁移审计未完成。 |
| P2 Action Worker 核心 | 部分完成 | Intake、PR 幂等、签名门禁、集中 CI 与可信执行包已有实现；治理策略的环境同步、漂移拒绝及已绑定 `admin-ops` 的消费者迁移已通过中央门禁和主分支运行。 | 中央治理引擎与 38 个工作流尚未完成整体收敛、依赖/权限审计、故障恢复演练或工作流数量优化。 |
| P3 分支、CI、发布、任务治理 | 部分完成 | 根 Agent 入口、PR/提交规范、中央 CI 调用器已在多个仓库接入。 | 原生规则集受 GitHub Free 与管理权限限制；软件补偿不能替代平台强制保护。正式与 Beta 发布、npm 双渠道、部署回滚和任务状态恢复尚未完成全量实测。 |
| P4 全组织迁移 | 进行中 | 6/9 个根指南分支 PR 已合并；Delta Suite #108 私有调用器升级已合并；Plugins #628 的中央安全、Linux、Windows 检查通过。 | Delta Suite #107 和 App Source #248 的私有 CI 作业受 GitHub 账单/额度阻止启动；Plugins #628 自动合并缺少默认分支 `merge_group` 工作流。PR #629 已被中央策略拒绝并关闭；现有 `dev→main` 转移不支持安全地只晋升该工作流文件。 |
| P5 清理与稳定性验收 | 未开始完整验收 | 当前合并只覆盖所列治理变更。 | 废弃实现清理、隐私/安全全量回归、故障复现恢复、正式及 Beta 发布验证、性能与免费额度对比均未完成。 |

## 已确认的架构冲突

以下是当前代码中的待重构项，不表示已修复：

- `policies/repository-access.json` 仍保留迁移回退与 onboarding 写入器所需的权限映射；PR #2362 已加入环境策略漂移拒绝。四个只读消费者改用统一策略入口；迁移回退和 onboarding 写入器仍保留，未绑定更多作业到 `admin-ops`。
- `policies/rulesets.json` 仍维护开发分支禁用仓库名单和 Plugins 合并队列试点名单。
- 任务密钥、部署密钥及 Beta 发布/部署目标策略仍有任务、产品或仓库级映射。
- `docs/ARCHITECTURE_GOVERNANCE.md` 已要求名单与能力不进入中央源码，但当前策略尚未完全符合该边界。

重构须将**动态发现与明确授权分离**，从可信仓库能力声明、平台权限及最小作用域凭据解析任务；未经授权不得因自动发现而取得写入、发布或部署权限。迁移过程中不能删除尚未被替代和验证的旧授权路径。

## 外部阻塞与权限边界

- Delta Suite #107 与 App Source #248 的私有 Actions 作业返回“近期付款失败或需要增加支出限额”提示，因此作业未启动。保持 GitHub Free 约束，不提高支出上限；额度或付款状态恢复后再重跑。
- Plugins #628 的公共开发队列需要默认分支工作流响应 `merge_group`。PR #629 因普通 PR 不得以 `main` 为目标而被中央门禁拒绝并关闭。现有受管 `dev→main` 转移锁定整个分支快照，不能只传该工作流文件；需先有符合中央政策且严格限定内容的受保护路径。没有直接写入 `main` 或扩大现有作业授权。
- 当前 GitHub 连接器不提供组织 Variables/Secrets、密钥名称、Environment 设置或 Actions 用量的管理读取权限；也不能读取需要 Admin 权限的规则集端点。
- GitHub Free 下私有仓库原生保护能力有限。已观察到的中央软件门禁、审计与写入控制属于补偿措施，不等于合并前平台强制保护。
- Plugins Windows CI 失败后的详细私有测试日志被中央执行器隐藏；目前只有失败结论，未将原因推断为产品缺陷或环境故障。

## 尚未达成的量化目标

工作流减少比例、无效 CI 降幅、CI 耗时下降、免费 Actions 额度、参数重复率、常规自动化率、治理可用性和故障复发率都**尚未建立可比较的完整前后数据**。不得宣称 0% 硬编码、100% 一致性、99% 自动化、99.99% 可用性或任何性能改善，直到统计口径、基线和真实证据齐备。

## 下一步顺序

1. 保持免费账户约束，待 Actions 额度或付款状态恢复后重跑 Delta Suite #107 与 App Source #248；不提升支出限额。
2. 为 Plugins 的 `merge_group` 引导依赖建立符合中央政策、严格限定变更范围的受保护路径；只有在完整 `dev→main` 差异都可被接受时才使用现有转移，再重跑 #628；不绕过 main/dev 规则。
3. 继续完成只读组织设置基线，核对 Variables/Secrets 名称与作用域、Environments、原生保护及 Actions 用量；`admin-ops` 的策略变量和受信任主分支 canary 已通过，保持密钥值不可读、不可记录。
4. 依据现有执行清单与 GitHub App 安装授权，设计并测试能力发现/授权合同；在迁移验证前保留当前回退路径，再逐步替换剩余固定仓库名单和能力映射。
5. 按信任域审计并收敛重复工作流、轮询、工具链安装及 CI 派发；每批变更用中央和目标仓库真实门禁验收。
6. 完成发布/部署、私有任务恢复、故障重试与回滚的安全演练后，清理已验证退役的旧实现，并更新本台账中的实测数据。

