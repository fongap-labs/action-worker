---
name: ci-diagnose
description: Diagnose CI failures from evidence before changing source, permissions or infrastructure.
domain: coding
operations: [ci]
---

# Diagnose CI

Use when a workflow, job, required check or PR gate fails. A red result is a symptom, not a diagnosis.

## 1. Locate the first failed step

Collect workflow/run/event, repository, base/head/tested SHA, job, first failed step, exit code/API status and relevant sanitized log lines. Understand the first failure before downstream cancellations. Read job logs with existing `actions: read`; missing logs leave the cause unknown. Names alone do not prove a retry is safe. Do not print raw logs or secret values in summaries.

## 2. Classify cause and relationship

```text
transient_network | api_rate_limit | upstream_service | runner
dependency | configuration | permission | credential_missing
source_test | security_gate | stale_task | unknown
```

Also classify causality using `agent-execution`: NEW_FAILURE, EXISTING_FAILURE, ENVIRONMENT, EXTERNAL_DEPENDENCY or FLAKY. Compare the failing path with the diff before changing unrelated source.

## 3. Diagnose the responsible layer

- source_test: reproduce at the narrowest useful seam.
- configuration: verify syntax, events, inputs, expressions and reusable-workflow contracts.
- permission/credential_missing: verify required scope, names and Environment without printing values.
- transient_network/api_rate_limit/upstream_service/runner: require matching log evidence before recovery.
- dependency: identify the exact package/lock error; retry only a proven transient download/service failure.
- security_gate: inspect the rejecting policy and evidence; never retry to evade it.
- stale_task: reread current source identity before dispatch; never reuse stale evidence.
- unknown: inspect available evidence; do not guess a patch or retry strategy.

Do not change application code to compensate for permissions or weaken tests for external failures.

## 4. Recovery boundaries

Automatic retries require an idempotent operation and evidence of transient network failure, rate limiting, upstream 5xx or runner loss. Bound retries, use exponential backoff with jitter, and honor Retry-After/reset times. Stop if the wait exceeds the remaining job budget. Never redispatch a successful non-idempotent operation.

Do not retry unchanged permission, credential, configuration, source/test, persistent dependency, security or unknown failures. A changed observation can justify reevaluation: for exit 75 caused by GitHub's asynchronous merge snapshot, first reread live PR and merge parents and prove they now exactly match current base/head, then rerun only the failed preparation through the existing path. Keep parent validation and original failure records; do not push empty commits or edit metadata to evade identity checks.

## 5. Verify

Reevaluate the narrowest failed layer, then required project gates. Record unresolved external/platform failures separately and continue independent work. A successful rerun does not rewrite the historical result.
