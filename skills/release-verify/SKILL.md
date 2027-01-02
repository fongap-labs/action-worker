---
name: release-verify
description: Verify release source, contracts, artifacts, checksums, publication and recovery.
domain: coding
operations: [release]
---

# Verify releases

Use before and after an authorized release.

## 1. Source and contract

Verify source repository, immutable SHA, intended branch/tag relationship and required CI for that exact SHA. Do not publish from an ambiguous moving ref when policy requires immutable identity.

Read the central declaration for release identity, source branch, channel, version and tag; do not infer channels from branch names or default branches. Verify release key, semantic version, tag format, release name/notes, prerelease flag, target repository and license metadata.

## 2. Artifacts

Verify each expected filename exists, nonzero size where applicable, SHA-256 matches the manifest and no unexplained replacement occurred. After upload, reread published metadata, redownload where required, recheck digests and confirm tag/release point to the intended source/version. Upload success alone does not establish integrity.

## 3. Failure and cross-repository boundary

Follow the existing authorized rollback contract for partial state; do not leave apparently valid tags/releases pointing at incomplete artifacts. If recovery cannot execute, report the exact remaining state and blocker without claiming success.

When source and distribution repositories differ, verify both contracts. Source builds and attests provenance; the central publishing authority validates/publishes; distribution must not become the source of program logic. Do not run a production release merely to obtain audit evidence.
