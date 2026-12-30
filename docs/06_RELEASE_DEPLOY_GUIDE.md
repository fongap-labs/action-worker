# 发布 / 部署运维手册

### 第一次操作

1. 在 Action Worker 的 **Actions** 里打开 [发布应用](https://github.com/fongap-labs/action-worker/actions/workflows/release-app.yml) 或 [部署服务](https://github.com/fongap-labs/action-worker/actions/workflows/deploy-source-script.yml)，点 **Run workflow**，保留工作流分支 `main`。
2. 填组织内仓库名。发布应用还要填已确认的版本号，例如 `v1.2.3`。只有多个产品或环境时才需要额外指定目标。留空的源分支使用仓库默认分支，提交编号默认使用该分支最新提交。
3. 首次操作建议勾选 **只检查**。预检只读取已有证明，不构建、不发布、不部署。打开本次运行的 **Summary** 查看结果。缺少证明时先查看源仓库 CI，预检不会代替正式操作。
4. 确认目标后再次点 **Run workflow**，取消勾选 **只检查**。系统会重新解析最新提交并执行完整门禁。若要锁定部署版本，可填写刚核对过的完整提交编号，分支前进后会拒绝过期提交。
5. 发布应用还要查看[发布分发](https://github.com/fongap-labs/action-worker/actions/workflows/handle-release-dispatch.yml)和目标仓库的 Release。部署失败时先核对线上版本和回滚记录。脚本可能已经修改了服务，代码回滚也不代表数据库已回滚。

---

## 1. 发布 / 部署工作流速查

| 目的 | 工作流 | 手动输入 | 自动触发 |
|------|--------|----------|----------|
| 发布由源仓库构建的应用 | `手动 · 应用发布` (`release-app.yml`) | `source_repository`（仓库名）、`requested_version`（人工填写完整版本）、`product`（多产品时必填） | 无 |
| 补发已发布 Release 中的 npm 包 | `手动 · 补发 npm 包` (`release-npm.yml`) | `repository` (owner/name)、`tag` | `run-npm-republish` 分发事件 |
| 发布上游镜像的第三方工具 | `手动 · 工具发布` (`release-tool.yml`) | 工具标识、完整稳定版本 | 无 |
| 部署某个源提交 | `手动 · 源码部署` (`deploy-source-script.yml`) | `source_repository`（仓库名）、`source_sha` (可选，留空=当前 HEAD) | 中央 CI 通过且部署清单声明 push 触发 |

> `手动 · 应用发布`、`手动 · 补发 npm 包`、`手动 · 源码部署`、`手动 · 派发任务` 有 Run workflow 按钮；其余工作流自动运行。

---

## 2. 启动前检查清单

正式执行稳定版发布或生产部署时，**无需**手动准备 CI/main-write 证明——工作流会自动申请并等待最多 20 分钟。补发 npm 时只选择 Action Worker 已正式发布的 Release。仅需确认：

1. 目标改动已通过 PR 合并进 `main`
2. `source_repository` 填组织内仓库名或 `owner/name`，且该仓库在 `AW_REPOSITORY_POLICY` 中具备对应能力（`release-source` / `deploy`）
3. 发布时必须手动填写完整版本号，例如 `v1.2.3` 或 `v1.2.3-beta.1`。当前分支与发布类型限制仍由中央策略校验。

---

## 3. 常见失败与对策

| 日志报错 | 原因 | 处理 |
|----------|------|------|
| `Invalid repository: x. Enter it as owner/name` | 仓库标识无效 | 填写本组织的仓库名，不要粘贴网址 |
| `Repository is not allowed for <能力>` | 仓库缺少能力 | 报错末尾列出具备该能力的仓库；需新增时修改 `AW_REPOSITORY_POLICY` |
| `Requested release version must be X.Y.Z (formal) or X.Y.Z-beta.N` | 版本不是三段数字，或预发布后缀不是 `-beta.N`（N ≥ 1） | 改成 `v1.2.3` 或 `v1.2.3-beta.1` |
| `source_sha must be a full 40-character lowercase commit SHA` | SHA 格式错误 | 填完整 SHA，或留空部署当前 HEAD |
| `default HEAD moved` / `must be the current default-branch HEAD` | 启动后默认分支有新提交 | 重新启动工作流 |
| `Source SHA failed CI Evidence: central CI failed for ...` | 中央 CI 失败 | 打开报错链接查看失败 job，通过 PR 修复合并，等 CI 通过后重启 |
| `Source SHA has no successful Action Worker CI Evidence` | 等待 20 分钟 CI 仍无结果 | 在 Actions → `自动 · 中央 CI 分发` 找到运行，等通过后重启 |
| `was not produced by a successful Action Worker CI run` | 状态存在但写入 CI 运行未成功 | 打开报错运行查看原因；必要时合并新提交触发 CI 重跑 |
| `Product is required because the source repository has several products.` | 多产品仓库未填 `product` | 填报错列出的产品目录名 |
| `Unknown product: <名称>.` | `product` 非 `projects/` 下目录 | 从报错列表中选择 |
| `Repository has root manifests in .github/ and products under projects/.` | 根清单与 projects 共存 | 只保留一种布局（见 §5） |
| `Release key is declared by more than one product` | 两产品 `release_key` 相同 | 给其中一个改用不同 `release_key` |
| `Product release manifest must declare root` | 缺少 `root` 或 `root` 非法 | 填相对仓库根目录的路径，不以 `/` 开头、不含 `..` |
| `Source SHA has no successful Main Write Guard status` | 默认分支 SHA 未证明来自合法 PR 合并 | 几分钟后重启；仍出现则查看最新 `自动 · 总控调度` → `Main write audit` 作业 |
| `Source SHA failed Main Write Guard` / `not uniquely attributable to a merged pull request` | 默认分支有直接 push 等非法提交 | 通过新 PR 合并提交（需通过该分支的合并门禁），让默认分支 HEAD 回到合法合并 |

**PR 治理常见失败**：

| 日志报错 | 处理 |
|----------|------|
| `PR title must include a supported change type and summary` | 检查标题是否包含受支持的变更类型和非空摘要 |
| `Invalid CHANGELOG entry` / `CHANGELOG uses unsupported category` | 检查条目类别及发布工具要求的结构（见 `04_CHANGELOG_CONVENTIONS.md`） |
| `Attribution check failed` | 作者/提交者/trailer/署名行出现 AI 名称。改成自己的 GitHub 账号，重写提交，强制推送 |

---

## 4. 发布流程详解

### 当前生产默认：只读变更日志发布

```text
不可变源码 → 中央构建/打包 → release-manifest + provenance
→ Release Governance、来源提交和中央 CI/Main Write Guard 校验
→ 只读目标仓库 CHANGELOG.md，生成版本说明（不创建或合并变更日志 PR）
→ 草稿 Release（未创建正式 tag）→ 上传资产 → SHA256/checksum 校验
→ 发布草稿为正式 Release；此时 tag 指向已验证的目标提交
```

Manifest 的非空 `release_notes` 可以作为发布说明；否则从目标仓库的只读 CHANGELOG 生成。提交跨度列表不作为发布说明的后备来源。

发布的最后一步是 GitHub `PATCH draft=false`：调用**发出之前**发生失败时，才可对确认为本次新建、尚未发布的草稿进行最佳努力清理；如果正式发布请求已发出但响应丢失、超时或失败，**不得自动删除可能已发布的 Release 或 tag**，应由授权维护者核对 Release 状态、tag SHA 与受管目标提交后决定恢复。成功完成资产校验不等于已发布成功。

- 业务仓库保留构建/打包脚本，在 `.github/release.manifest.json`（单产品）或 `projects/<产品>/release.manifest.json`（多产品）声明构建目标、产物、`runner_profile`。
- Manifest **不含版本**；版本由发布请求明确输入。缺少版本时不启动发布。
- 项目构建脚本必填 `-Version` 参数，将版本写入构建产物并校验。

### 4.1 多产品发布

一个仓库含多个软件时，每个软件各自声明发布清单：

```
仓库根目录
├── .github/
│   ├── release.manifest.json      # 单产品用；多产品**不放**此文件
│   └── scripts/release-build.ps1  # 可共用
└── projects/
    ├── web/
    │   └── release.manifest.json  # 产品 web 的发布清单
    └── api/
        └── release.manifest.json  # 产品 api 的发布清单
```

规则：
- 目录名 = 产品名（字母数字 `._-`，1-64 字符，字母数字开头）
- 含 `release.manifest.json`/`deploy.json`/`follows.json` 之一即为产品
- 根清单与 `projects/` 产品**不能同时存在**
- 同一仓库内每个产品 `release_key` 必须不同
- `root`：构建目录相对仓库根（如 `projects/web`），不以 `/` 开头、不含 `..`、非空

启动：`手动 · 应用发布` 的 `product` 输入填产品目录名（如 `web`）；漏填报错列出可选项。不同产品并发组不同，互不排队。

构建脚本读取 `RELEASE_PRODUCT_ROOT`（产品根目录绝对路径）。

---

### 4.2 补发已有版本到包管理仓库

新发布由人工输入完整的 `vMAJOR.MINOR.PATCH` 或
`vMAJOR.MINOR.PATCH-beta.N`，并显式指定来源分支。Git 标签由该分支记录的
`release_id` 决定：默认分支为 `<release_id>-v<版本>`（`release_id` 为空时为
`v<版本>`），非默认分支使用冻结的 `line_id` 组成独立前缀；产品版本去掉开头的
`v`。同一发布线内已占用的版本不能再次使用。历史带产品前缀的标签和 Release
保持不变，补发仍可读取历史标签，但新发布只使用新格式。

Delta 的 `main` 与 `custom` 两条发布线都可发布 Stable 和 Beta。在
`policies/rulesets.json` 的 `release_routes` 中按仓库、`line_id` 和渠道
（`stable`、`beta`）由维护者填写 `min_inclusive` 和 `max_exclusive`，均为不带
`v` 的稳定版本；`null` 或省略表示该渠道不设区间上限。同一发布线内各渠道区间
不得重叠。分支名称本身不进入发布路由；未声明的行或渠道键会被拒绝。

如果 Release Governance 已成功创建 GitHub Release，但 npm 发布因认证配置失败，可从 Actions → `手动 · 补发 npm 包` 重新发布既有产物。输入目标仓库与 Release 标签，例如：

```text
repository: fongap-labs/plugins
tag: dsh-ui-delta-v0.1.0-beta.2
```

工作流只接受受管策略允许的目标仓库，并校验 Release 的来源、中央 CI、Main Write Guard、tarball SHA256、包名和版本。它会先核对 npm 上的版本完整性；相同内容视为已发布并确保 `beta` / `latest` dist-tag 正确，不同内容则停止，避免覆盖不可变版本。Beta 版本使用 `beta` dist-tag。

### 4.3 业务仓库声明发布矩阵（既有合同）

发布平台、构建脚本和产物由**业务仓库**的 `.github/release.manifest.json`（单产品）或 `projects/<产品>/release.manifest.json`（多产品）声明。Action Worker 只解析 `schema_version: 1` 合同，并将 `builds` 转成中央构建 Matrix；任何项目都不应自行复制中央发布 Workflow。

例如，某个桌面产品按实际需要声明 Windows、Linux 与 macOS 三种构建（示例省略清单的其他必填字段）：

```json
{
  "builds": [
    {"id":"windows-x64","runner_profile":"windows-build","target":"x86_64-pc-windows-msvc","script":"scripts/build.ps1","assets":["app-windows.zip"],"attest_asset":"app-windows.zip"},
    {"id":"linux-x64","runner_profile":"linux-standard","target":"x86_64-unknown-linux-gnu","script":"scripts/build.mjs","assets":["app-linux.tar.gz"],"attest_asset":"app-linux.tar.gz"},
    {"id":"macos-universal","runner_profile":"macos-build","target":"universal-apple-darwin","script":"scripts/build.mjs","assets":["app-macos.dmg"],"attest_asset":"app-macos.dmg"}
  ]
}
```

- `runner_profile` 必须引用中央 `policies/runner.json` 中已启用的 **sandbox** 类型；业务仓库不得直接指定 Runner 标签、凭据或管理权限。
- 每项 `assets` 是完整的预期文件清单，中央打包阶段拒绝缺失、重复和额外文件；并非声明某平台就保证该平台能够成功构建。
- 应用发布版本只由维护者在 Action Worker 中填写 `requested_version`。业务源码及发布清单不得声明应用发布版本。构建、验收和生成产物使用中央传入的规范化版本。便携构建可设置 `packaging.versioned_archive: true`，由中央生成附件名（如 `Delta-desktop-0.1.0-beta.1-win64.zip`），并通过 `AW_PACKAGE_ARCHIVE` 提供该名称。清单的 `assets` 和 `attest_asset` 使用原有打包名称声明对应资产。
- 当 `attest_asset` 非空时，独立可信 Job 对此构建产生的**全部上传文件**生成来源证明；打包阶段逐一执行 `gh attestation verify`，验证主体文件摘要、中央 Workflow 身份和控制仓库源提交 SHA。正式版要求每个构建声明证明对象；旧 beta 继续允许空值跳过，避免破坏旧版试用流程。没有正确 Attestation 的正式版不发布。
- 多平台只按产品需求添加；不要求 AI Gateway、MCP Hub 这样的云服务产品生成桌面安装包。
- 每项 `builds[]` 可选择提供 `acceptance_script`（相对产品根目录的 `.mjs` 或 `.ps1`）。Action Worker 在该构建项对应的 Runner 上、上传产物前执行，用相同参数 `--target/--version/--output-dir`（PowerShell 则为 `-Target/-Version/-OutputDir`）；非零退出直接阻断该构建与发布。
- 声明 `acceptance_script` 且打包格式为 `zip` 或 `tar.gz` 时，中央在调用验收脚本前用打包验证器统一校验并解压到隔离临时目录：校验归档完整性、CRC、重复/大小写冲突、展开限制与路径/链接越界，只解压普通文件和目录。中央通过环境变量 `RELEASE_EXTRACTED_DIR` 提供已解压目录（便携包为校验过的单一产品根目录，其他归档为解压根目录）；验收脚本必须消费该目录，不得自行再调用 `tar.exe`、`7z.exe` 或 `unzip` 重复解压。其他格式不提供该变量，旧验收脚本忽略该变量仍保持兼容。
- 对旧清单，不填 `acceptance_script` 仍按旧方式发行；新平台应将烟雾测试、安装包完整性及关键运行路径检查包含在该脚本中。Runner 标签、任务权限、构建并行数仍由中央控制。
- 这是声明式验收而不是对所有产品强制三平台构建；未构建的原生平台绝不可标记为已验收。
- 外部 GitHub Action 必须锁定完整的不可变 40 位 Commit SHA。破坏性合同更新需要另行版本化和兼容迁移，不允许隐式放宽门禁。

### 4.4 应用在自身仓库发布

应用源码和发行资产归同一个仓库时，仍由 Action Worker 集中执行 CI、构建、发布与主分支来源验证，不在项目仓库新建本地发布工作流。中央 `policies/repository-access.json` 必须显式授予该仓库 `pr`、`release-source` 和 `release-target`，仅有基础 `pr` 授权不能发布。

项目单产品清单 `.github/release.manifest.json`（或多产品 `projects/<产品>/release.manifest.json`）应将 `target_repository` 指向自己的 `owner/name`，由中央发布作业在**该仓库**创建 Release、tag 与资产。发布仍要求实际源码与构建脚本、非空产物、中央 CI Evidence、可信默认分支写入来源及所有产物的校验和来源证明；仓库尚为空或缺少真实执行清单时不得用占位构建、空测试或人工创建 Release 代替验证。

## 5. 部署流程详解

中央正式发布及部署入口必须验证实际默认分支属于该仓库的受治理记录，正式部署逻辑目标只能选择 `production`。Beta 渠道只允许显式 Beta 部署，中央 `policies/beta-deploy-targets.json` 默认为空；独立授权后仍须核验来源分支当前 HEAD 及可信 CI 证据、源清单中的 Beta 环境以及带人工审核的专属 Beta 凭据环境。Beta 不申请 stable 的 CI 或写入凭据，不继承生产变量，不创建 production Deployment。实际云端资源必须使用独立账户或资源级权限的 Beta 凭据；策略只控制注入的名称，不能证明外部供应商的权限或实际目标，启用前须人工核对并完成实机验收。仓库能力仍由 `repository-access.json` 限制；正式环境由 Action Worker Environment grant 唯一授权。构建、发布目标解析、发布执行、手动和自动部署均不得以默认分支被改名为由绕过限制。

```
不可变源码
→ deploy 能力
→ 源仓库 .github/deploy.json (单产品) 或 projects/<产品>/deploy.json (多产品)
→ Action Worker 源门禁
→ Runner 解析
→ 适配器
→ 受控部署
→ 健康检查
→ 回滚
```

- 只有 `AW_REPOSITORY_POLICY` 中有 `deploy` 能力的仓库才会解析部署清单
- 清单声明：`adapter`、`schema_version`、`root`、`entrypoint`、`runner_profile`、`ignore_docs_only`、`environments`
- `production-deploy` 为抽象特权 Runner Profile，实际映射由中央 Runner 策略决定
- 部署 Secret 名称由 `deploy-secrets.json` 按产品设上限；目标环境与凭据 Environment 由 Action Worker 受保护 Environment Variable `AW_GOVERNANCE_DEPLOY_SOURCE_GRANTS` 按稳定仓库 ID、产品和目标环境授权。缺失或多重匹配时预检拒绝部署。

### 5.1 多产品部署

一个仓库可含多产品，每产品可部署多环境。**“仓库 + 产品 + 环境”对应一个 GitHub 环境**（建在 Action Worker 仓库，名 = 清单里的 `environment`）。

清单位置决定产品：单产品用 `.github/deploy.json`，多产品用 `projects/<产品>/deploy.json`，**两种布局不能混用**。

Schema 2 示例：

```json
{
  "schema_version": "2",
  "adapter": "source-script",
  "root": "projects/web",
  "entrypoint": "projects/web/deploy.sh",
  "runner_profile": "production-deploy",
  "ignore_docs_only": true,
  "environments": {
    "web-production": { "triggers": { "push": true } },
    "web-staging": { "triggers": { "push": { "paths": ["projects/web/**", "shared/ui/**"] } } },
    "web-manual": {}
  }
}
```

- `root` = 产品目录；`push: true` 表示任改动落在 `root/**` 自动部署
- `push.paths` 相对仓库根，`/**` 表示整目录；共享代码用它纳入触发范围
- 无 `triggers` = 仅手动
- 旧 schema 1 继续有效：`automatic: true` = 全仓库 push 触发，`false` = 仅手动

自动部署判断**仅看触发路径内文件**：路径外文档不阻止代码部署，路径外代码不触发部署。

密钥按部署键授权：
- 多产品键 = `owner/name/product`，单产品 = `owner/name`
- `production` 可由多个获授权产品共用，按部署键独立执行密钥白名单；其他 Environment 不得跨产品复用
- 产品只拿自己条目授权的密钥。
- 部署工作流不注入整个 `secrets` 上下文；中央先解析仓库、环境、产品与源清单，并对源清单实施中央策略上限。
- 实际 Secret 名称以非敏感的 Job Step Outputs 形式传入固定槽位；只有对应的 `secrets[steps.secret_plan.outputs.secret_XX]` 被解析，最多 40 项，空槽位不传值。
- 复用现有的独立 GitHub Environment Secrets，无需建立 JSON 密钥包，也不需要重新录入密钥。
- `variable_sources` 声明可由非敏感 Variable 提供的部署别名，例如 `CLOUDFLARE_ACCOUNT_ID_SECONDARY`；变量由经授权的既有来源提供，不把变量伪装成 Secret。
- 对 AI Gateway，所有非敏感部署 Variables 仅由 Action Worker **已有且受保护**的 `ai-gateway-ops` Environment 提供，包括 `CLOUDFLARE_ACCOUNT_ID_SECONDARY`、资源标识、Service Binding 目标、节点/模型映射、策略及运行参数。模型标识只作为配置值传递，中央代码不固化具体模型名。受主分支与部署源/环境双重限制的运维 Job 会校验并编码完整快照；生产部署若仍从 Repository、Organization 或 `production` 看到任何 `AIG_*` 或同名 Account ID，必须失败关闭，不允许相同值覆盖、兼容回退或静默丢弃。`CLOUDFLARE_API_TOKEN_OPS`、`CLOUDFLARE_API_TOKEN_SECONDARY`、访问密钥、Tier 凭据及中心认证密钥等 Secret **绝不通过 Job Output 或普通 Variable 转交**；各自仍受原运行环境、中央部署授权与源仓库白名单约束。
- 密钥值仅在可信暂存步骤中短暂存在。逐项注册日志遮蔽，文件目录权限为 `0700`、文件权限为 `0600`，源脚本启动前删除。
- 部署子进程只继承必要系统与部署元数据、已导出的普通 Repository Variables，以及本次授权的 Secret；不继承 Action Worker 控制面密钥、Runner Token、整个 `secrets` 上下文、`NODE_OPTIONS`。
- 缺少必需密钥、源清单越权、来源冲突或超过 40 项时失败关闭；可选密钥必须同时在中央 `allowed` 与源仓库 `deploy.secrets.allowed` 中声明。
- MCP Hub 的 `production` 仅授权 `CLOUDFLARE_API_TOKEN_SECONDARY`；运行时 `MCP_*` 密钥继续保存在 Cloudflare Worker Secrets。
- AI Gateway 部署使用 Cloudflare 发布凭据；部署完成后通过公开的 `/health/ready` 检查网关就绪状态、是否降级和构建版本。接口不返回节点明细，完整 `/health` 仍受访问组权限控制。Provider/Tier/OAuth 密钥不随普通部署传入。Server Edge 维持 `server-edge-cloud-edge` 环境现有的四项授权配置。
- 本次变更不修改任何已存 GitHub 或 Cloudflare Secret 的值，且不自动部署。

并发两层：
- 流水线组：`source-script-deploy-pipeline-<仓库>-<产品>-<环境>`（输入决定，防重复启动）
- 部署作业组：`source-script-deploy-<仓库>-<产品>-<环境>`（清单解析决定，串行部署）
- **两组名必须不同**，同名会导致部署作业永远等待自身流水线

环境变量：`DEPLOY_PRODUCT`（产品目录名，根布局为空）、`DEPLOY_TRIGGER`（`push`/`manual`）。

手动启动需同时填 `product` 与 `environment`。

---

### 5.2 运维与生产部署隔离

```text
Action Worker
├─ prepare：不绑定 Environment；仅做源 SHA / CI / 策略校验
├─ MCP Hub 运维任务（如需要）：mcp-hub-ops
└─ deploy：production
    └─ 仅传 Cloudflare 部署凭据
Cloudflare Worker Secrets：保留 MCP Hub 业务运行时密钥
```

- `mcp-hub-ops`：通过 `AW_GOVERNANCE_DEPLOY_SOURCE_GRANTS` 为 MCP Hub 的 `production` 逻辑目标提供专属凭据 Environment；它不是源清单中的逻辑目标。Environment 的允许分支列表当前保持原样，完整生产部署验收继续记录为阻塞。
- `production`：逻辑生产目标与部分部署的凭据 Environment。按唯一 Environment grant，AI Gateway、MCP Hub、FongapCDN 可选择各自的 `*-ops` 凭据 Environment，Server Edge 当前使用 `production` 凭据 Environment。MCP Hub 部署 Secret `CLOUDFLARE_API_TOKEN_SECONDARY` 由其专属产品策略限定；`CLOUDFLARE_ACCOUNT_ID_SECONDARY` 是中央 Variable，不是运行时密钥。
- MCP Hub 部署所需的普通 Variables 包括 `MCP_D1_ID`、`MCP_PUBLIC_URL`、`MCP_ACTIVE_ID`，以及现有的 `GMC_WRITE_MODE`、`GMC_CONTENT_MODE`、`MCP_OAUTH_TTL` 等可选配置；实际存放位置由运维人员核实。
- `MCP_ADMIN_KEY`、`MCP_APPROVAL_KEY`、`MCP_COOKIE_KEY`、`MCP_KEYRING_JSON`、`MCP_INGEST_JWK`、`MCP_RUNTIME_KEY` 属于 Cloudflare Worker 业务运行时密钥，禁止从 GitHub 的部署 Job 转交。
- `prepare` 与 `deploy` 之间只传源仓库、commit SHA、环境、入口、Runner、产品等非敏感元数据。Job 只绑定一个 Environment，不允许通过 artifacts、outputs、日志或命令参数传递密钥。
- MCP Hub 的源清单使用逻辑目标 `production`，唯一 Environment grant 将凭据作业绑定到 `mcp-hub-ops`。直接把 `mcp-hub-ops` 写成逻辑目标时，manifest 与 grant 均不匹配，预检会拒绝；不得回退到旧密钥转交方式。
- 部署凭据缺失即失败，不使用 Token 回退；部署时省略 Worker Secret 不能视为已经删除 Cloudflare 端的既存密钥。停用密钥须由运维人员显式删除并核验。
- 尚须由运维人员核实 GitHub Environment Secrets/Variables 和 Cloudflare Secrets 的实际配置状态。本 PR 不读取或修改任何真实密钥，也不触发部署。

---

### 组织部署凭据环境与逻辑生产目标分离

受管源码的部署清单声明逻辑目标（例如 `production`）。部署预检读取 Action Worker 所有 Environment 的非敏感 `AW_GOVERNANCE_DEPLOY_SOURCE_GRANTS`，按源仓库稳定 ID、产品及逻辑目标匹配唯一凭据 Environment；没有声明、匹配缺失、重复或 API 无法读取时都会停止。Environment grant 由 Action Worker 维护，源码仓库的 manifest 无法扩大授权。Beta 继续使用单独的 Beta 产品策略。`FongapCDN` 正式部署只在已有 `internal-vault-ops` 作业内解析并使用 `CLOUDFLARE_API_TOKEN_PRIMARY` 及非敏感 `CLOUDFLARE_ACCOUNT_ID_PRIMARY`，不读取通用任务执行器的 Secret，不通过 Job Outputs 或工件传递 Token。受保护运维 Job 不创建额外 Deployment 记录；实际发布成功后，独立的 `production` Job 创建相应 GitHub Deployment 审计记录，并不重新读取任何 Secret。项目业务代码与生产发布入口分离：原通用任务执行 Job 不因此获取运维 Token。

### 受保护任务运维变量消费

中央任务分发优先直接使用 Action Worker Repository/已授权 Organization 的任务 Variables。对 `fongap-labs/internal-vault` 中中央任务密钥策略已授权 `CLOUDFLARE_ACCOUNT_ID_PRIMARY` 的项目，当该 Variable 在任务执行 Job 的普通作用域不可见时，先由 `internal-vault-ops` 的只读受保护 Job 精确读取一个 32 位十六进制账户 ID，校验请求来源、项目及默认分支目标，交付这一非敏感值；执行 Job 再核对无来源冲突后写入当前任务进程的 `GITHUB_ENV`。仓库级已可见时跳过运维 Job。运维 Job 不 checkout 业务仓库、不运行业务代码，不读取/输出任何 Secret。Secret 仍通过任务执行 Job 可见的受保护来源注入；不得以本机制跨 Job 传 Secret，也不得绑定通用任务执行 Job 到 `internal-vault-ops`。私有隔离试点保持现有准入规则。

### 组织级配置作用域自动审计

审计采用严格的分级权限证据：全组织完整元数据优先；组织级权限受限时收缩到 Action Worker 控制仓库；若仅 Environment Secret 名称接口返回确认的权限拒绝，继续读取同 Environment 的 Variables 名称，标记 `environment_secret_scope_verified=false` 和未知 Secret 统计；若 Environment 元数据整体仍受限，则只发布已核实的仓库级聚合数量，并将环境统计置为 `null`。所有降级均禁止读取值、权限提升和自动凭据迁移，且只有权限拒绝可以降级，分页异常与其他请求错误必须失败关闭。


Action Worker 的 `.github/workflows/audit-config-scope.yml` 在中央策略变更合并后与日常漂移检查时自动运行，绑定**本仓库的 `admin-ops` Environment**，使用受保护的 `AW_ADMIN_TOKEN` 发起 GitHub 元数据读取请求；该审计器只调用读取接口，令牌实际权限范围尚未由此流程核验。`scripts/organization-repository-discovery.ts` 按组织 API 动态发现仓库稳定 ID、名称、可见性、归档状态和默认分支；`scripts/config-storage-audit.ts` 将发现的活动仓库与 `policies/repository-access.json` 中既有授权仓库合并为只读审计范围，发现本身不授予能力。`scripts/config-audit.ts` 对所有非归档且有默认分支的发现仓库扫描工程参数声明。审计检查组织/仓库/Environment 级 Secret、Variable 的名称、继承及遮蔽情况，只输出聚合计数和未验证声明。GitHub Variables 列表 API 响应可能包含值，审计器仅提取名称并丢弃值，绝不写日志或工件；Secret 列表 API 不返回 Secret 值。不修改其他仓库的设置，也不通过 Job Output 跨环境传递 Secret。仓库发现或仓库级读取不完整时失败关闭；成功发现仓库后，组织级 Actions 元数据权限若返回确认的 GitHub 403，才收缩为 Action Worker 控制仓库范围，返回 `coverage=control-only` 且组织继承及相关遮蔽统计为 `null`（未知，绝不视作零）。分页不完整、其他权限和速率限制错误也不得猜测配置不存在。不要求业务仓库重复配置，也不自动扩大令牌权限。

## 6. 定时部署

在环境 `triggers` 中加 `schedule`（五段式 cron，UTC）：

```json
{
  "schema_version": "2",
  "adapter": "source-script",
  "root": "projects/web",
  "entrypoint": "projects/web/deploy.sh",
  "runner_profile": "production-deploy",
  "ignore_docs_only": true,
  "environments": {
    "web-staging": { "triggers": { "schedule": ["0 12 * * *"] } }
  }
}
```

规则：
- 调度器每次运行回看 12 小时（`DEPLOY_SCHEDULE_LOOKBACK_MINUTES=720`），为每“产品+环境”找最近到期时间点
- 只派发最近一个时间点；错过的更早时间点**不补跑**
- Intake 在派发前写入带签名的预留状态；每个时间点最多发起一次派发请求。若结果不明确或下游部署失败，不会自动重发，维护者需先核对对应的 Intake 与部署运行，再决定是否手动恢复
- 只有 GitHub 接受请求后才写成功回执；有效预留和成功回执都阻止该时间点再次自动派发
- 只部署中央 CI 已通过的默认分支；红分支或未通过则跳过，不回退部署旧提交
- 运行摘要显示 UTC 与北京时间
- 定时部署环境**不能**设置必需审批人
- 请求带 `trigger: schedule`；清单无 `schedule` 的环境会被拒绝

---

## 7. 跟随型产品

跟随型产品 = 独立产品但依赖上游某已发布版本。上游发布成功后，Action Worker 为每个跟随方开 PR，将固定版本改为新发布版本。

跟随方在仓库放 `follows.json`：

```json
{
  "upstream": { "repository": "your-org/shared-lib", "release_key": "shared-lib" },
  "pins": [
    { "path": "requirements.toml", "key": "shared.version", "value": "version" },
    { "path": "lock/shared.json", "key": "/shared/commit", "value": "commit" }
  ],
  "lockfile": "uv"
}
```

- `upstream.repository` + `release_key` 定位上游发布
- `pins`：每项写 `path`（相对仓库根）、`key`（JSON Pointer 或 TOML 点分路径）、`value`（`version` 或 `commit`）
- 仅改声明处；注释里旧值不改
- `lockfile: "uv"` 时，沙箱跑 `uv lock`，把 `uv.lock` 差异作为产物交回

自动流程：
1. 上游发布成功
2. 控制域在 `aw/follow/<产品>` 分支改 `pins` 声明文件，开/更新 PR
3. 若声明 `lockfile: "uv"`，沙箱跑 `uv lock`，`uv.lock` 差异随 PR 提交
4. 控制域检查差异仅涉及 `uv.lock` 且分支未被推进，只提交这一文件

发布前检查：每个 `pins` 值必须对应上游某已发布版本/标签提交；否则拒绝并指出文件与键。

维护者须知：
- `[tool.uv] required-version` 必须精确版本（如 `==0.9.1`）
- 沙箱只读检出令牌，`uv lock` 无法访问私有仓库依赖；私有 git 依赖需额外凭据
- 跟随 PR 只含声明文件，无其他改动

## 发行隐私定位

中央 Windows 发行验收沿用现有隐私策略及阻断结论。诊断模式仅输出固定分类、规则编号、归档成员定位编号及命中扫描窗口，不输出原始文件名、命中内容、敏感值的摘要或用户目录。定位编号首段为根目录下按相对路径排序的普通文件序号，后续为归档中成员的原始顺序（含目录，起始为 1）。扫描窗口以 65536 字节读取并保留前一窗口的字符重叠，编号为定位提示，不是精确匹配偏移；命中计数是扫描窗口计数，不代表独立泄露事件。ASAR 当前仍以原始字节扫描，成员级定位需在本地解析对应文件。诊断上限不改变原阻断结果，不透明对象仍按现有严格模式规则处理。

发行隐私策略可登记经过核验的公开上游二进制上下文：记录规则、上游发行包 SHA256、原因及命中前后各 64 个字符的 SHA256。候选条目还绑定命中文件的 `content_sha256`；只有文件字节和完整上下文都精确匹配时才忽略该命中。旧条目未包含该字段，继续按原规则匹配。其他命中、上下文变更和策略无效均继续阻断。此项只用于无法安全改写的固定上游二进制，不接受路径通配、整个文件豁免或业务仓库自行授权；新增记录须在中央策略中绑定可复核的官方来源。

新增候选流程：从失败的 `release-app.yml` run 选择诊断 artifact，手动运行「手动 · 生成隐私豁免」，填写已核验的上游版本、发行包 SHA256 和核验理由。生成器只收录邮箱、用户目录路径和本地文件 URI 规则；密钥规则、缺少精确文件 SHA256 的命中、无上下文指纹或被截断的报告都会拒绝生成。候选 PR 只追加 `security.json` 条目，并把豁免限定到命中所在文件的 SHA256。具备仓库写权限的维护者审核当前 PR 提交后，自动化会重新验证 PR 仅包含低风险追加项，再启用 GitHub 自动合并；必需检查通过后更新主分支策略。后续文件内容变化会重新阻断并要求新的候选审核。

在受控本地环境复现同一份发行包后，可使用现有扫描器的 `--diagnostics --local-report <扫描目录之外的私有报告路径>` 选项将定位编号映射到完整归档相对路径。报告不包含命中值，路径本身仍可能敏感；不得上传或提交该报告，且必须选择仅当前用户可访问的目录。报告路径必须不存在，禁止覆盖，中央 CI 禁止生成该路径映射。合法版权及测试内容须逐项核实，不得以路径通配豁免替代审查。

CI 使用 `--candidate-report <扫描目录之外的路径>` 输出候选用诊断。该报告移除归档定位和路径，只保留规则、来源类别、上下文指纹及命中文件 SHA256；可随失败 run 短期保存供候选工作流读取。它不包含命中内容或文件名。

## Delta DSH 内核候选与产品发行分离

镜像跟随官方上游，产品锁仅在可信候选验收通过后晋级；内核晋级不是产品发行授权。复用中央 intake、候选草稿 PR、Delta 的 `dsh-upstream-validation.yml` 和既有状态账本，不增加定时任务、权限或发布入口。

- 纯净历史基线的锁文件候选维持原有 L1–L3 验证。具有 `engine/runtime-inputs.json` 的产品基线必须先备齐候选专属输入；缺可信 `engine/validation/dsh-candidate-prepare.mjs` 或 PREPARE 入口时记录 BLOCKED，不能直接验证不完整的候选。
- PREPARE 在目标 PR 的可信 base SHA 上工作，无写权限。沿用同一工作流的输入、run-name、artifact 命名规则（tier 为 PREPARE），上传 `report.json`。报告的 `schema_version: 1`、`status: "PASS"`、`base_sha`、`head_sha`、`version`、`commit_sha`、`run_id`（字符串）、`run_attempt`（整数）必须精确匹配；`files` 是路径到原始 UTF-8 JSON 文本的映射。失败或缺失的报告不写候选。
- 自动准备只允许追加当前版本依赖锁、当前版本补丁及对应 manifest，追加当前 tarball 的 runtime-inputs 摘要，并推进已有 decisions 的 upstreamTag。历史摘要、裁剪决定、权限、产品代码、验证器和工作流不得改变。补丁无法重新精确匹配、依赖不可验证、新能力需审核时保留旧产品版本。
- 中央核对已完成的可信工作流、自身生成的候选分支以及当前 base/head，再通过非强制 fast-forward 写入准备结果。准备报告不是验收凭证。随后 L1、L2、L3 必须绑定新 head；中央现有合并门禁必须核对完整真实报告、官方 tag 及完整候选树。正式产品发行仍单独执行原有发行门禁。
- 准备或验证失败保留草稿供人工处理。如果出现严格更新的上游版本，旧失败草稿仍保留，但可释放自动候选名额；正在验证、已验收或上游标签移动的候选不得据此自动晋级。
