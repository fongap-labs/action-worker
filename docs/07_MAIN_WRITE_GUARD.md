# 主分支写入审计

本文件定义受管仓库 `main` 分支写入来源的边界。

**语言规则**：工程产出（PR 标题、代码注释、工作流、日志、错误信息、测试描述、配置键）必须使用英文；CHANGELOG 条目使用中文。详见 `01_SHARED_GOVERNANCE.md` §2。

---

## 1. 目标

每个受管仓库，无论公开还是私有，都遵循：

```
只有通过确定性门禁的 PR，
才能产生可信的 main SHA。
```

长期目标不是“检测直接 push”，而是确保一个无法证明来自合法 PR 合并的 `main` SHA，永远不能进入任何正式的执行链。

---

## 2. 两道门禁

```
进入 main 之前
  validate-merge
  = 合并资格

main 更新之后
  Main Write Guard
  = main 来源证明
```

`validate-merge` 决定 PR 能否合并。对于受管业务仓库，它是 Action Worker 直接发布的中央提交状态，不依赖业务仓库的 GitHub Actions。Action Worker 自身的 self-CI 可以在本仓库中继续使用同名检查。

`Main Write Guard` 验证 `main` 的当前 SHA 确实由一个通过了治理并合并进 `main` 的 PR 产生。

这两项职责不能合并，也不能互相替代。

---

## 3. 合法的 主分支 写入

Main Write Guard 只依据 GitHub 上的当前事实重新验证；它从不信任 commit message、调用方参数或本地状态。

长期的最低条件：

```
仓库受管
head SHA 不可变
head SHA 关联到一个已合并的 PR
PR 的 base 是 main
PR 的合并结果与 main 的更新一致
该 PR/head 已通过所需的确定性门禁
```

实现要适配仓库当前允许的合并方式。对于 Fongap Labs 目前普遍使用的 squash 合并，必须验证 GitHub 返回的已合并 PR 与目标 `main` SHA 之间的真实关系。

以下任何一项都不能单独证明合法性：
- commit message
- actor 名称
- 分支名称
- 工作流输入
- 自报的 PR 编号
- 自报的 `validate-merge` 结果

### 3.1 状态签名升级与历史证据迁移

新提交状态必须使用 `AW_STATUS_KEYRING` 中的独立签名密钥签名。GitHub API 凭据与 HMAC 签名验证完全分离；`AW_STATUS_TOKEN` 只在初始化时用于保留旧 aw1 验证材料，不用于 API 访问。2026 年 11 月 3 日启用签名前已经成功完成的治理记录，不会因为重跑旧工作流自动获得签名；旧运行仍使用当时的代码，已合并 PR 也不再进入当前的开放 PR 治理流程。

`policies/status-migration.json` 最初保存本次迁移逐条核实的 21 个历史状态摘要，目前保留 15 个。Delta 旧 PR head 已无法通过 GitHub 提交接口读取；原 `dsh-plugin` 主体已退出受管仓库策略，签名主体不得跨仓库名复用。这两组共六个摘要已退出在线校验，原始证据仍保留在历史迁移记录及 Git 历史中。其余可访问历史来源保留原有精确验证条件。核实时检查中央工作流与发布作业均成功，并从作业日志确认目标仓库、PR head SHA 和实际发布的成功结果。每个 SHA-256 摘要绑定仓库、提交、上下文、结果、描述、运行链接、GitHub 状态 ID 与创建时间；复制链接、重新创建同名状态或改动任意字段都不能复用该记录。截止时间只限定迁移记录的年代，不会自动接受截止时间前的其他无签名状态。

迁移记录仍须通过原有的工作流路径、默认分支、运行成功结论、写入时间窗口与 PR 合并来源检查。新状态继续要求签名。该文件是封闭的历史证明，不是按仓库配置的放行策略；新增记录必须通过治理 PR，并提供相同的独立核实证据。

开发写入恢复只可使用恢复策略中固定到状态 ID、仓库、提交、上下文、结果、描述、运行链接和创建时间的历史凭据。每条凭据仍须匹配原始 CI 或治理运行、已合并 PR 及维护者事故审批；它们不改变日常验签和通用迁移规则。

