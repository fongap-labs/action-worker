import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeGroupBootstrapPath } from "../scripts/branch-transfer-protocol.ts";
import { shouldSkipChangelogForAuthorizedMergeGroupBootstrap } from "../scripts/validate-change-record.ts";

const authorizedPromotion = {
  repository: "fongap-labs/plugins",
  isAuthorizedTransfer: true,
  changeType: "chore",
  isBreaking: false,
  changedPaths: [mergeGroupBootstrapPath],
};

test("only the authorized Plugins notification workflow promotion omits CHANGELOG", () => {
  assert.equal(shouldSkipChangelogForAuthorizedMergeGroupBootstrap(authorizedPromotion), true);
  assert.equal(
    shouldSkipChangelogForAuthorizedMergeGroupBootstrap({
      ...authorizedPromotion,
      isAuthorizedTransfer: false,
    }),
    false
  );
  assert.equal(
    shouldSkipChangelogForAuthorizedMergeGroupBootstrap({
      ...authorizedPromotion,
      repository: "fongap-labs/other",
    }),
    false
  );
  assert.equal(
    shouldSkipChangelogForAuthorizedMergeGroupBootstrap({
      ...authorizedPromotion,
      changeType: "fix",
    }),
    false
  );
  assert.equal(
    shouldSkipChangelogForAuthorizedMergeGroupBootstrap({
      ...authorizedPromotion,
      isBreaking: true,
    }),
    false
  );
  assert.equal(
    shouldSkipChangelogForAuthorizedMergeGroupBootstrap({
      ...authorizedPromotion,
      changedPaths: [mergeGroupBootstrapPath, "CHANGELOG.md"],
    }),
    false
  );
  assert.equal(
    shouldSkipChangelogForAuthorizedMergeGroupBootstrap({
      ...authorizedPromotion,
      changedPaths: [".github/workflows/other.yml"],
    }),
    false
  );
});
