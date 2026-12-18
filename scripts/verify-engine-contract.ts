import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { CliError, handleError, isMain, parseJson, runCommand, runText } from "./runtime-command.ts";
import { engineFingerprint, readCentralInputs } from "./engine-fingerprint.ts";
import {
  engineAssetName,
  manifestAssetName,
  parseEngineManifest,
  releaseTag,
} from "./engine-manifest.ts";
import { engineTarget } from "./fetch-engine-artifact.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

type BranchRecord = {
  branch: string;
  line_id: string;
  release_id: string;
  channels: string[];
  default: boolean;
  ruleset: string;
};

type BranchPolicy = {
  repositories: string[];
  defaultBranches: Record<string, string>;
  records: Record<string, BranchRecord[]>;
  contexts: Record<string, Record<string, Record<string, string>>>;
};

function object(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CliError(`Managed branch policy is invalid: ${field}.`, 65);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() !== value || value.length === 0) {
    throw new CliError(`Managed branch policy is invalid: ${field}.`, 65);
  }
  return value;
}

/** Read repository branch records and their gate contexts from policy. No branch name is implied by code. */
export function branchPolicy(rulesets: unknown, gateContract: unknown): BranchPolicy {
  const policy = object(rulesets, "rulesets");
  const contract = object(gateContract, "gate-contract");
  if (policy.schema_version !== 2 || contract.schema_version !== 2) {
    throw new CliError("Managed branch policy is invalid.", 65);
  }
  const repositories = object(policy.repositories, "repositories");
  const contexts = object(contract.branch_status_contexts, "branch_status_contexts");
  if (
    Object.keys(repositories).length === 0 ||
    JSON.stringify(Object.keys(repositories).sort()) !==
      JSON.stringify(Object.keys(contexts).sort())
  ) {
    throw new CliError("Gate contract repositories do not match the branch policy.", 65);
  }
  const result: BranchPolicy = {
    repositories: Object.keys(repositories),
    defaultBranches: {},
    records: {},
    contexts: {},
  };
  for (const [repository, value] of Object.entries(repositories)) {
    const entry = object(value, `repositories.${repository}`);
    const defaultBranch = text(entry.default_branch, `${repository}.default_branch`);
    const governed = object(entry.governed_branches, `${repository}.governed_branches`);
    const branches = Object.keys(governed);
    if (branches.length === 0 || !branches.includes(defaultBranch)) {
      throw new CliError("Managed branch policy is invalid.", 65);
    }
    const records: BranchRecord[] = branches.map((branch) => {
      const record = object(governed[branch], `${repository}.${branch}`);
      const ruleset = object(record.ruleset, `${repository}.${branch}.ruleset`);
      if (typeof record.release_id !== "string" || !Array.isArray(record.channels)) {
        throw new CliError("Managed branch policy is invalid.", 65);
      }
      return {
        branch,
        line_id: text(record.line_id, `${repository}.${branch}.line_id`),
        release_id: record.release_id,
        channels: record.channels.map((channel: unknown) =>
          text(channel, `${repository}.${branch}.channels`)
        ),
        default: branch === defaultBranch,
        ruleset: text(ruleset.name, `${repository}.${branch}.ruleset.name`),
      };
    });
    const declaredContexts = object(contexts[repository], `branch_status_contexts.${repository}`);
    if (
      JSON.stringify([...branches].sort()) !==
      JSON.stringify(Object.keys(declaredContexts).sort())
    ) {
      throw new CliError(
        `Gate contract branches do not match the branch policy: ${repository}.`,
        65
      );
    }
    const repositoryContexts: Record<string, Record<string, string>> = {};
    const seen = new Set<string>();
    for (const branch of branches) {
      const branchContexts = object(
        declaredContexts[branch],
        `branch_status_contexts.${repository}.${branch}`
      );
      if (Object.keys(branchContexts).length !== 3) {
        throw new CliError(
          `Gate contract branch_status_contexts.${repository}.${branch} has missing or unsupported keys.`,
          65
        );
      }
      const values: Record<string, string> = {};
      for (const [key, context] of Object.entries(branchContexts)) {
        const parsed = text(context, `branch_status_contexts.${repository}.${branch}.${key}`);
        if (seen.has(parsed.toLowerCase())) {
          throw new CliError("Gate contract status contexts must be unique per repository.", 65);
        }
        seen.add(parsed.toLowerCase());
        values[key] = parsed;
      }
      for (const key of ["pr_governance", "ci_evidence", "merge_validation"]) {
        if (!(key in values)) {
          throw new CliError(
            `Gate contract is missing branch_status_contexts.${repository}.${branch}.${key}.`,
            65
          );
        }
      }
      repositoryContexts[branch] = values;
    }
    result.defaultBranches[repository] = defaultBranch;
    result.records[repository] = records;
    result.contexts[repository] = repositoryContexts;
  }
  return result;
}

