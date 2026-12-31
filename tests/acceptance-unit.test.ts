import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { loadRiskPolicy, validateAcceptanceUnit } from "../scripts/check-acceptance-unit.ts";

const policy = loadRiskPolicy();
const valid = {
  schema_version: "1",
  unit_id: "delta.session.persistence",
  repository: "fongap-labs/delta",
  risk_tier: "L2",
  scope: "Desktop session send/receive and reload persistence",
  entrypoint: "node apps/desktop/tests/desktop-runtime.test.mjs",
  preconditions: ["isolated App/Data/Other profile", "no telemetry"],
  steps: ["send message", "reload session", "assert history"],
  paths: {
    normal: "message stored and reloaded",
    cancel: "pending send cancelled without partial write",
    failure: "provider error surfaces without corrupting history",
    exception: "unexpected runtime exit restores prior session",
    persistence: "history survives process restart",
  },
  assertions: [{ name: "history intact", expected: "2 messages after reload" }],
  evidence: [
    { type: "command_output", ref: "artifact://desktop-runtime.log" },
    { type: "structured_report", ref: "artifact://desktop-runtime.json" },
  ],
  timeout_ms: 120000,
  cleanup: "remove temporary profile and child processes in finally",
};

test("risk tiers policy defines L0..L3 and forbidden sole evidence", () => {
  assert.deepEqual(
    (policy.tiers as Array<{ level: string }>).map((tier) => tier.level),
    ["L0", "L1", "L2", "L3"]
  );
  assert.deepEqual(policy.forbidden_sole_evidence, ["compile", "process_start", "agent_self_report"]);
});

test("contract declares required acceptance fields", () => {
  const contract = JSON.parse(readFileSync("contracts/acceptance-unit.json", "utf8")) as {
    required: string[];
    properties: Record<string, unknown>;
  };
  for (const field of Object.keys(valid)) assert.ok(contract.required.includes(field), field);
  const paths = contract.properties.paths as { required: string[] };
  assert.equal(paths.required.length, 5);
});

test("valid acceptance unit passes", () => assert.deepEqual(validateAcceptanceUnit(valid, policy), []));

test("missing path and sole self-report evidence are rejected", () => {
  const errors = validateAcceptanceUnit(
    {
      ...valid,
      paths: { ...valid.paths, persistence: "" },
      evidence: [{ type: "agent_self_report", ref: "agent says ok" }],
    },
    policy
  );
  assert.match(errors.join("\n"), /paths must declare/);
  assert.match(errors.join("\n"), /cannot be the sole evidence/);
});

test("screenshot requires visual acceptance", () => {
  const errors = validateAcceptanceUnit(
    { ...valid, evidence: [{ type: "screenshot", ref: "artifact://ui.png" }] },
    policy
  );
  assert.match(errors.join("\n"), /visual_acceptance/);
});

test("malformed evidence type, extra fields and invalid policy are rejected", () => {
  assert.match(
    validateAcceptanceUnit(
      { ...valid, evidence: [{ type: ["command_output"], ref: "artifact://log" }] },
      policy
    ).join("\n"),
    /evidence must declare/
  );
  assert.match(
    validateAcceptanceUnit({ ...valid, extra: true }, policy).join("\n"),
    /Unexpected field: extra/
  );
  assert.match(
    validateAcceptanceUnit(valid, { ...policy, forbidden_sole_evidence: [] }).join("\n"),
    /risk policy forbidden_sole_evidence is invalid/
  );
});

// A valid plan is not evidence that its assertions ran or its artifact exists.
test("CLI labels structural success without claiming runtime acceptance", () => {
  const dir = mkdtempSync(join(tmpdir(), "acceptance-plan-"));
  try {
    const file = join(dir, "unit.json");
    writeFileSync(file, JSON.stringify({
      ...valid,
      assertions: [{ name: "history", expected: "2 messages", actual: "0 messages" }],
      evidence: [{ type: "structured_report", ref: "artifact://missing" }],
    }));
    const result = spawnSync(process.execPath, ["scripts/check-acceptance-unit.ts", file], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /structure checked/);
    assert.match(result.stdout, /Runtime results were not verified/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
