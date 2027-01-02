---
name: change-impact
description: Identify consumers, compatibility, reversibility and verification for shared changes.
domain: coding
operations: [review, build, deploy]
---

# Assess change impact

Use before changing shared contracts, reusable workflows, central governance, public APIs, configuration schemas or release behavior.

## 1. State the contract

Name the producer, concrete interface/workflow/schema/behavior, consumers and compatibility expectation. Avoid vague labels such as shared code.

## 2. Find consumers

Inspect imports/calls, workflow callers, configuration readers, generated artifacts, release consumers, examples, tests and governed repositories. For Action Worker changes, check repositories that depend on the affected central behavior.

## 3. Classify

Use UNCHANGED, COMPATIBLE, REQUIRES_UPDATE, BREAKING or UNKNOWN for each consumer. Resolve UNKNOWN before editing where feasible. Retain one authoritative implementation with thin consumers; do not copy logic to cure drift.

## 4. Map verification

For each affected contract, identify owner tests, consumer tests and cross-repository/integration evidence. Run broad checks only where impact or project policy requires them.

## 5. Record reversibility and scope

```text
Door: ONE_WAY | TWO_WAY
Blast radius: <short affected-scope description>
```

ONE_WAY means a later commit or rollback cannot restore the previous state, such as data destruction or an externally published artifact. TWO_WAY means prior behavior can be restored. Record the actual irreversible point and evidence required before crossing it; classify the real operation rather than assuming every interface edit is irreversible.

## 6. Completion

Every REQUIRES_UPDATE consumer is updated and verified or excluded with evidence. Record Door and Blast radius. A plan for an unverified consumer is remaining work, not completed migration.

## Sources

Door and Blast radius adapted from `mattpocock/skills` `pr` (MIT License, Copyright (c) 2026 Matt Pocock). Its PR body template is not imported; repository templates remain authoritative.