Plugins 更名前的单次签名主体兼容及对应三条历史写入复核已经完成，见 [事故 #526](https://github.com/fongap-labs/plugins/issues/526) 与[成功审计 #45143728535](https://github.com/fongap-labs/action-worker/actions/runs/45143728535)。原始批准、签名状态和[固定策略历史](https://github.com/fongap-labs/action-worker/blob/2fc62d83b63df624d4b927a0346ceef0e3e85f33/policies/status-migration.json)保留供只读复核；在线验签不再接受旧仓库名作为新仓库名的签名主体，已结案的三条复核不再参与日常审计。

签名升级误报产生的事故 Issue，须在核实对应历史证据后由维护者显式解除；迁移代码不会自动关闭任何事故。

Delta [事故 #87](https://github.com/fongap-labs/delta/issues/87) 已结案；三个历史 SHA 的主分支来源证明均由[审计 #45148929073](https://github.com/fongap-labs/action-worker/actions/runs/45148929073)重新签署，真实中央 CI [#45151170836](https://github.com/fongap-labs/action-worker/actions/runs/45151170836)、[#45151182855](https://github.com/fongap-labs/action-worker/actions/runs/45151182855)、[#45151185108](https://github.com/fongap-labs/action-worker/actions/runs/45151185108)均已成功补验。退出该事故专用的取消运行复核和历史 CI 派发例外；[原批准策略](https://github.com/fongap-labs/action-worker/blob/669e0ce2396698cdd46557eeeb4b701618478de5/policies/historical-main-reviews.json)与既有状态均保留供只读复核。普通历史事故审查继续遵循既有门禁，主分支 CI 拒绝过期 SHA。

Plugins [#414](https://github.com/fongap-labs/plugins/issues/414)、[#417](https://github.com/fongap-labs/plugins/issues/417)、[#423](https://github.com/fongap-labs/plugins/issues/423)、[#473](https://github.com/fongap-labs/plugins/issues/473) 均已结案，九条历史复核与一条仅用于展示的合并后补验状态已分别由中央审计 [#44437477632](https://github.com/fongap-labs/action-worker/actions/runs/44437477632)、[#44442222326](https://github.com/fongap-labs/action-worker/actions/runs/44442222326)、[#44686399551](https://github.com/fongap-labs/action-worker/actions/runs/44686399551)、[#44689121207](https://github.com/fongap-labs/action-worker/actions/runs/44689121207) 签发。退出全部已结案记录及仅用于展示的补验签发路径；[原策略](https://github.com/fongap-labs/action-worker/blob/a65994093eec4edc509b0be873e59fbbd9971053/policies/historical-main-reviews.json)和原始状态历史不改写。旧 `Post-merge CI remediation` 状态仍不得用于源码信任、正式发布或部署；普通经维护者批准的历史复核机制保留，当前无待复核条目。

---

## 4. 不合法的 主分支 写入

如果 Main Write Guard 无法证明当前 `main` SHA 来自合法的 PR 合并，该 SHA 被标记为不可信。

```
直接 push / 未知写入
        ↓
Main Write Guard = failure
        ↓
main SHA = untrusted（不可信）
        ↓
拒绝 Release
拒绝 Deploy
拒绝 Publication
拒绝特权任务
```

在 GitHub 平台无法提前阻止直接 push 的仓库中，工作流仍然失败即关闭：未经证明的 SHA 永远不能获得任何正式输出的能力。

是否自动回滚不合法的写入，属于执行策略，不能替代这一信任判定。即使自动回滚失败，不可信的 SHA 也不能被发布或部署。

---

## 4.1 主写入事件生命周期

当 Main Write Audit 发现不可信的 `main` SHA 时，会在该仓库创建一个标题为 `Main write incident: <sha-short>` 的 Issue。该 Issue 持续阻断发布与可信主分支证明，直到维护者核实并显式解除：

- **不得自动过期**：未解决的主分支事件不会因时间流逝或后续成功合并自动解除。
- **显式解除**：可信修复 PR 验收通过后，维护者须记录审查决定，再在 Issue 下评论 `/resolve`（需维护者身份：OWNER/MEMBER/COLLABORATOR）。
- **重复事件去重**：同一分支、同一 SHA 的多次审计失败只创建一个 Issue，已关闭记录仍参与去重。普通 CI 失败、暂时限流、重复巡检及修复进度不得自动建单；优先修复现有 PR 或在已有记录报告阻塞。
- **结案清理**：现有 main/dev 审计仅在读取到可信维护者 `/resolve` 后使用专用 Issue 写令牌标记 Completed；未明确解除、读取失败或未经授权的事件保持原有阻断。关闭写入失败只记录警告，不伪造关闭结果，也不创建补偿 Issue。

> **注意**：较新的合法合并**不会**自动清除历史事件。事件必须经过维护者审查并显式解除；不得以重新运行 CI 或等待时间替代历史审计。

### 4.2 未结事件禁止旁路

未解决的 Main Write Incident 不能通过手动发布、部署或工作流输入绕过。Release、Deploy 和 Publication 均须保留 Main Write Guard 的确定性校验。

发现事件后应核对原始 PR、签名状态和中央 CI 运行证据，提交可信修复并通过真实门禁，由维护者记录历史事件的处置决定后显式评论 `/resolve`。未达到上述条件时禁止发布或部署。

---

## 5. 公开仓库与私有仓库

### 平台强制可用

当 GitHub rulesets / 保护分支可用时：

```
要求 pull request
+ 要求中央 validate-merge 状态
+ 无绕过主体
+ 限制直接更新 main
```

GitHub 会在写入之前拒绝不合法的路径，而 Main Write Guard 仍是第二道来源证明。

### 平台强制不可用

当当前 GitHub 套餐无法为私有仓库提供等效的强制保护时：

```
直接写入 main 可能实际发生
→ Main Write Guard 必须失败
→ 结果 SHA 被隔离
→ 每个特权的下游路径都必须拒绝它
```

平台功能的差异不得产生第二套治理模型。

---

## 6. 工作流边界

Main Write Guard 的安全性不得取决于业务仓库的 Actions 是否能运行。

权威基线是公开的 `action-worker` 中的中央 Main Write Audit（`scripts/audit-main-writes.ts`），由 Intake 的 `Main write audit` 作业、Central CI 的 follow-up 作业，以及 Release / Deploy / Task 入口在校验前运行。未指定目标时，它重新读取所有受管仓库的当前 `main` 并独立验证来源；单仓库入口可传入明确目标，但目标必须具备受管 `pr` 能力。定时 Intake 和无载荷 push 桥接继续执行全量巡检。即使业务仓库没有 Actions 分钟数、桥接已被删除，或直接 push 同时修改了它的工作流，不合法的 SHA 也不能获得信任。

业务仓库的桥接 `notify-action-worker.yml` 在 `main` 有 push 时只发送不带任何字段的 `run-intake` 事件，作为实时加速手段；它不是安全前提，且绝不能单独产生可信结论。

已合并的 Pull Request 不取消其 PR Governance 运行。Main Write Guard 依据合并 head 上的 PR Governance 状态证明 main 来源；若在合并时取消该运行，状态永远不会发布，该仓库的 `main` 将持续处于不可信状态，后续每次 Intake 都会报告来源无法证明。只有被放弃的 Pull Request 才取消其治理工作。

`main-write-guard.yml` 只证明 Action Worker 自身 `main` 的每次 push，使用工作流原生令牌读取本仓库事实并核验本地 `validate-merge` 检查；签名状态仍由专用 App 令牌发布。

中央调度的 PR、Main CI、main/dev 写入审计复用相同的本仓库只读路由。仅在明确识别原生令牌主额度耗尽时改用已有的专用 App 读取凭据；权限错误、次级限流不切换，跨仓库读取、状态写入及调度权限不变。

调用方不得提交：
- “这是合法合并”的布尔结论
- PR 门禁结果
- 发布或部署授权
- 密钥
- 任何绕过标记

Action Worker 重新查询 GitHub 事实，并自行形成 `Main Write Guard` 的结论。

中央 Main Write Audit 从 `AW_REPOSITORY_POLICY` 中的受管仓库列表动态发现仓库；项目名称不得硬编码在工作流或脚本中。审计必须对每一个当前的 main SHA 重新证明来源，不得仅因为已存在同名的成功状态就跳过验证。

---

## 7. 下游要求

以下操作要求目标源 SHA 具有精确绑定的 `Main Write Guard = success`：

- Release
- Deploy
- Publication
- 生产 / 特权执行
- 任何可能把源码传播到正式运行环境或正式分发环境的任务

“分支名为 main”永远不能替代 Main Write Guard。

---

## 8. 人工智能 审查

AI Review 不属于 Main Write Guard，也不能参与其结论。

PR 的顺序为：

```
Security / CI / PR 确定性门禁
        ↓
Action Worker validate-merge / PR Governance 通过
        ├──→ 合并权限
        └──→ AI Review（仅供参考，异步）
```

门禁通过之后，AI Review 可以继续发现问题、提出建议并发表评论，但它：
- 不得改变 `validate-merge`
- 不得改变 `PR Governance`
- 不得改变 `Main Write Guard`
- 不得授予 Release / Deploy 权限
- 不得因失败、超时或模型不可用而延迟或改变确定性门禁

---

## 9. 权限

Main Write Guard 本身只需要读取 GitHub 事实，并发布受控的状态。

AI Review 不得拥有 main 写入、合并、Release 或 Deploy 权限。

每一个能够写入 `main`、发布 Release 或执行 Deploy 的凭据，都由独立的确定性权威控制。

---

## 10. 验收标准

当以下条件全部成立时，治理闭环才算完成：

1. 每个受管仓库都使用同一份 Main Write Guard 合同
2. 在平台允许的范围内，公开仓库同时启用原生的“仅允许 PR”保护
3. 在私有仓库中，即使直接 push 确实发生，不合法的 SHA 也无法进入正式输出链
4. Release / Deploy 会校验 Main Write Guard
5. AI Review 在确定性 PR 门禁之后运行，且从不成为门禁
6. 没有新的 Runner、仓库或产品可以绕过这条链路

---

## 11. 相关引用

- 语言与文档分层：`01_SHARED_GOVERNANCE.md` §2
- 仓库治理与合并权限：`02_REPOSITORY_GOVERNANCE.md` §3
- 业务仓库桥接模板：`05_INTEGRATION_GUIDE.md` §8
- Release/Deploy 下游要求：`06_RELEASE_DEPLOY_GUIDE.md` §3
- 共用治理宪法：`01_SHARED_GOVERNANCE.md` §3

## 12. 单次主分支历史迁移——已完成

2026 年 11 月 22 日，Action Workers 根据 [#1924](https://github.com/fongap-labs/action-worker/issues/1924) 中的授权执行了一次受审计的 Delta Git 历史整理。权威执行记录为 [工作流 #44929104924](https://github.com/fongap-labs/action-worker/actions/runs/44929104924)，全部 5 个作业均成功：历史及签名预检、Windows 便携 ZIP 实机构建、一次性 `main` 切换、独立恢复分支规则、最终签名来源确认。

- 原 Delta `main` 与受保护备份 `legacy/main-pre-harness-migration-2026-11-22-v2` 均为 `4870259d11d8468d6d494f9d609e70c148416cf8`。
- 迁移后的 `main` 为 `8b73554a94a115c3fc8310e882036ef887f0569c`，继承 Harness 固定基线 `2e39e70496aa02986ca6a820c5d497e816b69d7e`，比较结果为 Behind 0 / Ahead 8。
- 两个 `main` 版本的 Git 文件树均为 `37516875b61fd6cf149feb6a4c54a1ebea6d3945`，Delta 产品文件保持完全一致。
- Delta 原受管 PR #10 的签名治理证据和旧 `main` 的 Main Write Guard / CI Evidence 继续保留；迁移后新 `main` 的两项状态均经过中央验证且为 success。
- GitHub 原生主分支规则集 `26704813` 已恢复 active，强制 PR、线性历史、禁止非快进改写及所需状态检查均继续有效。

Delta 后续已重建独立历史，当前主分支不再继承上述迁移提交。一次性在线来源授权、验证器及专属测试退出中央执行链；[固定八组历史快照证明](https://github.com/fongap-labs/action-worker/blob/f2875fcd57b6ffd2e0f3915bfeb0b03a91596f1f/policies/delta-history-migration.json)和[原验证器](https://github.com/fongap-labs/action-worker/blob/f2875fcd57b6ffd2e0f3915bfeb0b03a91596f1f/scripts/delta-history-migration.ts)保留在不可变的 Git 历史中供只读复核。原审批和签名状态不改写；旧迁移提交不再享有在线来源例外。独立的 Delta 初始化来源验证及普通主分支门禁保持不变。

已完成迁移的一次性工作流 `delta-history-cutover.yml`、其管理员执行器与切换测试不再需要，已提交常规中央治理 PR 移除。之后的 Delta 开发和 `main` 写入必须恢复完全正常的 PR + Action Workers 门禁流程；原历史记录不得改写。


---

## 13. 受限合并队列工作流引导

当已批准的通知工作流只在开发分支具备 GitHub merge queue 所需的 `merge_group` 入口时，可通过手动分支授权工作流执行一次受限引导：

- 仅接受仓库中已打开的 `dev → main` 控制 PR，并且只允许选择 `.github/workflows/notify-action-worker.yml`。
- 源文件必须与 Action Worker 当前批准模板完全一致；目标工作流必须没有顶层环境变量、保持空的工作流权限，且现有作业都只能由明确的非 `merge_group` 事件启动。
- 控制器从目标 `main` 内容生成只增加 `merge_group` 触发器和无权限观察作业的文件。授权快照绑定目标、源提交、路径和生成文件摘要；暂存树必须证明其他路径未变。
- 操作仍经过 `admin-ops`、现有签名授权、暂存 PR、中央治理与主分支写入证明。该路径不会把整个 `dev` 快照晋升，也不会直接写入受管分支。
- 继续使用已有 `vars.AW_APP_CLIENT_ID` 和 `secrets.AW_APP_PRIVATE_KEY`；不新增 `admin-ops` 变量、secret 或 Environment 绑定。
