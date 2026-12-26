import assert from "node:assert/strict";
import test from "node:test";
import {
	isAllowedDeltaMaintenanceChange,
	isDeltaMaintenanceRoot,
	verifyDeltaBaseline,
} from "../scripts/delta-maintenance-ci.ts";

test("Delta maintenance root requires the manifest and no runnable product entrypoint", () => {
	const baseline = [
		".github/execution-manifest.json",
		"README.md",
		"docs/delta/README.md",
	];
	assert.equal(isDeltaMaintenanceRoot(baseline), true);
	assert.equal(isDeltaMaintenanceRoot(["README.md"]), false);
	assert.equal(
		isDeltaMaintenanceRoot([...baseline, "scripts/delta-verify.mjs"]),
		false,
	);
	assert.equal(
		isDeltaMaintenanceRoot([...baseline, "packages/core/index.ts"]),
		false,
	);
	assert.equal(isDeltaMaintenanceRoot([...baseline, "package.json"]), false);
});

test("Delta maintenance changes stay inside static documents and approved maintenance records", () => {
	assert.equal(isAllowedDeltaMaintenanceChange("AGENTS.md", "M"), true);
	assert.equal(
		isAllowedDeltaMaintenanceChange("docs/delta/README.md", "M"),
		true,
	);
	assert.equal(
		isAllowedDeltaMaintenanceChange(
			"evidence/delivery/C1-RULE-INVENTORY.md",
			"A",
		),
		true,
	);
	assert.equal(
		isAllowedDeltaMaintenanceChange("delta-baseline.json", "M"),
		true,
	);
	assert.equal(
		isAllowedDeltaMaintenanceChange(
			"tests/snapshots/session/deepseek-messages-degraded-replay/session.v2.jsonl",
			"M",
		),
		true,
	);
	assert.equal(isAllowedDeltaMaintenanceChange("src/index.ts", "A"), false);
	assert.equal(
		isAllowedDeltaMaintenanceChange(".github/workflows/ci.yml", "M"),
		false,
	);
	assert.equal(
		isAllowedDeltaMaintenanceChange("docs/delta/verify.mjs", "A"),
		false,
	);
	assert.equal(
		isAllowedDeltaMaintenanceChange("upstream.lock.json", "M"),
		false,
	);
	assert.equal(isAllowedDeltaMaintenanceChange("AGENTS.md", "R100"), false);
});

test("Delta maintenance baseline must retain the versioned JSON schema", () => {
	verifyDeltaBaseline(
		JSON.stringify({
			schema_version: 1,
			repository: "https://github.com/fongap-labs/delta",
			branch: "main",
			baseline_sha: "a".repeat(40),
			metrics: { cold_start_ms: null },
		}),
	);
	assert.throws(() => verifyDeltaBaseline("{"), /valid JSON/);
	assert.throws(
		() =>
			verifyDeltaBaseline(
				JSON.stringify({
					schema_version: 1,
					repository: "fongap-labs/delta",
					branch: "main",
					baseline_sha: "not-a-sha",
					metrics: {},
				}),
			),
		/schema is invalid/,
	);
});