/** The exact KEY=VALUE lines a contract-compatible engine must resolve for one repository. */
export function expectedBranchPolicyOutput(
  policy: BranchPolicy,
  repository: string
): Map<string, string> {
  const records = policy.records[repository];
  const defaultBranch = policy.defaultBranches[repository];
  if (!records || !defaultBranch) {
    throw new CliError(`Repository is not declared: ${repository}.`, 65);
  }
  const expected = new Map<string, string>();
  expected.set("DEFAULT_BRANCH", defaultBranch);
  expected.set("MANAGED_BRANCHES", JSON.stringify(records.map((record) => record.branch)));
  expected.set(
    "BRANCHES_JSON",
    JSON.stringify(
      records.map((record) => ({
        repository,
        branch: record.branch,
        line_id: record.line_id,
        release_id: record.release_id,
        channels: record.channels,
        default: record.default,
        ruleset: record.ruleset,
        contexts: policy.contexts[repository]?.[record.branch],
      }))
    )
  );
  return expected;
}

export function parseEngineOutput(output: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    if (line === "") continue;
    const separator = line.indexOf("=");
    if (separator <= 0) {
      throw new CliError("Pinned engine branch policy output is malformed.", 65);
    }
    const key = line.slice(0, separator);
    if (!/^[A-Z][A-Z0-9_]*$/.test(key) || values.has(key)) {
      throw new CliError("Pinned engine branch policy output is malformed.", 65);
    }
    values.set(key, line.slice(separator + 1));
  }
  return values;
}

