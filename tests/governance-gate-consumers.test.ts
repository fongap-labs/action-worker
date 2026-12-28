import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  defaultBranch,
  governedBranches,
  isDefaultBranch,
} from "../scripts/branch-publication-policy.ts";
import {
  gateContextsForBranch,
  gateRoles,
  loadGateContract,
  requiredGateContexts,
} from "../scripts/governance-gate-contract.ts";
import { CliError } from "../scripts/runtime-command.ts";
import { notificationStatusContext, resolveStatusContext } from "../scripts/set-pr-status.ts";

test("PR gate consumers read display names from the declared contract", () => {
  const contract = loadGateContract();
  const contexts = [
    ...new Set(
      governedBranches().flatMap((record) =>
        requiredGateContexts(contract, record.repository, record.branch)
      )
    ),
  ];
  assert.ok(contexts.length > 0);
  for (const file of [
    "scripts/set-pr-status.ts",
    "scripts/auto-merge-pr.ts",
    ".github/workflows/handle-pr-dispatch.yml",
  ]) {
    const source = readFileSync(file, "utf8");
    for (const context of contexts) {
      assert.equal(
        source.includes(`"${context}"`),
        false,
        `${file} embeds a configured status context`
      );
    }
  }
});

test("each gate role resolves through the branch record of its own branch", () => {
  const contract = loadGateContract();
  for (const record of governedBranches()) {
    const contexts = gateContextsForBranch(contract, record.repository, record.branch);
    const defaultContexts = gateContextsForBranch(
      contract,
      record.repository,
      defaultBranch(record.repository)
    );
    for (const role of gateRoles) {
      assert.equal(
        resolveStatusContext(contract, record.repository, record.branch, role),
        contexts[role]
      );
      // A default-branch context requested for a non-default branch is
      // re-resolved by role instead of being written verbatim there.
      assert.equal(
        resolveStatusContext(
          contract,
          record.repository,
          record.branch,
          role,
          defaultContexts[role]
        ),
        contexts[role]
      );
    }
    if (!isDefaultBranch(record.repository, record.branch)) {
      assert.throws(
        () =>
          resolveStatusContext(
            contract,
            record.repository,
            record.branch,
            "pr_governance",
            "Tool Specific Status"
          ),
        CliError
      );
    } else {
      assert.equal(
        resolveStatusContext(
          contract,
          record.repository,
          record.branch,
          "pr_governance",
          "Tool Specific Status"
        ),
        "Tool Specific Status"
      );
    }
  }
});

test("legacy notification alias cannot replace the authoritative scoped verdict", () => {
  const c = loadGateContract();
  const repo = "fongap-labs/delta";
  const branch = defaultBranch(repo);
  const generic = gateContextsForBranch(
    c,
    "fongap-labs/action-worker",
    defaultBranch("fongap-labs/action-worker"),
  ).pr_governance;
  const required = gateContextsForBranch(c, repo, branch).pr_governance;
  assert.notEqual(generic, required);
  assert.equal(
    resolveStatusContext(c, repo, branch, "pr_governance", generic),
    required,
  );
  assert.equal(notificationStatusContext(c, repo, branch, generic), generic);
  assert.equal(notificationStatusContext(c, repo, branch, required), undefined);
  assert.throws(
    () => notificationStatusContext(c, repo, branch, "unrecognized"),
    CliError,
  );
  assert.throws(
    () =>
      notificationStatusContext(
        c,
        repo,
        branch,
        gateContextsForBranch(c, repo, branch).merge_validation,
      ),
    CliError,
  );
  const other = "fongap-labs/action-worker";
  assert.equal(
    notificationStatusContext(c, other, defaultBranch(other), generic),
    undefined,
  );
  for (const rec of governedBranches().filter((r) => !r.isDefault)) {
    assert.throws(
      () => notificationStatusContext(c, rec.repository, rec.branch, generic),
      CliError,
    );
  }
});
