---
name: deploy-verify
description: Verify immutable source, Main Write Guard, environment, health and rollback for deployments.
domain: coding
operations: [deploy]
---

# Verify deployments

Use before and after an authorized deployment. `change-impact` handles impact; this skill handles deployment evidence.

## 1. Source and request

Verify repository, immutable source SHA, successful Main Write Guard and required CI bound to that exact SHA. Merely being on the default branch is insufficient. See `docs/07_MAIN_WRITE_GUARD.md` at its actual repository location.

Verify `.github/deploy.json` or the declared equivalent matches environment, product and trigger. Product manifests must not introduce secret values, runner labels or bypass flags. Follow the declared environment promotion order.

## 2. Execution and health

Run the project deployment script at the verified SHA using the existing authorized path. Check exit status and unintended side effects outside the declared environment. Then run declared health checks, verify expected endpoints and error thresholds. Missing health checks are a finding; script exit zero alone is not healthy deployment evidence.

## 3. Rollback readiness

Before declaring completion, confirm a clear rollback path, access to previous artifacts/commit and an executable documented procedure. Record unavailable rollback as a risk before claiming success.

For partial failure, follow the authorized rollback contract and preserve evidence. Do not leave a partial deployment presented as successful. If rollback cannot safely execute or needs unavailable authority, report the failed deployment and exact blocker immediately; do not conceal failure pending recovery. Record source/script/runner/network/environment as the responsible layer.

## 4. Cross-repository boundary and completion

Verify both source and target contracts. The source provides immutable identity and manifest; only verified source is admitted to the target. The target must not become the source of deployment logic.

Verified completion requires exact-SHA guard/CI, matching manifest/environment, successful script and health checks, known rollback readiness/risk and no unaccounted partial state. This skill does not itself authorize a deployment or rollback.
