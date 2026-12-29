# README 徽标中央治理

本目录是 fongap-labs 全组织 README 徽标的唯一真源：色板、类别映射、平台词表、样式规范、按分支的仓库注册表、生成器与状态刷新器。下游仓库只保留生成结果，不维护配色配置、生成脚本或状态映射逻辑。

## 分支语言构成

`readme-languages.yml` 仅由 Action Worker 的 intake 调度器在每周日北京时间 04:00（周六 20:00 UTC）定期扫描，并支持在受信任默认分支手动触发（指定仓库，或留空扫描全组织）；它不响应普通代码变更、push、PR 合并、下游中央事件或语言统计 PR 自身合并。组织发现只决定扫描范围；版本化仓库策略仍是唯一 GitHub App 授权来源。仅当统计结果变化时更新 README，无变化不创建分支、提交或 PR；已有同仓库、同目标分支、同目的的 PR 沿用现有机制，不重复创建。动态 CI 徽标仍由 intake 按原事件与每小时兜底刷新，不受此触发收口影响。

`languages.ts` 从每个分支的 Git blob 按字节独立分类，应用 Git 解析的 `.gitattributes` 和 LinguistJS 3.0.5 的 Linguist 元数据。结果采用 `products-v4` 分类规则与统计器版本缓存。单产品仓库保留 GitHub 原生语言条，已有中央生成区在可信完整分类后通过 PR 清理；多产品仓库在各产品分支的 README 末尾通过 `aw-readme/*` PR 更新静态 SVG；生成区无独立章节标题。失败或 UNKNOWN 分类不会清理内容。

分类遵循 `DEFAULT > CI_ONLY > STATE > TASK > ARCHIVED > MIRROR > PRODUCT > UNKNOWN`。中央 [分支策略](../../policies/rulesets.json) 中明确登记的仅验收分支（如 Delta 自研内核）记为 CI_ONLY；其余 `engine/**` 保留只读镜像分类 MIRROR（如 DSH）。两类均不作为通用产品语言构成的写入目标。孤立历史加独立项目清单和源码足以成为 PRODUCT；共享历史线路还要求新增产品清单、发行入口、产品源码及多个已合并的跨线路 PR。每个分支保留分类依据，UNKNOWN 停止可能有破坏性的清理。

统计器使用固定的 LinguistJS Linguist 数据，因此与 GitHub Linguist 的在线滚动规则可能存在版本差异；仓库 `.gitattributes`、生成/文档/第三方规则及二进制过滤单独应用。Other 合并低于 0.1% 的语言；圆环不显示分段标签，中心只显示占比最大的语言及其百分比。

## 唯一合法色板

| 用途 | 唯一色值 |
|---|---|
| 左侧标签背景 | `#15171B` |
| 文字 | `#FFFFFF` |
| CI 成功 | `#16803C` |
| CI 失败 | `#DC2626` |
| CI 等待、运行中 | `#B45309` |
| CI 未知、未运行 | `#64748B` |
| License | `#005A9C` |
| Platform | `#2458CC` |
| Release / Version | `#286F78` |
| Language / Runtime | `#6554C0` |
| 其他静态徽标 | `#3D647F` |

禁止自行调整、扩展或使用 Shields.io 默认配色。全部色值对白字对比度 ≥ 4.5:1（见测试）。统一 `flat-square` 风格，无图标、圆角、渐变、阴影，徽标文字为英文，每个目标分支不超过 3 个徽标。

## 目标模型：仓库 + 长期分支

`registry.json` 按仓库登记一个或多个 `targets`，每个 target 有独立的 `ref`（长期分支）与徽标组合：

- `delta` 登记正式产品主线 `main`（MIT）与自主研发体系 `engine/dah`（Apache 2.0），各自拥有 README 徽标与独立 CI 状态；`engine/dsh` 为上游只读镜像，不登记。
- 其他仓库当前只有 `main`；创建新的受治理长期分支（如 `next`）时，在 `registry.json` 增加一个 target 即可，无需改代码。
- 冻结历史分支（`legacy/**`，由 `frozen_ref_patterns` 声明）不得登记；它们受“Protect Legacy Branches”规则集保护，保留历史快照，不参与同步。

## 动态徽标：稳定 README + 外部状态

README 中的 CI 徽标固定为 Shields.io endpoint：

```
https://img.shields.io/endpoint?url=<aw-state 上的状态 JSON>
```

状态 JSON（由 `refresh-state.mjs` 写入 `fongap-labs/action-worker` 的 `aw-state` 数据分支，路径 `badges/v1/<仓库>/<分支>/<工作流>.json`）形如：

```json
{
  "schemaVersion": 1,
  "label": "CI",
  "message": "passing",
  "color": "16803C",
  "labelColor": "15171B",
  "style": "flat-square"
}
```

生成器读取 GitHub Actions 在该分支上的最新真实运行状态，按 `categories.json` 的 `statusSemantics` 映射后选取**唯一合法**的动态色：

| 真实状态 | 语义 | 色值 |
|---|---|---|
| `completed` + `success` | 成功 | `#16803C` |
| `completed` + 其他结论（failure/timed_out/cancelled 等） | 失败 | `#DC2626` |
| `in_progress` / `queued` / `waiting` / `pending` / `requested` | 等待、运行中 | `#B45309` |
| 无运行记录、未知状态 | 未知、未运行 | `#64748B` |

