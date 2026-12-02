---
name: multi-agent-delegation
description: 子 Agent 委派规则：限定任务、明确文件归属、划分信任边界并由协调者复核。
domain: coding
operations: [task]
---

# 多 Agent 委派

只有环境支持子 Agent，且委派能实质改善任务效率时才使用。

默认不委派，或只组建最小且有用的团队。

## 1. 明确有限任务

每个委派单元都必须收到下列完整简报，且每个字段都要填写：

```text
Goal:
Scope / owned files:
Do not modify:
Expected result:
Verification:
Stopping bound:
```

## 2. 文件归属与任务顺序

- 两个 Agent 不得并发修改同一文件。
- 共享或基础文件只能有一个负责人。
- 生产者/消费者、Schema/API、迁移/运行时或其他基础依赖尚未明确时，不要并行处理依赖双方。先明确共享合同。
- 不要让多个 Agent 对同一区域进行宽泛探索。
- 为每个 Agent 分配聚焦且不重叠的问题或任务。

## 3. 返还协调控制权

子 Agent 遇到以下任一情况时，应将控制权交还协调者：

- 超出任务范围；
- 达到停止界限；
- 重复同一失败方法（参见 `agent-execution` 的防循环规则）；
- 需要作出架构级决定。

## 4. 信任边界

每个委派单元都遵循 `AGENTS.md` 中的信任边界：

```text
若单元读取 GitHub 元数据、规划、分诊、审查、评估 CI 证据或评估门禁：
  → control domain；可使用中央密钥
若单元检出不可信变更，或构建、测试、验证该变更：
  → sandbox；不得提供中央密钥
```

- 子 Agent 不得把 sandbox 工作转移到 control domain。
- 子 Agent 不得在 control domain 执行不可信 Pull Request 代码。
- 委派不得扩大协调者拥有的权限或密钥范围。

## 5. 协调者验证

协调者无需重复子 Agent 的每一项窄范围检查，但必须：

1. 核验合并后的差异；
2. 运行仓库要求的最终集成或项目级门禁。

子 Agent 的报告不能证明门禁已通过。

## 6. 如实报告

不要编造环境未提供的委派指标、公平性统计或历史调用次数。
