# README 徽标中央治理

本目录是 fongap-labs 全组织 README 徽标的唯一真源：色板、类别映射、样式规范、仓库注册表与可复用生成机制。下游仓库只保留生成结果，不维护配色配置、生成脚本或状态映射逻辑。

## 唯一合法色板

| 用途 | 唯一色值 |
|---|---|
| 左侧标签背景 | `#19283E` |
| 文字 | `#FFFFFF` |
| CI 成功 | `#367A48` |
| CI 失败 | `#B84242` |
| CI 等待、运行中 | `#8C682B` |
| CI 未知、未运行 | `#64748B` |
| License | `#376D9C` |
| Platform | `#286F78` |
| Release / Version | `#70608F` |
| Language / Runtime | `#89684D` |
| 其他静态徽标 | `#54677D` |

禁止自行调整、扩展或使用 Shields.io 默认配色。全部色值对白字对比度 ≥ 4.5:1（见测试）。统一 `flat-square` 风格，无图标、圆角、渐变、阴影，徽标文字为英文，每仓库不超过 3 个徽标。

## 文件

| 文件 | 作用 |
|---|---|
| `palette.json` | 唯一色板与样式令牌 |
| `categories.json` | 类别映射、排序、上限、状态语义与规则 |
| `registry.json` | 仓库徽标数据（类型、取值、链接、可见性） |
| `generate.mjs` | 零依赖生成器：读取真实 workflow 状态、按色板输出规范徽标行 |
| `templates/readme/README.template.md` | 仓库 README 模板，徽标行须使用中央生成结果 |
| `tests/kit/readme-badges.test.mjs` | 一致性测试（色板、跨仓同色、相邻异色、状态映射、对比度） |

## 状态与颜色

生成器读取 GitHub Actions workflow 的最新真实运行状态，按下表选取**唯一合法**的动态色写入 Shields.io URL 的 `color=` 参数：

| 真实状态 | 语义 | 色值 |
|---|---|---|
| `completed` + `success` | 成功 | `#367A48` |
| `completed` + 其他结论（failure/timed_out/cancelled 等） | 失败 | `#B84242` |
| `in_progress` / `queued` / `waiting` / `pending` / `requested` | 等待、运行中 | `#8C682B` |
| 无运行记录、读取失败、未知状态 | 未知、未运行 | `#64748B` |

Shields.io 不支持按状态自定义颜色（其 workflow status 徽标成功色为默认的 `#4b0`，不在合法色板内），因此颜色由中央生成器依据真实状态解析后固定到 URL；徽标文字仍由 Shields.io 实时读取真实状态。状态变化后需重新运行生成器并同步 README；在禁止新增独立服务、工作流和门禁的约束下，这是满足“实际渲染 SVG 必须为指定色值”的最低维护成本方案。读取失败时回退为 `#64748B`，绝不回退到 Shields 默认色。

私有仓库的 workflow 状态 Shields.io 无法读取，CI 徽标会显示 `repo or workflow not found`，属失效徽标；本轮注册表仅含公开仓库，生成器对私有仓库的 CI 徽标直接报错拦截。

## 生成与落库

1. 修改本目录配置（新增仓库、调整类别或链接）；新增类别优先复用现有色板。
2. 执行 `node governance/readme-badges/generate.mjs --repo <name>` 取得该仓库规范徽标行；也可用 `--status-json <file>` 离线指定状态做确定性生成。
3. 在下游 README 中原样替换徽标行与来源注释，保留其他内容，通过英文标题 PR 合入。
4. 执行 `npm test` 校验色板一致性与对比度。

若相邻静态徽标颜色重复，先调整 `registry.json` 排列顺序，不得在下游仓库改色。

## 成本与边界

复用 Shields.io 成熟服务；生成器为零依赖 Node 脚本，无新增常驻服务、定时工作流、重型依赖或阻断性门禁。本次仅修订徽标视觉规范及相关实现，不改变其他治理规则。
