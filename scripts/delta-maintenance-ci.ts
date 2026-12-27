import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	deltaCleanRootSha,
	deltaCleanRootTreeSha,
} from "./delta-clean-root.ts";
import { CliError, handleError, isMain, runText } from "./runtime-command.ts";
import { architectureSvg, screenChangedFiles } from "./fast-screen-target.ts";
import { parseDshArtifactCorrection, verifyDshArtifactCorrection } from "./dsh-promotion-gate.ts";

const repository = "fongap-labs/delta";
const shaPattern = /^[0-9a-f]{40}$/;
// The reset snapshot contains maintenance records. It must never qualify
// for the separate empty-repository bootstrap exception.
const maintenanceRoots = new Map([
	[deltaCleanRootSha, deltaCleanRootTreeSha],
	[
		"2f269afdd6ba920e8d19afb877c99229c8f3b105",
		"cf5b5eba671c7758a11afcbb323274c608da3224",
	],
]);

export function matchesMaintenanceRoot(root: string, tree: string): boolean {
	return maintenanceRoots.get(root) === tree;
}

// Pin both regular-file blobs for the DSH 0.3.0-rc.5 -> 0.4.0-rc.1
// proposal. Static review does not attest upstream compatibility.
const engineLock = "engine/lock.json";
export function matchesDshProposal(before: string, after: string): boolean {
	return (
		before ===
			`100644 blob 8a9800371a59aab07cb5923ef78744c71f0e9d89\t${engineLock}` &&
		after ===
			`100644 blob f680d6fc3dd7ae55f376e8baf39783a2efb6c6d0\t${engineLock}`
	);
}


// Transitional admission for the exact reviewed mirror-only repair, never product CI.
const mirrorRepairBase = "f3cc2970d73914061c9d3ef58294707fd2e7550f";
const mirrorRepairBlobs = new Map([
  [".github/workflows/dsh-engine-mirror.yml", "71ccc52bba4969a6e0b876d97dfae5e9571c9b41"],
  ["engine/mirror/dsh-engine-mirror.mjs", "53e11f8f9d8cb29a57b396e70d11052eda2f7d2f"],
  ["engine/mirror/dsh-engine-mirror.spec.mjs", "ec8516d4e8ed5d9b903914c02a7871893b4dafce"],
  ["engine/mirror/dsh-mirror-app-identity.mjs", "8f4ff2ce289f040c5368635c46ba49b60f4c6028"],
]);
export function matchesMirrorRepair(
  base: string,
  changes: readonly {status: string; path: string}[],
  entries: readonly string[],
): boolean {
  return base === mirrorRepairBase && changes.length === mirrorRepairBlobs.size &&
    new Set(changes.map(item => item.path)).size === mirrorRepairBlobs.size &&
    changes.every(({status,path}) => mirrorRepairBlobs.has(path) &&
      status === (path.startsWith(".github/") ? "M" : "A")) &&
    entries.length === mirrorRepairBlobs.size &&
    [...mirrorRepairBlobs].every(([path,sha]) => entries.includes(`100644 blob ${sha}\t${path}`));
}


// Exact independent validation repair for the zero-product maintenance tree.
const verifierRepairBase = "2a2eacde058b31fb64c2c2402890912b53c490ac";
const verifierRepairBlobs = new Map([
  [".github/workflows/dsh-upstream-validation.yml", "3f6bab47c50d796b976a1645ed0255ad585cdefc"],
  ["engine/validation/dsh-candidate-report.mjs", "66d557e06767e3540feacb6c8cd2b707b40eb50f"],
  ["engine/validation/dsh-candidate-report.spec.mjs", "ced4ae219d0b73e26f0344c45cbfbf8903a3cbdf"],
]);
export function matchesVerifierRepair(
  base: string,
  changes: readonly {status: string; path: string}[],
  entries: readonly string[],
): boolean {
  return base === verifierRepairBase && changes.length === verifierRepairBlobs.size &&
    new Set(changes.map(item => item.path)).size === verifierRepairBlobs.size &&
    changes.every(({status,path}) => verifierRepairBlobs.has(path) &&
      status === (path.startsWith(".github/") ? "M" : "A")) &&
    entries.length === verifierRepairBlobs.size &&
    [...verifierRepairBlobs].every(([path,sha]) => entries.includes(`100644 blob ${sha}\t${path}`));
}

