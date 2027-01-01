---
name: bug-fix
description: Reproduce defects, repair their canonical owner and preserve meaningful regression coverage.
domain: coding
operations: [task]
---

# Fix defects

Use for defects, regressions, runtime/test failures and repeated repair loops. Establish a reproduction before a patch, a root cause before submission and regression protection before closure. Only fix failures caused by this change or essential to the requested behavior; report unrelated findings separately.

## 1. Redact first

Commands, captured output and artifacts can contain credentials or headers. Replace secrets with `<REDACTED>` before logs, reports or PR text; keep credentials in their existing environment bindings. Quote only evidence needed for the conclusion. If sanitized evidence is insufficient, record what is missing rather than exposing secrets.

## 2. Build a feedback loop

Find a command that fails for the reported symptom and record one sanitized failing run. Prefer an existing failing test, fixture-driven HTTP/CLI comparison, headless DOM/console/network assertion, isolated trace replay, minimal harness, property/fuzz loop, `git bisect run`, or old/new configuration comparison, in that order where applicable.

The loop must assert the actual symptom, be deterministic when feasible, quick and runnable without human intervention. Tighten assertions, freeze time/network, seed randomness and isolate files. For nondeterminism, increase the reproduction rate using loops, concurrency and timing windows. If no useful loop is available, report attempts and missing access/artifacts/observation capability; do not guess a patch. Continue independent work.

Reproduce the reported failure, then reduce one input/caller/configuration/data/step at a time and rerun. Keep only necessary factors before proceeding.

## 3. Locate the canonical owner

Trace symptom -> first invalid state -> producer -> violated contract -> root cause. Do not merely change the final error message.

Signals to investigate further: keyword/regex exceptions, local guards or catches, one-off branches, fallbacks, consumer/display patches, reparsing raw text despite upstream typed intent, or artifact/cache patches without producer evidence. A local green result does not establish ownership.

```text
Patch shape: <signal or none>
Canonical owner: <responsible boundary or unknown>
Decision: fix owner | continue investigation | escalate
```

Write 3-5 falsifiable hypotheses in priority order before probing a cause: `If X is the cause, changing Y removes the symptom.` Discard hypotheses without predicted observations; vary one factor per probe. For performance regressions, measure a baseline with timing/profiling/query plans before bisection and repair.

## 4. Classify and assess impact

Use the failure categories from `agent-execution`. Identify callers, consumers, contracts, tests, workflows and cross-repository dependencies. Apply `change-impact` when a shared interface or central workflow changes.

## 5. Repair and protect

Patch the smallest owning boundary without unrelated refactors, upgrades or formatting. Prefer: same reproduction fails before, passes after, remains as regression protection. Use an observable production seam and `test-driven-development`; if a seam cannot expose the defect, report that limitation rather than add a reassuring but ineffective test. When automation is impossible, record the strongest available deterministic verification and why.

Add observations only as needed to distinguish hypotheses. Prefer debugger/REPL, otherwise targeted boundary logs with a unique prefix such as `[DEBUG-a4f2]`. Search for and remove all temporary probes before completion.

## 6. Verify and finish

Run reproduction -> affected tests -> static checks -> integration/build -> required gates. Completion requires owner-level repair, regression protection, applicable successful verification, no temporary probes and no introduced failure. Report unrelated failures separately instead of expanding indefinitely.

## Sources

Feedback loops, minimization, falsifiable hypotheses, observations and redaction adapted from `mattpocock/skills` `diagnosing-bugs` (MIT License, Copyright (c) 2026 Matt Pocock), with unattended evidence reporting instead of mandatory interviews. Ownership signals and decision format adapted from `GanyuanRan/Aegis` `systematic-debugging` (MIT License); no diagnostic-tier or method-package framework is imported.
