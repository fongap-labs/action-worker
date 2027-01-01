---
name: test-driven-development
description: Use public seams and meaningful red-green slices for observable code changes.
domain: coding
operations: [task]
---

# Test-driven development

Use for task operations changing observable code behavior with an available test seam. Pure configuration, workflow or documentation edits without such a seam do not require TDD. `bug-fix` owns reproduction/root cause; this skill owns regression design and new behavior.

## 1. Choose the seam

A seam is a public boundary where behavior is observable. Prefer the highest existing seam covering the change; add one only if existing seams cannot observe it and record why. State what each seam can/cannot detect. Surface materially different interpretations instead of silently selecting one.

## 2. Meaningful assertions

Test public behavior rather than private implementation. Behavior-preserving refactors should not break tests. Use specification-like names and independent expected values from known literals, complete examples or requirements. Keep each case focused on one behavior.

Reject implementation coupling (private collaborators, call counts/order, direct internal storage), tautologies that recompute the implementation's expected value, and horizontal slicing that writes all imagined tests before implementing anything. Complete vertical behavior slices as evidence develops.

## 3. Mock system boundaries

Mock external APIs/services, time/randomness and filesystem/database access when real instances are impractical. Do not mock internal modules merely to assert their interactions. Inject external dependencies at existing boundaries rather than constructing them inside functions; prefer focused operations to a conditional mock fetcher. Avoid speculative abstraction solely for mocks.

## 4. Red before green

```text
one seam + one behavior
-> test fails for the expected behavioral reason
-> smallest sufficient implementation
-> same test passes
-> affected file passes
-> next slice
```

A typo, missing import or broken fixture is not valid red evidence. Do not implement future slices or speculative features. After scoped behavior passes, any necessary refactor follows `code-minimality` within scope.

## 5. Completion

Required seam behavior has meaningful coverage, the relevant red/green transition was observed, affected files and required project gates were run, and uncovered behavior/reasons are reported. Report the seam and first valid failing output without inventing historical execution.

## Sources

Seams, test quality, antipatterns and mock boundaries adapted from `mattpocock/skills` `tdd` (MIT License, Copyright (c) 2026 Matt Pocock). Interview steps and external skill/glossary dependencies are omitted for unattended operation.
