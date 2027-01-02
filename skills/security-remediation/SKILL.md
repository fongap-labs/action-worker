---
name: security-remediation
description: Govern security fixes, minimal dependency upgrades, input boundaries and credential exposure response.
domain: coding
operations: [task]
---

# Remediate security findings

Use for security advisories, dependency CVEs, scanner findings and exposed credentials. General defects use `bug-fix`.

## 1. Validate and scope

Confirm advisory source (CVE/GHSA/internal report/Dependabot), affected installed versions and reachability under current configuration. Record unreachable paths and residual risk; absence of a call in one test is not proof of universal non-reachability.

Identify affected versions/environments, public/internal/build-only attack surface, data or credentials at risk and existing mitigations before choosing a remedy.

## 2. Choose the owning remedy

For exposed credentials, revoke/rotate through an authorized interface and repair the exposure path. For injection, validate at input boundaries and apply sink-specific safe handling. For authentication bypass, repair authorization at its owner. For CVEs, choose the smallest verified fixed version; for logic defects, repair the canonical owner. Do not expand attack surface or add unneeded trust boundaries.

## 3. Dependency updates

Prefer the smallest fixed patch/minor change satisfying the advisory. Record why the chosen version is fixed, verify consumers before crossing a major version, check transitive conflicts and regenerate the declared lock files. If the smallest fixed version is unavailable, record the gap and next option's risk.

## 4. Input and output handling

Use typed validation/allowlists, parameterized queries and safe argument APIs. Never concatenate untrusted input into SQL or shell code. Encode output at the rendering boundary and trace all entrances to the vulnerable sink. A payload denylist alone is not a root-cause fix.

## 5. Credential exposure

Promptly revoke/rotate exposed credentials, update consumers, inspect authorized history scans and follow the existing approved history-cleanup procedure where needed. Do not extract secrets, invent rotation success or infer destructive history-rewrite permission. If rotation access is unavailable, report the urgent blocker and continue the independently safe leak-path fix; do not leave the code exposure unfixed solely because revocation is externally blocked. Completion must still disclose unresolved credential exposure.

## 6. Verification and disclosure

Use safe, scoped regression cases at the vulnerable seam, demonstrate pre-fix failure/post-fix success and run affected tests without weakening security assertions. Follow disclosure/embargo policy; use advisory IDs rather than unpublished exploit detail in public PRs/commits/issues.

Completion requires validated scope, owner-level remedy, verified minimal update/input handling, applicable credential revocation, regression protection and compliance with disclosure constraints. Missing rotation is unresolved, not a passed check.
