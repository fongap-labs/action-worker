import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
	isAllowedDeltaMaintenanceChange,
	isDeltaMaintenanceControlAuthorized,
	isDeltaMaintenanceRoot,
	matchesChannelRepair,
	matchesChannelRepairCandidateControl,
	matchesMaintenanceRoot,
	matchesDshProposal,
	matchesVerifierRepair,
	matchesMirrorRepair,
	verifyDeltaBaseline,
	verifyDeltaDshArtifactCorrection,
} from "../scripts/delta-maintenance-ci.ts";

test("Delta channel repair admits only pinned before/after blobs across base revisions", () => {
	const changes = [
		{ status: "M", path: ".github/execution-manifest.json" },
		{ status: "M", path: ".github/dependabot.yml" },
	];
	const baseEntries = [
		"100644 blob e8e260acca0fde9c5a01b8456285bc2fc3e298f9\t.github/execution-manifest.json",
		"100644 blob 52cb5f227b8154dc0c3394c4d8cc5c432c513e0a\t.github/dependabot.yml",
	];
	const headEntries = [
		"100644 blob 3b89571da878bbd35a31f57fb67d1bc70e816a54\t.github/execution-manifest.json",
		"100644 blob a4420a81d8e10c969f4407cbd3785e2b19d7049f\t.github/dependabot.yml",
	];
	assert.equal(matchesChannelRepair(changes, baseEntries, headEntries), true);
	assert.equal(matchesChannelRepair(changes, headEntries, baseEntries), false);
	assert.equal(
		matchesChannelRepair(
			[...changes, { status: "M", path: "README.md" }],
			baseEntries,
			headEntries,
		),
		false,
	);
	assert.equal(
		matchesChannelRepair(
			[{ ...changes[0]!, status: "A" }, changes[1]!],
			baseEntries,
			headEntries,
		),
		false,
	);
	assert.equal(
		matchesChannelRepair([changes[0]!, changes[0]!], baseEntries, headEntries),
		false,
	);
	assert.equal(
		matchesChannelRepair(
			changes,
			baseEntries.map(entry => entry.replace("e8e260", "f8e260")),
			headEntries,
		),
		false,
	);
	assert.equal(
		matchesChannelRepair(
			changes,
			baseEntries,
			headEntries.map(entry => entry.replace("3b89571", "4b89571")),
		),
		false,
	);
});

test("only the exact reviewed Delta PR may pin maintenance control to its head", () => {
	const head = "c241fa150a276d32dea0a9d97c83d179446d07c8";
	const changes = [
		{path: ".github/execution-manifest.json", status: "M"},
		{path: ".github/dependabot.yml", status: "M"},
	];
	const baseEntries = [
		"100644 blob e8e260acca0fde9c5a01b8456285bc2fc3e298f9\t.github/execution-manifest.json",
		"100644 blob 52cb5f227b8154dc0c3394c4d8cc5c432c513e0a\t.github/dependabot.yml",
	];
	const headEntries = [
		"100644 blob 3b89571da878bbd35a31f57fb67d1bc70e816a54\t.github/execution-manifest.json",
		"100644 blob a4420a81d8e10c969f4407cbd3785e2b19d7049f\t.github/dependabot.yml",
	];
	const matchesCandidate = (
		repository = "fongap-labs/delta",
		prNumber = "555",
		controlSha = head,
		candidateHead = head,
		changedFiles = changes,
		before = baseEntries,
		after = headEntries,
	) =>
		matchesChannelRepairCandidateControl(
			repository,
			prNumber,
			controlSha,
			candidateHead,
			changedFiles,
			before,
			after,
		);
	assert.equal(matchesCandidate(), true);
	assert.equal(matchesCandidate("fongap-labs/other"), false);
	assert.equal(matchesCandidate("fongap-labs/delta", "556"), false);
	assert.equal(matchesCandidate("fongap-labs/delta", "555", "a".repeat(40)), false);
	assert.equal(matchesCandidate("fongap-labs/delta", "555", head, "b".repeat(40)), false);
	assert.equal(matchesCandidate("fongap-labs/delta", "555", "b".repeat(40), "b".repeat(40)), false);
	assert.equal(
		matchesCandidate("fongap-labs/delta", "555", head, head, [
			...changes,
			{ path: "src/index.ts", status: "A" },
		]),
		false,
	);
	assert.equal(
		matchesCandidate("fongap-labs/delta", "555", head, head, changes, headEntries, baseEntries),
		false,
	);
	assert.equal(
		matchesCandidate(
			"fongap-labs/delta",
			"555",
			head,
			head,
			changes,
			baseEntries,
			headEntries.map(entry => entry.replace("3b89571", "4b89571")),
		),
		false,
	);
});

