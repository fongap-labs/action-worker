# Delta 精选性能冒烟

本测试由 Action Worker 的可信 CI 负责，不恢复上游多千份 Snapshots 或完整 benchmarks 目录。仅运行短时合成数据场景，不访问用户会话、凭据、浏览器或网络。

已纳入的场景（当前 Delta 源码）：

1. 20,000 条合成产品事件通过真实 `validateProductEvent` 契约校验。
2. 2,000 次合成一次性审批授权生命周期，覆盖 `operationHashOf`、`registerApproval`、`decide` 与 `verifyGrant`。
3. 独立 Node 进程冷导入编译生成的 `delta-core`、`delta-runtime` 与 `delta-adapter-dsh` 模块，记录模块导入耗时。

旧版首次导入基线继续使用 `performance-smoke-legacy.mjs` 的原有场景。

每个场景记录实际 wall-time 和必要的内存指标。**当前不设置伪造的毫秒门限**；先取得可比较的 Linux Runner 样本，再依据真实机器基线、噪声和容量配置审定回归阈值。

尚未覆盖完整 Agent 多轮工具流水线、Session 真实磁盘加载、模型摘要式上下文压缩或 GUI 渲染性能。这些需要专门的稳定工作负载和中央执行预算，不能把上述合成案例误称为完整性能验收。

## 双平台数据采集

可信 `.github/workflows/delta-macos-smoke.yml` 在 macOS 15 和 Ubuntu 24.04 上完成冻结安装及 `build:product-types` 编译后，独立运行 `performance-smoke.mjs`。结果在 GitHub Actions 标准日志输出结构化 JSON，记录测试场景、实测毫秒、有限内存差值、Node 版本和 Runner 平台，不上传用户资料。

**此阶段仅采样，不设置未经校准的绝对耗时门限。** 后续至少取得同一 Runner 镜像上连续 3 次成功执行的样本，按 OS 分开计算中位数与离散程度，审定噪声裕量后才设回归预算。脚本本身的准确性、容量及隐私边界断言仍必须通过。不得把工具输出处理或模块导入的合成测试称为完整 Agent 多轮工作流或 GUI 性能测试。
