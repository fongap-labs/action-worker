import assert from "node:assert/strict";
import test from "node:test";
import { engineVersion, updatedEnginePolicy } from "../scripts/update-engine-pin.ts";

const policyText = JSON.stringify({
  schema_version: 1,
  name: "aw-engine",
  version: "0.1.0",
  distribution_run_id: 49114529021,
  source_repository: "fongap-labs/action-worker",
  source_workflow: "packaging-native-integration.yml",
  artifact_prefix: "rust-engine-",
});

test("engine version is read from the Cargo manifest", () => {
  assert.equal(engineVersion('[package]\nname = "aw-engine"\nversion = "0.1.0"\n'), "0.1.0");
  assert.throws(() => engineVersion('[package]\nversion = "latest"\n'), /invalid/);
});

test("policy update changes only version and run id", () => {
  const updated = JSON.parse(updatedEnginePolicy(policyText, "49199999999", "0.2.0"));
  assert.equal(updated.distribution_run_id, 49199999999);
  assert.equal(updated.version, "0.2.0");
  assert.equal(updated.source_repository, "fongap-labs/action-worker");
  assert.equal(updated.source_workflow, "packaging-native-integration.yml");
  assert.throws(() => updatedEnginePolicy(policyText, "latest", "0.2.0"), /run id is invalid/);
});
