---
name: flaky-test-triage
description: Reproduce and classify nondeterministic test failures without hiding required failures.
domain: coding
operations: [ci, task]
---

# Triage flaky tests

Use when the same source sometimes passes and sometimes fails. `ci-diagnose` classifies FLAKY; this skill investigates it.

## 1. Establish nondeterminism

Run the suspect test in isolation 50-100 times and record pass/fail proportions. Consistent failure belongs to `bug-fix`. One pass after a failure does not establish flakiness, and one failure after passes does not establish a regression.

## 2. Classify with evidence

```text
ASYNC_RACE: missing await, unfinished promise, callback ordering
TIME_CLOCK: clock, timezone, daylight saving, incomplete fake clock
SHARED_STATE: static state, module cache, test contamination
RANDOM_SEED: uncontrolled randomness, floating-point drift
FILESYSTEM_STATE: leftover files, working-directory assumptions, collisions
NETWORK_EXTERNAL: live network, DNS timing, third-party availability
RESOURCE_EXHAUSTION: memory, handles, pools, thread limits
ORDER_DEPENDENCY: test order changes the outcome
```

## 3. Increase reproducibility

Vary delays, concurrency/load, seeded randomness, clean/dirty filesystem state and test order. Seek a rate sufficient to debug, not necessarily 100 percent.

## 4. Preserve required coverage

Record reproductions, proportions and suspected cause in the existing incident; do not automatically create an issue. This skill does not authorize quarantine, skipping or disabling a required test. Use only an existing explicitly approved quarantine mechanism with its scope and expiry; otherwise keep the failure visible and report the blocker. Never delete assertions or weaken them to pass.

## 5. Fix and verify

Fix the owner of the race/state defect. Seed randomness at the test boundary, isolate state with setup/teardown, replace live external calls at system boundaries where appropriate, and remove order dependence. Do not add retries to hide the cause.

Run the formerly flaky test 100 times successfully, then reversed order/stress and the affected full test file. Remove any approved quarantine and update the existing incident. Completion requires an identified cause, owner-level fix, successful stress verification and intact assertions.