test("Delta channel repair requires the exact PR head control in the real authorization branch", () => {
	const base = "d".repeat(40);
	const head = "c241fa150a276d32dea0a9d97c83d179446d07c8";
	const changes = [
		{ path: ".github/execution-manifest.json", status: "M" },
		{ path: ".github/dependabot.yml", status: "M" },
	];
	const baseEntries = [
		"100644 blob e8e260acca0fde9c5a01b8456285bc2fc3e298f9\t.github/execution-manifest.json",
		"100644 blob 52cb5f227b8154dc0c3394c4d8cc5c432c513e0a\t.github/dependabot.yml",
	];
	const headEntries = [
		"100644 blob 3b89571da878bbd35a31f57fb67d1bc70e816a54\t.github/execution-manifest.json",
		"100644 blob a4420a81d8e10c969f4407cbd3785e2b19d7049f\t.github/dependabot.yml",
	];
	const authorize = (
		prNumber: string,
		controlSha: string,
		repairChanges = changes,
		before = baseEntries,
		after = headEntries,
	) =>
		isDeltaMaintenanceControlAuthorized(
			"fongap-labs/delta",
			prNumber,
			controlSha,
			base,
			head,
			repairChanges,
			before,
			after,
		);

	assert.equal(authorize("555", head), true);
	assert.equal(authorize("555", base), false);
	assert.equal(authorize("556", base), false);
	assert.equal(authorize("0", head), false);
	assert.equal(
		authorize(
			"555",
			base,
			changes,
			baseEntries,
			headEntries.map(entry => entry.replace("3b89571", "4b89571")),
		),
		false,
	);
	assert.equal(
		isDeltaMaintenanceControlAuthorized(
			"fongap-labs/delta",
			"556",
			base,
			base,
			head,
			[{ path: "README.md", status: "M" }],
			[],
			[],
		),
		true,
	);
	assert.equal(
		isDeltaMaintenanceControlAuthorized(
			"fongap-labs/delta",
			"0",
			head,
			base,
			head,
			[{ path: "README.md", status: "M" }],
			[],
			[],
		),
		true,
	);
});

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
	assert.equal(isAllowedDeltaMaintenanceChange("docs/assets/architecture.svg", "A"), true);
	assert.equal(isAllowedDeltaMaintenanceChange("docs/assets/architecture.svg", "M"), true);
	assert.equal(isAllowedDeltaMaintenanceChange("docs/assets/architecture.svg", "D"), false);
	assert.equal(isAllowedDeltaMaintenanceChange("docs/assets/unreviewed.svg", "A"), false);
	assert.equal(isAllowedDeltaMaintenanceChange("src/architecture.svg", "A"), false);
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

test("maintenance root requires a single pinned history and matching tree", () => {
	const root = "2f269afdd6ba920e8d19afb877c99229c8f3b105";
	const tree = "cf5b5eba671c7758a11afcbb323274c608da3224";
	assert.equal(matchesMaintenanceRoot(root, tree), true);
	assert.equal(matchesMaintenanceRoot(root, "0".repeat(40)), false);
	assert.equal(matchesMaintenanceRoot("0".repeat(40), tree), false);
	assert.equal(matchesMaintenanceRoot(root + "\n" + root, tree), false);
});

test("only the pinned regular DSH lock transition is eligible for static review", () => {
	const before =
		"100644 blob 8a9800371a59aab07cb5923ef78744c71f0e9d89\tengine/lock.json";
	const after =
		"100644 blob f680d6fc3dd7ae55f376e8baf39783a2efb6c6d0\tengine/lock.json";
	assert.equal(matchesDshProposal(before, after), true);
	assert.equal(matchesDshProposal(after, before), false);
	assert.equal(
		matchesDshProposal(before, after.replace("100644", "120000")),
		false,
	);
	assert.equal(
		matchesDshProposal(before, after.replace("f680", "f681")),
		false,
	);
	assert.equal(isAllowedDeltaMaintenanceChange("engine/lock.json", "M"), false);
});

