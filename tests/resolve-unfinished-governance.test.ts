import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { gateContextsForRole, loadGateContract } from "../scripts/governance-gate-contract.ts";
import { branchNameForRole } from "../scripts/branch-publication-policy.ts";
import {
  isUnfinished,
  latestGovernanceStatus,
  targetRunId,
  unfinishedGateContexts,
} from "../scripts/resolve-unfinished-governance.ts";
import { attestFixtureStatuses } from "./attested-status-fixtures.ts";

const control = "fongap-labs/action-worker";
const repository = "fongap/example";
const sha = "a".repeat(40);
const ownRun = "https://github.com/fongap-labs/action-worker/actions/runs/40331028617";
const gateContract = loadGateContract();
const stableContexts = gateContextsForRole(gateContract, "stable");
const developmentContexts = gateContextsForRole(gateContract, "development");

test("the newest PR Governance status decides, and other contexts are ignored", () => {
  const combined = {
    statuses: [
      {
        context: stableContexts.ci_evidence,
        state: "success",
        created_at: "2026-10-26T13:40:00Z",
        target_url: "x",
      },
      {
        context: stableContexts.pr_governance,
        state: "success",
        created_at: "2026-10-26T13:10:00Z",
        target_url: "a",
      },
      {
        context: stableContexts.pr_governance,
        state: "pending",
        created_at: "2026-10-26T13:29:28Z",
        target_url: "b",
      },
    ],
  };
  assert.deepEqual(
    latestGovernanceStatus(
      attestFixtureStatuses(combined, repository, sha),
      repository,
      sha,
      stableContexts.pr_governance
    ),
    { state: "pending", target: "b" }
  );
  assert.equal(latestGovernanceStatus({ statuses: [] }, repository, sha, stableContexts.pr_governance), null);
});

test("dev cleanup also fails an unfinished final merge-validation status", () => {
  assert.deepEqual(unfinishedGateContexts(gateContract, branchNameForRole("development")), [
    developmentContexts.pr_governance,
    developmentContexts.merge_validation,
  ]);
  assert.deepEqual(unfinishedGateContexts(gateContract, branchNameForRole("stable")), [
    stableContexts.pr_governance,
  ]);
  const pending = attestFixtureStatuses(
    {
      statuses: [
        {
          context: developmentContexts.merge_validation,
          state: "pending",
          created_at: "2026-10-26T13:29:28Z",
          target_url: ownRun,
        },
      ],
    },
    repository,
    sha
  );
  assert.deepEqual(latestGovernanceStatus(pending, repository, sha, developmentContexts.merge_validation), {
    state: "pending",
    target: ownRun,
  });
});
test("a status points at a run only when that run is in the control repository", () => {
  assert.equal(
    targetRunId(`https://github.com/${control}/actions/runs/40330992012`, control),
    40330992012
  );
  assert.equal(
    targetRunId("https://github.com/fongap-labs/delta-suite/actions/runs/1", control),
    null
  );
  assert.equal(targetRunId("https://example.test/runs/1", control), null);
});

test("a pending status is unfinished when its own run ended or its named run completed", () => {
  const pending = (target: string) => ({ state: "pending", target });
  // The run that failed before marking its head.
  assert.equal(isUnfinished(pending(ownRun), ownRun, false), true);
  // The intake that queued it has completed, so no run will update it.
  assert.equal(isUnfinished(pending("intake"), ownRun, true), true);
  // Another run is still working on it: leave it alone.
  assert.equal(isUnfinished(pending("intake"), ownRun, false), false);
  // A finished status is never rewritten.
  assert.equal(isUnfinished({ state: "success", target: ownRun }, ownRun, true), false);
  assert.equal(isUnfinished(null, ownRun, true), false);
});

test("unfinished governance passes both required dedicated token variables", async () => {
  const workflow = await readFile(".github/workflows/handle-pr-dispatch.yml", "utf8");
  const cleanup = workflow.split("      - name: Resolve unfinished PR governance")[1];
  assert.ok(cleanup, "cleanup step must exist");
  const env = cleanup.split("        run:")[0] ?? "";
  assert.ok(env.includes("AW_CONTROL_TOKEN: ${{ steps.unfinished_read_app.outputs.token }}"));
  assert.ok(env.includes("AW_STATUS_API_TOKEN: ${{ steps.status_app.outputs.token }}"));
  assert.ok(env.includes("AW_STATUS_KEYRING: ${{ secrets.AW_STATUS_KEYRING }}"));
});
