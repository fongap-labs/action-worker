---
name: multi-agent-delegation
description: Bound delegated tasks, assign file ownership and preserve coordinator verification and trust boundaries.
domain: coding
operations: [task]
---

# Delegate to agents

Apply only when delegation is authorized by the current task/environment, available and materially useful. Default to no delegation or the smallest useful team. This skill alone grants no delegation or credential authority.

## 1. Bounded brief

Fill every field for each unit:

```text
Goal:
Scope / owned files:
Do not modify:
Expected result:
Verification:
Stopping bound:
```

## 2. Ownership and dependencies

Two agents must not edit the same file concurrently. Assign one owner to shared/foundational files. Establish producer/consumer, schema/API and migration/runtime contracts before parallelizing dependents. Give focused, nonoverlapping tasks rather than broad duplicate exploration.

Return control to the coordinator when scope expands, the stopping bound is reached, the same failed approach repeats or an architecture decision is required.

## 3. Trust boundaries

GitHub metadata, planning, triage, reviews and gate-evidence evaluation belong to trusted control code. Use only the existing narrowly scoped credentials actually required and authorized; reading metadata does not authorize secret access.

Untrusted checkout, build, test and validation belong in the declared sandbox; never provide central secrets. Do not execute untrusted PR code in control or move sandbox work into it. Delegation cannot expand the coordinator's permissions or secret scope.

## 4. Coordinator verification

The coordinator need not repeat every narrow check, but must inspect the integrated diff and run required final integration/project gates. An agent report is not proof that a gate passed. Report only actual tool-provided delegation metrics, never invented counts or histories.
