---
name: contract-evolution
description: Evolve shared contracts through compatible expansion, verified migration and deprecation.
domain: coding
operations: [task, review]
---

# Evolve contracts

Use for shared contracts, JSON schemas, public APIs, configuration schemas and release behavior. Complete `change-impact` first: identify/classify consumers and record Door/Blast radius. This skill does not replace that analysis.

## 1. Expand compatibly

Prefer optional fields with safe behavior-preserving defaults and new endpoints over changing existing signatures. Verify how old readers handle new fields or enum values; an apparent addition is not proof of compatibility. Narrowing ranges, removing fields or changing types requires a reviewed migration.

## 2. Deprecate deliberately

When an old representation must be removed:

1. Announce deprecation in schema/docs while preserving behavior.
2. Accept/write new and old representations as required by the migration, preferring the new one and warning on old usage.
3. Read the new representation with an explicitly bounded old-format fallback where needed.
4. Remove the old representation only after `change-impact` verifies all consumers migrated.

Keep phases in separately reviewable PRs. Allow enough time for REQUIRES_UPDATE consumers; do not remove support while any required consumer remains unverified. Do not add dual-write/fallback machinery where the actual contract does not need it.

## 3. Verify compatibility

Compare schema with the previous version; classify each difference as compatible addition, breaking narrowing or removal. Run old/new contract tests and affected consumer parsers. Update existing golden schema snapshots only for intended differences. Owner-only tests do not prove consumer compatibility.

## 4. Version and finish

Use the project's declared `schema_version` scheme. Breaking changes require its major-version migration; compatible optional additions may retain the version when policy permits. Record the transition in the authoritative contract history/release documentation under existing changelog rules.

Completion requires impact analysis, classified/verified schema differences, successful old/new tests, verified updates of every required consumer and recorded version migration. A migration plan alone is not completed evolution.
