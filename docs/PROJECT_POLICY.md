# Action Worker Project Policy

> **<span style="color:red">CONFLICT: No rule here may conflict with root AGENTS.md; any conflict requires manual confirmation and must be annotated here in bold red before resolution.</span>**

This file supplements the shared root `AGENTS.md` with Action Worker-specific rules. It is machine-read and English-only; it never weakens or overrides `AGENTS.md`.

- Action Worker is the organization-level central governance center. Implement reusable engineering governance capabilities only; do not host downstream product business logic.
- Separate repository discovery from authorization. Until the static authorization allowlist migration is complete, discovery must not be treated as authorization and the allowlist must not be expanded.
- Use authorized branches and PRs for governance changes; never write directly to protected branches. Stop and report when the target branch or verification capability is missing.
- Run `npm run preflight -- full` for applicable full local verification; it already invokes `npm run check` (typecheck, lint and tests). Do not rerun the same completed checks without a new change, failure or unresolved concern. Keep all required remote gates and report unrun or failed checks honestly.
- Read `skills/agent-execution/SKILL.md` and other `skills/*/SKILL.md` details only when the task needs them.