// Exact transitional admission for the reviewed Delta CI channel repair.
// The base may advance, but both sides of each reviewed blob transition stay pinned.
// Shared with the Rust compatibility inventory, inside the fingerprinted engine tree.
// This remains the exact existing #555 approval, not a product CI exemption.
const channelRepairPolicy = JSON.parse(readFileSync(
  new URL("../rust-engine/src/delta-maintenance-channel.json", import.meta.url),
  "utf8",
)) as {
  repository: string;
  pr_number: string;
  candidate_head: string;
  blobs: Record<string, [string, string]>;
};
const channelRepairPrNumber = channelRepairPolicy.pr_number;
const channelRepairHead = channelRepairPolicy.candidate_head;
const channelRepairBlobs = new Map(Object.entries(channelRepairPolicy.blobs));
export function matchesChannelRepair(
  changes: readonly {status: string; path: string}[],
  baseEntries: readonly string[],
  headEntries: readonly string[],
): boolean {
  return changes.length === channelRepairBlobs.size &&
    new Set(changes.map(item => item.path)).size === channelRepairBlobs.size &&
    changes.every(({status, path}) => status === "M" && channelRepairBlobs.has(path)) &&
    baseEntries.length === channelRepairBlobs.size &&
    headEntries.length === channelRepairBlobs.size &&
    [...channelRepairBlobs].every(([path, [before, after]]) =>
      baseEntries.includes(`100644 blob ${before}\t${path}`) &&
      headEntries.includes(`100644 blob ${after}\t${path}`));
}

export function matchesChannelRepairCandidateControl(
	repository: string,
	prNumber: string,
	controlSha: string,
  head: string,
  changes: readonly {status: string; path: string}[],
  baseEntries: readonly string[],
  headEntries: readonly string[],
): boolean {
	return repository === channelRepairPolicy.repository &&
		prNumber === channelRepairPrNumber &&
		head === channelRepairHead &&
		controlSha === head &&
		matchesChannelRepair(changes, baseEntries, headEntries);
}

export function isDeltaMaintenanceControlAuthorized(
	repository: string,
	prNumber: string,
	controlSha: string,
	baseSha: string,
	headSha: string,
	changes: readonly { status: string; path: string }[],
	baseEntries: readonly string[],
	headEntries: readonly string[],
): boolean {
	const isChannelRepairChangeSet =
		changes.length === channelRepairBlobs.size &&
		changes.every(({ path }) => channelRepairBlobs.has(path));
	if (isChannelRepairChangeSet) {
		return matchesChannelRepairCandidateControl(
			repository,
			prNumber,
			controlSha,
			headSha,
			changes,
			baseEntries,
			headEntries,
		);
	}
	return controlSha === (prNumber === "0" ? headSha : baseSha);
}

const documentRoots = ["docs/", "evidence/"];
const rootDocuments = new Set([
	"AGENTS.md",
	"AGENT_CONTEXT.md",
	"CHANGELOG.md",
	"CLAUDE.md",
	"LICENSE",
	"README.md",
	"SECURITY.md",
	"THIRD_PARTY_NOTICES.md",
]);
const trustedBridgePath = ".github/workflows/notify-action-worker.yml";
const clearedSnapshotPath =
	"tests/snapshots/session/deepseek-messages-degraded-replay/session.v2.jsonl";

export type DeltaMaintenanceContext = {
	repository: string;
	isPrivate: string;
	prNumber: string;
	base: string;
	head: string;
	shard: string;
};

