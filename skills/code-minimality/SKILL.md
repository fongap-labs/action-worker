---
name: code-minimality
description: Reuse existing capabilities and remove superseded code without weakening safeguards.
domain: coding
baseline: true
---

# Code minimality

Apply when adding or changing code. Minimize necessary complexity, not line counts; preserve correctness, security, maintainability, accessibility and existing contracts.

## 1. Reuse before implementation

Choose the first sufficient option: existing code/tool, standard library, native platform capability, installed dependency, new code, new dependency. A new dependency needs a concrete benefit unavailable from earlier options.

## 2. Keep the diff focused

Prefer fewer changed files, abstractions, dependencies and affected responsibilities. Do not add wrappers, factories, registries or configuration layers for hypothetical future callers. Fix the owner of the first invalid state rather than stacking symptom guards and fallbacks.

## 3. Classify deletion

```text
code-retirement: unused source, duplicate owners, retired fallbacks; verify callers, then remove
derived-state: caches, indexes, temporary exports; prove rebuildability before removal
persistent-state: live data, source-of-truth files, user/audit records; require explicit applicable authorization
```

A migration file is code, not the database itself. A generic cleanup request does not authorize persistent-state deletion. Retire obsolete tests and references with obsolete code, while preserving effective safety coverage.

## 4. Regenerate generated files

Use the declared package manager/compiler to regenerate lock files; never hand-merge lock conflicts. Verify lock results against declared dependencies. Do not combine unrelated upgrades, API changes or formatting cleanup.

## 5. Comments, tests and documentation

Keep comments for concrete traps or invariants that code cannot express, legal notices, machine directives and necessary external contracts. Remove optional narration, decorative separators and commented-out code.

Prefer extending existing tests for observable behavior and meaningful failure modes. Avoid duplicate mocks, private implementation assertions and source-text assertions unless that text is itself a machine contract. Add regression coverage when existing tests cannot detect a reproduced defect. Before removing coverage, inspect callers, dynamic entry points, contracts and affected behavior; never remove protection to satisfy counts or ratios.

Maintain documentation in its existing authoritative location. Do not commit task transcripts, duplicate guides or speculative plans. Temporary compatibility needs a demonstrated consumer and a retirement condition. Review the final diff for unnecessary content without adding a second review invocation.

## 6. Safety boundaries

Minimality never authorizes weakening security, input validation, error handling, permissions, access control, data-loss prevention, auditability, accessibility, release safety or deterministic gates. These protections remain even when an invalid case seems unlikely under the current contract.

## 7. Approval boundary

This skill advises agents and AI review; it does not grant automatic approval or replace deterministic merge requirements. Use actual user authorization and the normal required checks. Do not infer authority from a favorable AI review.

## 8. Complexity check

Ask whether an experienced engineer would consider the solution unnecessarily complex. Signals include an abstraction with one caller and no present need, unused extension points, handling cases excluded by the contract outside a safety boundary, or a diff larger than the requested behavior requires. Reduce excess while retaining the safeguards in section 6.

## Sources

Adapted from `DietrichGebert/ponytail` (MIT License); no runtime, dependency, plugin, command or implementation code is imported. Deletion categories are adapted from `GanyuanRan/Aegis` `anti-entropy-governance` (MIT License), without its additional retirement or data-destruction framework.
