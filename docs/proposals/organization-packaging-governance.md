# 组织级打包治理方案（阶段一）

状态：中央实现候选已纳入本分支；十一种格式的真实产物验收须等待 GitHub 原生集成工作流实际通过。未进行正式发布或业务仓库迁移。

## 职责与边界

`action-worker` 统一打包合同、平台与架构映射、工具链预检、产物命名、通用组装、原生产物验证及发布编排。业务仓库保留产品编译、原生安装配置、插件宿主契约和数据路径适配。复用现有发布授权、目标解析、资产清单、隐私扫描及证明流程，不建立平行发布系统；中央逻辑不得按产品或仓库名称分支。

## 中央合同与格式

中央合同定义七种打包类型及十一种独立产物格式。合法平台、架构与格式组合只从 `contracts/release-build.json` 解析；格式的原生架构标识和编译器标识也保存在该合同中，由 `scripts/release-packaging-target.ts` 统一读取。

| 类型 | 格式 |
| --- | --- |
| Portable | ZIP、TAR.GZ |
| Installer | EXE、DMG、AppImage、DEB、APK、AAB、IPA |
| Plugin、npm | TGZ |
| Container | OCI |
| Worker | TAR.GZ |
| CLI | ZIP、TAR.GZ |

非法组合、未知字段、架构不匹配和缺少必需工具均失败关闭。工具预检在构建开始前验证真实归档能力；AppImage 使用校验过哈希的固定版本工具，AAB 使用固定版本 Bundletool。签名策略与签名验证分离，缺少签名要求时不声称已签名。

## 原生产物验证与发布

中央验证器检查 ZIP/TAR.GZ/TGZ 归档完整性、路径和链接安全、重复路径、展开限制及格式内容。它验证 PE、UDIF/DMG、AppImage/ELF、DEB、APK、AAB、IPA、TGZ 和 OCI 的结构、入口、清单与声明架构；签名必需时在对应原生工具可用的平台实际验证签名。恶意归档测试覆盖路径穿越、重复路径和越界链接。

发布工作流在相同构建 Runner 上验证已构建资产，将验证报告绑定到摘要证明，并在下游消费前校验证明和摘要。产物清单、哈希、隐私检查及现有发布授权继续沿用。

## 原生集成验收矩阵

`.github/workflows/packaging-native-integration.yml` 从中央合同派生格式及架构目标，使用标准 GitHub-hosted Runner 生成实际产物；它不发布 Release 或 npm 包。当前工作流定义的覆盖范围如下；在工作流实际运行成功前，这些只能标记为“已实现工作流”，不能标记为“已通过 CI”。

| Runner / 构建环境 | 真实产物与架构 |
| --- | --- |
| Linux x64、ARM64 原生 Runner | Portable TAR.GZ、AppImage、DEB、CLI TAR.GZ；按 Runner 架构分别构建、验证并运行便携包 |
| Windows x64、ARM64 原生 Runner | EXE 自包含安装器、Portable ZIP、CLI ZIP；安装器实际安装并运行所嵌入应用，便携包解压到含空格及非 ASCII 字符的新路径后运行 |
| macOS x64、ARM64 原生 Runner | 分别生成对应架构及 Universal 的 macOS Portable ZIP、DMG、CLI TAR.GZ；挂载 DMG 并运行其中应用 |
| Linux / Android SDK | APK 和 AAB 的 x64、ARM64、Universal ABI；使用 aapt 和 Bundletool 校验，启用签名要求时执行 apksigner |
| macOS ARM64 / iOS SDK | ARM64 IPA，校验 Payload、Info.plist 和 Mach-O |
| Linux / Buildx / QEMU | OCI x64、ARM64、multi 产物，校验 layout、manifest、每个 blob 摘要及平台 |
| Linux / npm | 同一份 npm pack TGZ 分别按 npm 和 Plugin 合同验证，安装后解析入口；另验证 Worker TAR.GZ |

测试报告必须分别记录合同测试、原生验证器执行、真实产物构建及产物运行结果。Python 验证器不可用的环境会跳过相应单元测试；原生矩阵显式安装 Python，不能以该跳过结果代替集成验收。

## 桌面便携包

ZIP/TAR.GZ 统一为单一 `<Product>/` 根目录，内含 `App/`、空 `Data/`、`Other/` 和中央派生的启动入口。验证器拒绝额外根成员、重复嵌套、非空 Data、缺失应用或越界归档路径。原生集成测试把各平台产物解压到移动后的路径，检查 Data 为空并运行启动入口。

中央归档和移动启动验收不等于旧版产品升级验收。本阶段尚未实现通用产品更新器，也未证明旧目录迁移、旧 App 文件清理、升级失败恢复或真实用户数据迁移；这些需要在相应业务仓库明确产品数据规则后测试，不得宣称已完成。

## 实施顺序与状态

1. **action-worker：** 以最新 `main`（含 #2453、#2454、#2455）为基线，已审计中央合同、命名、发布与 Runner 门禁。本分支包含中央实现候选；本机 Windows 的完整检查受 GNU tar 选项及符号链接权限限制，需以 Linux/macOS/Windows GitHub CI 结果为准。
2. **中央 CI：** 创建并检查完整中央 PR；修复实际 CI 失败。只有 PR 合并且原生工作流成功，才开始下一步。
3. **plugins：** 将 GitHub Release 与 npm 统一为同一份 TGZ，移除 ZIP 双轨，验证安装、加载、升级、卸载、宿主兼容及 SHA256 一致性。中央 PR 合并前不得迁移。
4. **其他仓库：** 按 action-worker、plugins、delta、delta-suite、app-source、mcp-hub、ai-gateway 的顺序逐个评估实际需要，迁移后删除被中央替代的重复实现。

中央 PR 合并、业务迁移、正式发布及迁移后的产品升级验收分别报告；其中任何一项不得从设计或工作流定义推断为已完成。