export function isDeltaMaintenanceRoot(files: readonly string[]): boolean {
	return (
		files.includes(".github/execution-manifest.json") &&
		!files.includes("package.json") &&
		!files.includes("scripts/delta-verify.mjs") &&
		!files.some((path) => /^(apps|packages|plugins|src|scripts)\//.test(path))
	);
}

export function isAllowedDeltaMaintenanceChange(
	path: string,
	status: string,
): boolean {
	if (status !== "A" && status !== "M" && status !== "D") return false;
	if (rootDocuments.has(path)) return true;
	if (path === architectureSvg) return status === "A" || status === "M";
	if (documentRoots.some((prefix) => path.startsWith(prefix))) {
		return /\.md$|\.json$/.test(path);
	}
	if (path === "delta-baseline.json") return status !== "D";
	if (path === clearedSnapshotPath) return status === "D" || status === "M";
	return path === trustedBridgePath && status !== "D";
}

export function verifyDeltaBaseline(raw: string): void {
	let value: unknown;
	try {
		value = JSON.parse(raw) as unknown;
	} catch {
		throw new CliError("Delta maintenance baseline must be valid JSON.", 65);
	}
	if (
		value === null ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		(value as Record<string, unknown>).schema_version !== 1 ||
		typeof (value as Record<string, unknown>).repository !== "string" ||
		typeof (value as Record<string, unknown>).branch !== "string" ||
		typeof (value as Record<string, unknown>).baseline_sha !== "string" ||
		!shaPattern.test(
			(value as Record<string, unknown>).baseline_sha as string,
		) ||
		(value as Record<string, unknown>).metrics === null ||
		typeof (value as Record<string, unknown>).metrics !== "object" ||
		Array.isArray((value as Record<string, unknown>).metrics)
	) {
		throw new CliError("Delta maintenance baseline schema is invalid.", 65);
	}
}

function parseNameStatus(raw: string): Array<{ status: string; path: string }> {
	if (raw !== "" && !raw.endsWith("\0")) {
		throw new CliError("Delta maintenance Git diff is incomplete.", 65);
	}
	const fields = raw === "" ? [] : raw.slice(0, -1).split("\0");
	if (fields.length % 2 !== 0)
		throw new CliError("Delta maintenance Git diff is malformed.", 65);
	const changes: Array<{ status: string; path: string }> = [];
	for (let index = 0; index < fields.length; index += 2) {
		changes.push({
			status: fields[index] ?? "",
			path: fields[index + 1] ?? "",
		});
	}
	return changes;
}

export async function verifyDeltaDshArtifactCorrection(
	baseLock: string,
	candidateLock: string,
	fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
	const correction = parseDshArtifactCorrection(baseLock, candidateLock);
	if (correction === null) return false;
	await verifyDshArtifactCorrection(correction, fetchImpl);
	return true;
}

async function git(cwd: string, args: string[]): Promise<string> {
	return runText("git", args, { cwd });
}

/**
 * The zero-inheritance root has no runnable product CI entrypoint. This gate
 * checks only tightly scoped maintenance changes and labels the result as such.
 * It never substitutes for product, release, or Windows acceptance.
 */
export async function verifyDeltaMaintenanceCi(
	targetRoot: string,
	controlRoot: string,
	context: DeltaMaintenanceContext,
): Promise<boolean> {
	if (
		context.repository !== repository ||
		context.isPrivate !== "false" ||
		!/^(0|[1-9][0-9]*)$/.test(context.prNumber) ||
		!shaPattern.test(context.base) ||
		!shaPattern.test(context.head) ||
		(context.prNumber !== "0" && context.base === context.head) ||
		context.shard !== "all"
	) {
		return false;
	}
	const filesRaw = await git(targetRoot, [
		"ls-tree",
		"-r",
		"--name-only",
		context.head,
	]);
	const files = filesRaw.trim().split(/\r?\n/).filter(Boolean);
	if (!isDeltaMaintenanceRoot(files)) return false;

	const rawChanges = await git(targetRoot, [
		"diff",
		"--no-ext-diff",
		"--no-textconv",
		"--no-renames",
		"--name-status",
		"-z",
		context.base,
		context.head,
		"--",
	]);
	const changes = parseNameStatus(rawChanges);
	const isChannelRepairChangeSet =
		changes.length === channelRepairBlobs.size &&
		changes.every(({ path }) => channelRepairBlobs.has(path));
	const channelRepairEntries = isChannelRepairChangeSet
		? {
				base: (await Promise.all([...channelRepairBlobs.keys()].map(path =>
					git(targetRoot, ["ls-tree", context.base, "--", path]),
				))).map(item => item.trim()).filter(Boolean),
				head: (await Promise.all([...channelRepairBlobs.keys()].map(path =>
					git(targetRoot, ["ls-tree", context.head, "--", path]),
				))).map(item => item.trim()).filter(Boolean),
			}
		: {base: [], head: []};
	const channelRepairAuthorized = matchesChannelRepair(
		changes,
		channelRepairEntries.base,
		channelRepairEntries.head,
	);

	const controlSha = (await git(controlRoot, ["rev-parse", "HEAD"])).trim();
	if (
		!isDeltaMaintenanceControlAuthorized(
			context.repository,
			context.prNumber,
			controlSha,
			context.base,
			context.head,
			changes,
			channelRepairEntries.base,
			channelRepairEntries.head,
		)
	) {
		throw new CliError("Delta maintenance control checkout is not pinned.", 65);
	}
	const root = await git(targetRoot, [
		"rev-list",
		"--max-parents=0",
		context.base,
	]);
	if (
		!maintenanceRoots.has(root) ||
		!matchesMaintenanceRoot(
			root,
			await git(targetRoot, ["rev-parse", `${root}^{tree}`]),
		)
	) {
		throw new CliError(
			"Delta clean-root trust anchor tree does not match.",
			65,
		);
	}
	const ancestry: Array<[string, string]> = [
		[root, context.base],
		[context.base, context.head],
	];
	for (const [ancestor, descendant] of ancestry) {
		try {
			await git(targetRoot, [
				"merge-base",
				"--is-ancestor",
				ancestor,
				descendant,
			]);
		} catch {
			throw new CliError(
				"Delta maintenance history does not descend from the trusted clean root.",
				65,
			);
		}
	}
	const lockOnly =
		changes.length === 1 &&
		changes[0]?.path === engineLock &&
		changes[0].status === "M";
	const mirrorOnly = changes.length === mirrorRepairBlobs.size &&
		changes.every(({ path }) => mirrorRepairBlobs.has(path));
	if (mirrorOnly) {
		const entries = await Promise.all([...mirrorRepairBlobs.keys()].map(path =>
			git(targetRoot, ["ls-tree", context.head, "--", path])));
		if (!matchesMirrorRepair(context.base, changes, entries)) {
			throw new CliError("Unapproved Delta mirror-only repair identity.", 65);
		}
		const result = await runText(process.execPath, ["--test", "--test-reporter=tap", "engine/mirror/dsh-engine-mirror.spec.mjs"], {
			cwd: targetRoot,
			env: {PATH: process.env.PATH, Path: process.env.Path, SystemRoot: process.env.SystemRoot,
				SYSTEMROOT: process.env.SYSTEMROOT, TEMP: process.env.TEMP, TMP: process.env.TMP,
				TMPDIR: process.env.TMPDIR, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
				COMSPEC: process.env.COMSPEC, GIT_TERMINAL_PROMPT: "0"},
			timeoutMs: 120000,
			maxBuffer: 1024 * 1024,
		});
		if (!/^# pass 7$/m.test(result) || !/^# fail 0$/m.test(result)) {
			throw new CliError("Delta mirror-only fixture test summary is incomplete.", 65);
		}
		console.log("Delta exact mirror maintenance verified: seven mirror fixture tests passed; product and release tests did not run.");
		return true;
	} else if (changes.length === verifierRepairBlobs.size && changes.every(({path}) => verifierRepairBlobs.has(path))) {
		const entries = await Promise.all([...verifierRepairBlobs.keys()].map(path => git(targetRoot, ["ls-tree", context.head, "--", path])));
		if (!matchesVerifierRepair(context.base, changes, entries)) throw new CliError("Unapproved DSH verifier repair identity.", 65);
		const result = await runText(process.execPath, ["--test", "--test-reporter=tap", "engine/validation/dsh-candidate-report.spec.mjs"], {
			cwd: targetRoot,
			env: {PATH: process.env.PATH, Path: process.env.Path, SystemRoot: process.env.SystemRoot,
				SYSTEMROOT: process.env.SYSTEMROOT, TEMP: process.env.TEMP, TMP: process.env.TMP,
				TMPDIR: process.env.TMPDIR, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
				COMSPEC: process.env.COMSPEC, GIT_TERMINAL_PROMPT: "0"},
			timeoutMs: 120000, maxBuffer: 1024 * 1024,
		});
		if (!/^# pass 3$/m.test(result) || !/^# fail 0$/m.test(result)) throw new CliError("DSH verifier fixture test summary incomplete.", 65);
		console.log("Delta exact DSH verifier maintenance verified: three tests passed; runtime and product acceptance did not run.");
		return true;
	} else if (lockOnly) {
		const lockAt = (sha: string) => git(targetRoot, ["show", `${sha}:${engineLock}`]);
		if (await verifyDeltaDshArtifactCorrection(await lockAt(context.base), await lockAt(context.head))) {
			console.log("Delta exact DSH artifact digest correction verified against the official npm tarball; no upgrade or product acceptance is implied.");
			return true;
		}
		if (context.prNumber !== "0") throw new CliError("DSH lock changes require product acceptance; zero-product maintenance cannot approve upgrades.", 65);
		const entry = (sha: string) =>
			git(targetRoot, ["ls-tree", sha, "--", engineLock]);
		if (
			!matchesDshProposal(await entry(context.base), await entry(context.head))
		) {
			throw new CliError("Unapproved Delta engine lock transition.", 65);
		}
	} else if (isChannelRepairChangeSet) {
		if (!channelRepairAuthorized) {
			throw new CliError("Unapproved Delta channel repair identity.", 65);
		}
		console.log("Delta exact channel repair verified: static allowlist only; product and release tests did not run.");
		return true;
	} else if (
		(changes.length === 0 && context.prNumber !== "0") ||
		changes.some(
			({ status, path }) => !isAllowedDeltaMaintenanceChange(path, status),
		)
	) {
		throw new CliError(
			"Delta maintenance change includes files outside the static-check allowlist.",
			65,
		);
	}
	// If a broader validation tier invokes this maintenance route, use the
	// same passive SVG checker as the security screen; do not bypass it.
	if (changes.some(({ path }) => path === architectureSvg)) {
		const entry = await git(targetRoot, ["ls-tree", context.head, "--", architectureSvg]);
		if (!/^100644 blob [0-9a-f]{40}\t/.test(entry)) {
			throw new CliError("Delta architecture SVG is not a regular document blob.", 65);
		}
		const screened = screenChangedFiles(targetRoot, context.base, context.head, [architectureSvg]);
		if (screened.checked !== 1 || screened.deferred !== 0 || screened.failures.length !== 0) {
			throw new CliError("Delta architecture SVG failed passive document validation.", 65);
		}
	}
	const workerRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	if (changes.some(({ path }) => path === trustedBridgePath)) {
		const trusted = readFileSync(
			join(workerRoot, "templates/bridge/notify-action-worker.yml"),
		);
		const expected = createHash("sha1")
			.update(`blob ${trusted.length}\0`)
			.update(trusted)
			.digest("hex");
		const actual = await git(targetRoot, [
			"rev-parse",
			`${context.head}:${trustedBridgePath}`,
		]);
		if (actual.trim() !== expected) {
			throw new CliError(
				"Delta maintenance bridge differs from the centrally approved template.",
				65,
			);
		}
	}
	if (files.includes("delta-baseline.json")) {
		verifyDeltaBaseline(
			await git(targetRoot, ["show", `${context.head}:delta-baseline.json`]),
		);
	}
	if (changes.some(({ path }) => path === clearedSnapshotPath)) {
		const entry = await git(targetRoot, [
			"ls-tree",
			context.head,
			"--",
			clearedSnapshotPath,
		]);
		const size = await git(targetRoot, [
			"cat-file",
			"-s",
			`${context.head}:${clearedSnapshotPath}`,
		]);
		if (!entry.startsWith("100644 blob ") || Number(size.trim()) !== 0) {
			throw new CliError(
				"Delta maintenance replay snapshot must be empty.",
				65,
			);
		}
	}
	console.log(
		"Delta zero-inheritance maintenance verified: static allowlist only; product and release tests did not run.",
	);
	return true;
}

if (isMain(import.meta.url)) {
	const [
		targetRoot = "",
		base = "",
		head = "",
		prNumber = "",
		shard = "all",
		controlRoot = "",
	] = process.argv.slice(2);
	verifyDeltaMaintenanceCi(targetRoot, controlRoot, {
		repository: process.env.TARGET_REPOSITORY ?? "",
		isPrivate: process.env.TARGET_PRIVATE ?? "",
		prNumber,
		base,
		head,
		shard,
	})
		.then((verified) => {
			console.log(verified ? "maintenance" : "product");
		})
		.catch(handleError);
}