test("mirror maintenance admits only reviewed four regular blobs at exact base", () => {
  const base = "f3cc2970d73914061c9d3ef58294707fd2e7550f";
  const changes = [{"path":".github/workflows/dsh-engine-mirror.yml","status":"M"},{"path":"engine/mirror/dsh-engine-mirror.mjs","status":"A"},{"path":"engine/mirror/dsh-engine-mirror.spec.mjs","status":"A"},{"path":"engine/mirror/dsh-mirror-app-identity.mjs","status":"A"}];
  const entries = ["100644 blob 71ccc52bba4969a6e0b876d97dfae5e9571c9b41\t.github/workflows/dsh-engine-mirror.yml","100644 blob 53e11f8f9d8cb29a57b396e70d11052eda2f7d2f\tengine/mirror/dsh-engine-mirror.mjs","100644 blob ec8516d4e8ed5d9b903914c02a7871893b4dafce\tengine/mirror/dsh-engine-mirror.spec.mjs","100644 blob 8f4ff2ce289f040c5368635c46ba49b60f4c6028\tengine/mirror/dsh-mirror-app-identity.mjs"];
  assert.equal(matchesMirrorRepair(base, changes, entries), true);
  assert.equal(matchesMirrorRepair("a".repeat(40), changes, entries), false);
  assert.equal(matchesMirrorRepair(base, [...changes, {status:"A",path:"engine/lock.json"}], entries), false);
  assert.equal(matchesMirrorRepair(base, changes, entries.map((entry,index) => index ? entry : entry.replace("100644","120000"))), false);
  assert.equal(matchesMirrorRepair(base, changes, entries.map((entry,index) => index ? entry : entry.replace("71ccc", "81ccc"))), false);
  assert.equal(isAllowedDeltaMaintenanceChange("engine/mirror/other.mjs","A"), false);
  assert.equal(isDeltaMaintenanceRoot([".github/execution-manifest.json", ...changes.map(item=>item.path)]), true);
});

test("same-release DSH digest correction requires the official npm artifact", async () => {
	const version = "0.4.0-rc.1";
	const commit = "a".repeat(40);
	const lock = (digest: string, engineVersion = version, commitSha = commit) =>
		JSON.stringify({
			schema_version: 1,
			engine: {
				repository: "https://github.com/deepseek-ai/deepseek-harness",
				ref: `dsh-v${engineVersion}`,
				version: engineVersion,
				commit: commitSha,
			},
			source: { mode: "fixed-commit", tarball_integrity: digest },
		});
	const base = lock(`sha256:${"d".repeat(64)}`);
	const bytes = "official delta correction fixture";
	const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
	const candidate = lock(digest);
	const fetchArtifact = (payload: string): typeof fetch => {
		const integrity = `sha512-${createHash("sha512").update(payload).digest("base64")}`;
		const tarball = `https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-${version}.tgz`;
		const meta = { name: "@deepseek-ai/dsh", version, dist: { tarball, integrity } };
		return (async (url: string | URL | Request) =>
			String(url).endsWith(".tgz") ? new Response(payload) : Response.json(meta)) as typeof fetch;
	};
	assert.equal(await verifyDeltaDshArtifactCorrection(base, candidate, fetchArtifact(bytes)), true);
	await assert.rejects(
		verifyDeltaDshArtifactCorrection(base, candidate, fetchArtifact("tampered bytes")),
		/does not match the official verified tarball digest/,
	);
	assert.equal(
		await verifyDeltaDshArtifactCorrection(base, lock(digest, "0.4.0", "b".repeat(40)), fetchArtifact(bytes)),
		false,
	);
});

test("DSH verifier maintenance accepts only exact reviewed three blobs", () => {
  const base = "2a2eacde058b31fb64c2c2402890912b53c490ac";
  const changes = [{"status":"M","path":".github/workflows/dsh-upstream-validation.yml"},{"status":"A","path":"engine/validation/dsh-candidate-report.mjs"},{"status":"A","path":"engine/validation/dsh-candidate-report.spec.mjs"}];
  const entries = ["100644 blob 3f6bab47c50d796b976a1645ed0255ad585cdefc\t.github/workflows/dsh-upstream-validation.yml","100644 blob 66d557e06767e3540feacb6c8cd2b707b40eb50f\tengine/validation/dsh-candidate-report.mjs","100644 blob ced4ae219d0b73e26f0344c45cbfbf8903a3cbdf\tengine/validation/dsh-candidate-report.spec.mjs"];
  assert.equal(matchesVerifierRepair(base,changes,entries),true);
  assert.equal(matchesVerifierRepair("a".repeat(40),changes,entries),false);
  assert.equal(matchesVerifierRepair(base,[...changes,{status:"M",path:"engine/lock.json"}],entries),false);
  assert.equal(matchesVerifierRepair(base,changes,entries.map((entry,index)=>index?entry:entry.replace("100644","120000"))),false);
  assert.equal(isAllowedDeltaMaintenanceChange("engine/validation/other.mjs","A"),false);
});
