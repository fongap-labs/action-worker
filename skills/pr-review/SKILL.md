---
name: pr-review
description: Review requested behavior and repository standards separately using concrete failure evidence.
domain: coding
operations: [review]
---

# Review pull requests

Use for human or AI review. Review intent/contracts, scope, correctness, regression protection, security, architecture and failure classification in that order.

## 1. Inspect the change

Identify requested behavior, changed files, declared type, affected contracts and required verification. Flag unrelated refactors, duplicate shared logic, speculative compatibility, unnecessary dependency changes and debug/generated artifacts.

Follow data flow and failure paths, not syntax alone. Check ownership, prevention of invalid states, boundary cases and deterministic fallbacks. Defect fixes need reproduction or meaningful regression protection; shared behavior needs affected-consumer evidence. Prefer deterministic checks for workflow/governance changes.

Check secret exposure, permission expansion, untrusted execution, paths/network, authentication/authorization, artifact integrity and required-gate bypass. Reject duplicate authorities, hidden coupling, repository-name dispatch logic and unsupported abstraction layers.

Classify unrelated failures before requesting unrelated code changes. Actual repository policy determines whether a failed check blocks merging.

## 2. Two review dimensions

Report independently:

- Intent (spec): Does behavior implement the task/issue requirements? Cite each relevant requirement for missing, incomplete, incorrect or unrequested behavior. State when no specification is available.
- Standards: Does the change follow documented repository rules? Cite the exact applicable document/rule.

Do not rank findings across dimensions; passing one does not imply passing the other.

## 3. Findings

Within each dimension, order by severity. Give file/behavior, failure mechanism, impact, minimum correction and required verification. Do not invent findings to fill categories. AI review is advisory and cannot replace required deterministic gates or grant authority.

## Sources

Two-dimensional review adapted from `mattpocock/skills` `code-review` (MIT License, Copyright (c) 2026 Matt Pocock). Parallel subagents and smell inventories are not imported; this remains one advisory review flow.
