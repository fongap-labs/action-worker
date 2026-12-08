import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveMainAuditRepositories } from "../scripts/audit-main-writes.ts";

const policy = {
  "fongap-labs/action-worker": ["pr", "task"],
  "fongap-labs/ai-gateway": ["pr", "deploy"],
  "fongap-labs/external-vault": ["deploy"],
};

test("unscoped main audit reconciles every repository with PR capability", () => {
  assert.deepEqual(resolveMainAuditRepositories(policy, ""), [
    "fongap-labs/action-worker",
    "fongap-labs/ai-gateway",
  ]);
});

test("explicit main audit scope is limited to a policy-authorized PR repository", () => {
  assert.deepEqual(resolveMainAuditRepositories(policy, " fongap-labs/ai-gateway "), [
    "fongap-labs/ai-gateway",
  ]);
  assert.throws(
    () => resolveMainAuditRepositories(policy, "fongap-labs/external-vault"),
    /not a managed PR repository/
  );
  assert.throws(() => resolveMainAuditRepositories(policy, "external-vault"), /is invalid/);
});