function parseJsonValue(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

/** MANAGED_BRANCHES is order-insensitive; BRANCHES_JSON is compared by value. */
export function assertPolicyCompatibility(
  actual: Map<string, string>,
  expected: Map<string, string>
): void {
  const keys = new Set([...actual.keys(), ...expected.keys()]);
  for (const key of keys) {
    const want = expected.get(key);
    const got = actual.get(key);
    if (key === "MANAGED_BRANCHES" && want !== undefined && got !== undefined) {
      const parse = (value: string): string[] | undefined => {
        const parsed = parseJsonValue(value);
        return Array.isArray(parsed) && parsed.every((item) => typeof item === "string")
          ? (parsed as string[])
          : undefined;
      };
      const declared = parse(want);
      const managed = parse(got);
      if (
        declared === undefined ||
        managed === undefined ||
        managed.length !== declared.length ||
        [...managed].sort().join("\u0000") !== [...declared].sort().join("\u0000")
      ) {
        throw new CliError("Pinned engine does not manage the declared branches.", 65);
      }
      continue;
    }
    if (key === "BRANCHES_JSON" && want !== undefined && got !== undefined) {
      const declared = parseJsonValue(want);
      const managed = parseJsonValue(got);
      const valid =
        Array.isArray(declared) &&
        Array.isArray(managed) &&
        declared.length === managed.length &&
        isDeepStrictEqual(
          [...declared].sort((left, right) => String((left as { branch: string }).branch).localeCompare(String((right as { branch: string }).branch))),
          [...managed].sort((left, right) => String((left as { branch: string }).branch).localeCompare(String((right as { branch: string }).branch)))
        );
      if (!valid) {
        throw new CliError("Pinned engine branch records do not match the repository policy.", 65);
      }
      continue;
    }
    if (want === undefined) {
      throw new CliError(`Pinned engine reports an undeclared branch record: ${key}.`, 65);
    }
    if (got === undefined) {
      throw new CliError(`Pinned engine does not support a declared branch record: ${key}.`, 65);
    }
    if (got !== want) {
      throw new CliError(
        `Pinned engine branch policy does not match the repository policy: ${key}.`,
        65
      );
    }
  }
}

/**
 * The release tag is the fingerprint, not a version: the same effective build
 * inputs always resolve to the same immutable prerelease. A release must never
 * be a "latest" candidate, so its prerelease flag is part of the identity.
 */
export function assertReleaseIdentity(
  release: unknown,
  tag: unknown,
  fingerprint: string
): string {
  if (typeof release !== "object" || release === null || Array.isArray(release)) {
    throw new CliError("Engine release is malformed.", 65);
  }
  const value = release as Record<string, unknown>;
  if (value.tag_name !== releaseTag(fingerprint) || value.prerelease !== true || value.draft !== false) {
    throw new CliError("Engine release is not an immutable fingerprint-addressed prerelease.", 65);
  }
  if (typeof tag !== "object" || tag === null || Array.isArray(tag)) {
    throw new CliError("Engine release tag is malformed.", 65);
  }
  const object = (tag as { object?: { sha?: unknown; type?: unknown } }).object;
  if (typeof object?.sha !== "string" || !/^[0-9a-f]{40}$/.test(object.sha)) {
    throw new CliError("Engine release tag does not resolve to a commit.", 65);
  }
  return object.sha;
}

/** The release assets must be exactly the manifest-declared binaries, with matching digests. */
export function assertManifestAssets(
  release: unknown,
  manifests: readonly { target: string; binary: string; sha256: string; bytes: number }[]
): void {
  const value = object(release, "engine release");
  const assets = value.assets;
  if (!Array.isArray(assets) || manifests.length === 0) {
    throw new CliError("Engine release assets are missing.", 65);
  }
  for (const manifest of manifests) {
    const binary = assets.filter(
      (asset) => asset && (asset as Record<string, unknown>).name === manifest.binary
    );
    if (
      binary.length !== 1 ||
      (binary[0] as Record<string, unknown>).digest !== `sha256:${manifest.sha256}` ||
      (binary[0] as Record<string, unknown>).size !== manifest.bytes
    ) {
      throw new CliError(`Engine release asset does not match its manifest: ${manifest.target}`, 65);
    }
    const metadata = assets.filter(
      (asset) => asset && (asset as Record<string, unknown>).name === manifestAssetName(manifest.target)
    );
    if (metadata.length !== 1) {
      throw new CliError(`Engine release is missing a manifest asset: ${manifest.target}`, 65);
    }
  }
}

/** The tag commit's rust-engine tree must be the tree the fingerprint was computed from. */
export function assertBuildCommitTree(buildCommit: string, tree: string, sourceTree: string): void {
  if (!/^[0-9a-f]{40}$/.test(buildCommit) || !/^[0-9a-f]{40}$/.test(tree)) {
    throw new CliError("Engine build commit is invalid.", 65);
  }
  if (tree !== sourceTree) {
    throw new CliError("Engine build commit does not contain the fingerprinted source tree.", 65);
  }
}

function rustTreeAt(repository: string, commit: string): string {
  try {
    return execFileSync("git", ["rev-parse", `${commit}:rust-engine`], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    const commitData = JSON.parse(
      execFileSync("gh", ["api", `repos/${repository}/git/commits/${commit}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      })
    ) as { tree?: { sha?: string } };
    const rootTree = commitData.tree?.sha ?? "";
    if (!/^[0-9a-f]{40}$/.test(rootTree)) {
      throw new CliError("Engine build commit tree could not be resolved.", 65);
    }
    const tree = JSON.parse(
      execFileSync("gh", ["api", `repos/${repository}/git/trees/${rootTree}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      })
    ) as { tree?: Array<{ path?: string; sha?: string }> };
    const entry = tree.tree?.find((item) => item.path === "rust-engine")?.sha ?? "";
    if (!/^[0-9a-f]{40}$/.test(entry)) {
      throw new CliError("Engine build commit tree could not be resolved.", 65);
    }
    return entry;
  }
}

function readJsonFile(path: string): unknown {
  return parseJson(readFileSync(path, "utf8"), `Invalid JSON: ${path}`, 65);
}

async function main(): Promise<void> {
  const centralSha = process.env.AW_SOURCE_SHA || (await runText("git", ["rev-parse", "HEAD"], { cwd: ROOT }));
  if (!/^[0-9a-f]{40}$/.test(centralSha)) {
    throw new CliError("Central commit SHA is invalid.", 65);
  }
  const inputs = readCentralInputs(ROOT, centralSha);
  const fingerprint = engineFingerprint(ROOT, centralSha);
  const repository =
    process.env.AW_SOURCE_REPOSITORY || "fongap-labs/action-worker";
  const target = engineTarget();
  const binary = process.env.AW_ENGINE_BINARY ?? "";
  if (!binary) {
    throw new CliError("A verified engine binary is required for the contract check.", 65);
  }
  const rulesets = readJsonFile(join(ROOT, "policies/rulesets.json"));
  const gateContract = object(readJsonFile(join(ROOT, "policies/gate-contract.json")), "gate contract");
  const declared = branchPolicy(rulesets, gateContract);
  for (const item of declared.repositories) {
    const expected = expectedBranchPolicyOutput(declared, item);
    const output = join(mkdtempSync(join(tmpdir(), "aw-engine-output-")), "branch-policy.txt");
    try {
      await runCommand(binary, ["resolve-branch-policy", "--repository", item, join(ROOT, "policies")], {
        cwd: ROOT,
        env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_REPOSITORY: "" },
      });
      assertPolicyCompatibility(parseEngineOutput(readFileSync(output, "utf8")), expected);
    } finally {
      rmSync(dirname(output), { recursive: true, force: true });
    }
  }

  let release: unknown;
  try {
    release = JSON.parse(
      await runText("gh", [
        "api",
        `repos/${repository}/releases/tags/${releaseTag(fingerprint)}`,
      ])
    );
  } catch {
    // A pull request always predates the publish of its own fingerprint. On main,
    // the distribution run is asynchronous, so absence is reported, not faked.
    console.log(
      `Engine release for fingerprint ${fingerprint} is not published yet; ` +
        "consumers will use the controlled local build until it is."
    );
    console.log(`Engine behavior contract verified for ${centralSha} (${target}).`);
    return;
  }
  const tag = JSON.parse(
    await runText("gh", ["api", `repos/${repository}/git/ref/tags/${releaseTag(fingerprint)}`])
  );
  const buildCommit = assertReleaseIdentity(release, tag, fingerprint);
  assertBuildCommitTree(buildCommit, rustTreeAt(repository, buildCommit), inputs.rustTree);
  const releaseObject = object(release, "engine release");
  const assets = Array.isArray(releaseObject.assets)
    ? (releaseObject.assets as Array<Record<string, unknown>>)
    : [];
  const manifests = [];
  for (const asset of assets) {
    const name = typeof asset.name === "string" ? asset.name : "";
    if (!name.startsWith("manifest-") || !name.endsWith(".json")) continue;
    const targetName = name.slice("manifest-".length, -".json".length);
    const body = await runText("gh", [
      "api",
      `repos/${repository}/releases/assets/${String(asset.id)}`,
      "-H",
      "Accept: application/octet-stream",
    ]);
    const manifest = parseEngineManifest(parseJson(body, "Engine manifest is invalid.", 65));
    if (
      manifest.target !== targetName ||
      manifest.source_repository !== repository ||
      manifest.source_tree !== inputs.rustTree ||
      manifest.fingerprint !== fingerprint ||
      manifest.build_workflow !== "engine-distribution.yml" ||
      manifest.binary !== engineAssetName(manifest.name, manifest.target)
    ) {
      throw new CliError(`Engine manifest is inconsistent: ${targetName}`, 65);
    }
    manifests.push(manifest);
  }
  if (manifests.length === 0) {
    throw new CliError("Engine release has no manifest assets.", 65);
  }
  assertManifestAssets(release, manifests);
  console.log(
    `Engine distribution verified: fingerprint ${fingerprint} at ${releaseTag(fingerprint)} ` +
      `from build commit ${buildCommit} (${target}).`
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
