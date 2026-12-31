# Action Worker 项目规则

本文件记录 Action Worker 仓库专属规则；通用智能体规则见根目录 `AGENTS.md`（全组织逐字一致）。

- Action Worker 是组织级中央治理中心，只实现可复用工程治理能力，不承载下游产品专属业务逻辑。
- 仓库发现与授权必须分离；静态授权清单迁移完成前，不得把自动发现当作授权，也不得扩大清单权限。
- 组织治理变更使用已授权的分支与 PR，不直接写入受保护分支；缺少目标分支或验证能力时停止并报告。
- 按变更范围运行适用预检与回归；现有命令为 `npm run preflight -- full` 和 `npm run check`，未运行的检查如实说明。
- 只在任务需要时读取 `skills/agent-execution/SKILL.md` 及适用的 `skills/*/SKILL.md` 详细流程。