- 每个 target 只读取自己分支的运行记录，`delta` 的 `main` 与 `engine/dah` 互不污染；分支名中的斜杠按现有生成器规则映射为路径连字符。
- 读取失败先重试；持续失败时保留上一份有效状态；从未有过状态才写 `#64748B`，绝不回退 Shields 默认色。
- README 不因 CI 状态变化而提交，动态颜色完全由状态 JSON 承载；Shields.io 渲染时实时读取该 JSON。
- 私有仓库的 workflow 状态 Shields.io 无法读取，因此 CI 徽标只允许公开仓库；私有仓库不登记动态徽标。

## 静态徽标

- **Platform**：只允许 `Windows`、`macOS`、`Linux`、`Android`、`iOS`（`categories.platform.values`）。多平台合并为一枚徽标，按固定顺序以 ` | ` 连接，例如 `Windows | macOS | Linux`；不拆分多枚。没有平台发行物或平台支持范围的仓库不显示 Platform。
- **Release / Version**：仅在有真实 Release/tag 时显示真实版本；没有则省略，不写 `No release` / `N/A`。
- **License**：使用仓库实际许可证，链接到许可证或声明文件。
- 相邻静态徽标的右侧背景色必须不同；同类徽标跨仓库配色必须一致。需要调整时改 `registry.json` 的排列或组合，不得在下游仓库改色。

## 文件

| 文件 | 作用 |
|---|---|
| `palette.json` | 唯一色板与样式令牌 |
| `categories.json` | 类别映射、顺序、上限、平台词表、状态语义与消息 |
| `registry.json` | 状态数据位置、冻结分支模式、按仓库/分支的徽标数据 |
| `generate.mjs` | 零依赖生成器：按配置输出 README 徽标行、状态文档与仓库范围 |
| `refresh-state.mjs` | 零依赖状态刷新器：读取真实 CI 状态，只把变化的 JSON 提交到 `aw-state` |
| [README 编写规范与四类模板](../readme/README.md) | README 正文结构和模板的唯一权威；徽标行只允许本目录生成结果 |
| `../../tests/kit/readme-badges.test.mjs` | 一致性测试（色板、跨仓同色、相邻异色、平台词表、状态映射、路径唯一、对比度） |
| `../../tests/kit/readme-badges-state.test.mjs` | 状态刷新测试（语义映射、保留上一有效状态、增量提交计划） |

## 操作

1. 新增仓库或长期分支：在 `registry.json` 增加 target（`ref` + 徽标组合），通过英文标题 PR 合入。
2. 生成 README 徽标行：`node governance/readme-badges/generate.mjs --repo <name> --ref <branch>`，在下游 README 中原样替换徽标行与来源注释，保留其他内容。
3. 刷新动态状态：现有 `intake` 调度中的徽标任务按事件与每小时兜底运行 `refresh-state.mjs`；无需手工触发，也不需要新工作流。
4. 校验：`npm test` 检查色板、平台词表、跨仓一致性与状态映射；验收以实际渲染的 SVG 颜色为准。

## 成本与边界

复用 Shields.io 成熟服务与现有 Action Worker 调度；生成器与刷新器均为零依赖 Node 脚本，状态仅存于 `aw-state` 数据分支。没有新增常驻服务、工作流、重型依赖或阻断性门禁。本次仅修订徽标视觉规范及相关实现，不改变其他治理规则。

### Delta 双内核状态（集中于 main）

Delta 的 `engine/dsh`、`engine/dah` 只用于只读采集，均不作为语言对账写入目标。首次迁移以审核后的 PR 建立 `DELTA_ENGINE_STATUS_START/END` 唯一区域与 `docs/assets/engine-status.svg`；后续复用 `reconcile.ts` 的唯一发布入口。区域内保留版本化采集数据供连续更新比较，区域外不重新格式化。DSH 镜像提交的 Snapshot-Format、上游 tag、commit、tree 必须与官方对象相符；产品锁定值单独读取 `engine/lock.json`。DAH 首次以真实分支 HEAD 固定研发基线，显示未发布；此后不因普通开发提交或周扫更新。仅中央发布策略已登记的 DAH 路线，其已发布 Stable Release、独立 tag、来源证据、分支祖先关系全部一致时推进版本。当前中央已将 `engine/dah` 登记为仅验收（`ci_only`），没有发布标识及发布渠道，因此保持未发布基线，不新增发布权限或发布流程。首次没有上次 DSH 展示基线时变更显示暂无数据。

每周及手动对账扫描两分支；既有 intake 的 DSH state-recovery 步骤复用已有令牌，仅在镜像 SHA、产品锁或经过验证的 DAH 正式发布变化后更新，不新增 cron、工作流或 DAH 周期。未发现变化不获取源码、不提交。同步成功后下一轮现有调度观察已验证的镜像树，不依赖修改镜像源码或添加推送事件。采集异常、标记异常或镜像不一致时停止本次更新、保留上一完整有效区域；扫描器升级等待完整扫描。生成图复用中央语言分组、色彩和字节统计，品牌色仅用于内核标题及标识。自动更新只通过普通文档 PR，不触发产品发布。
