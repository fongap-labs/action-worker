---
name: semantic-refactor
description: Preserve observable behavior while performing an explicitly requested structural migration.
domain: coding
operations: [task]
---

# Refactor without contract drift

Use only when the task explicitly requests refactoring, structural migration or a behavior-preserving framework change. Do not infer this scope from a nearby defect; use `bug-fix` or `security-remediation` for those tasks.

## 1. Establish protection

Confirm requested scope and documented/testable target behavior. Run existing tests and record the baseline. Add characterization at public seams for uncovered affected behavior before changing structure. Characterization records observed behavior, not desired changes. Where no test seam exists, use snapshots, type checks or a verification script and disclose their limits. Do not start without meaningful behavior protection.

## 2. Work in reviewable steps

Keep each structural step in a working commit with applicable build/tests passing. Separate features, defect fixes, upgrades and unrelated formatting/renames. Preserve public API inputs/outputs, exception types/error codes, side effects and compatible type signatures after each step. Intentional contract changes use `contract-evolution` separately.

## 3. Consolidate authority

When removing duplicate logic, use `change-impact` to identify all locations/consumers, choose the canonical owner, migrate consumers and remove duplicates under `code-minimality` deletion categories. Retain old behavior only as part of an explicit deprecation plan, not an indefinite fallback.

## 4. Completion

Only refactor scoped modules; report unrelated discoveries. Completion requires before/after behavior protection, no unexplained contract drift, working steps, resolved duplicate authorities or an explicit bounded migration, and a diff free of mixed feature/defect changes.
