---
name: ci-diagnose
description: 修改源码、工作流、权限或基础设施前，先依据证据诊断 CI 失败。
domain: coding
operations: [ci]
---

# 诊断 CI

工作流、作业、必需检查或 PR 门禁变红时使用本技能。

## 原则

CI 变红只是症状，不等于诊断结论。确认失败层级前不要改代码。

## 流程

### 1. 找出首个失败的作业和步骤

收集工作流、运行和事件、head SHA、作业、首个失败步骤、退出码或 API 状态，以及相关日志行。在理解首个失败之前，先忽略下游取消和次级失败。

诊断凭证具有 `actions: read` 权限时，读取失败作业日志。摘要不得打印原始日志内容或密钥值。若日志缺失或不可读，原因应保持未知；仅凭作业和步骤名称不能证明重试安全。

### 2. 分类失败及原因

每项失败使用以下类别之一：

```text
transient_network
api_rate_limit
upstream_service
runner
dependency
configuration
permission
credential_missing
source_test
security_gate
stale_task
unknown
```

同时将因果关系归入 `NEW_FAILURE`、`EXISTING_FAILURE`、`ENVIRONMENT`、`EXTERNAL_DEPENDENCY` 或 `FLAKY`。优先参考失败作业日志的错误文本，而非工作流或步骤名称。原因未知时应保持未知。

### 3. 检查与变更的关系

将失败路径与差异比较。如果失败与本次修改区域无关，不要为了让检查变绿而修改无关源码。

### 4. 按证据诊断

- `source_test`：在本地或最小范围测试中复现；相同源码不要重复尝试。
- `configuration`：校验语法、事件上下文、输入、表达式和被调用工作流合同。
- `permission` / `credential_missing`：核验所需权限范围、名称和 Environment，不得打印密钥值。
- `transient_network` / `api_rate_limit` / `upstream_service` / `runner`：必须有匹配日志证据后，才能考虑恢复。
- `dependency`：检查确切的包或锁文件错误；只有日志证明是临时下载或服务中断时才重试。
- `security_gate`：检查拒绝此次修改的策略和证据；不得重试以绕过门禁。
- `stale_task`：跳过过期任务，并在派发工作前核验当前源码 SHA。
- `unknown`：停止并检查日志；不要猜修复方案或重试策略。

### 5. 只修复责任层

不要用改应用代码来补偿权限问题。不要通过削弱测试来补偿不稳定依赖。不得绕过必需检查或安全控制来获得绿色状态。

### 6. 验证

先重新运行或评估范围最小的失败层，再运行项目要求的门禁。未解决的外部或平台故障应单独记录。

## 恢复边界

只有有证据证明是临时网络故障、API 限流、上游 5xx 响应或 Runner 丢失时，才可自动重试；操作还必须具备幂等性。设置有限重试次数、带随机抖动的指数退避，并遵循有效的服务器 `Retry-After` 或重置时间。如果服务器等待时长超过作业剩余时间，停止，不得提前重试。权限、凭证、配置、源码/测试、依赖、安全、过期任务或未知失败都不得在源码不变时重试。成功的非幂等操作不得再次派发。
