import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { CliError, handleError, isMain, runCommand, runText } from "./runtime-command.ts";
import {
  ENGINE_TARGETS,
  engineBinaryName,
  parseDistributionPolicy,
  type EngineDistribution,
} from "./fetch-engine-artifact.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const REQUIRED_ENGINE_TARGETS = ENGINE_TARGETS;

export function contractDigest(contract: unknown): string {
  return createHash("sha256").update(JSON.stringify(contract)).digest("hex");
}

export function assertContractBinding(policy: EngineDistribution, contract: unknown): void {
  if (typeof contract !== "object" || contract === null || Array.isArray(contract)) {
    throw new CliError("Gate contract is invalid.", 65);
  }
  const value = contract as Record<string, unknown>;
  if (
    value.schema_version !== policy.contract_schema_version ||
    contractDigest(contract) !== policy.contract_sha256
  ) {
    throw new CliError("Engine distribution does not bind the current gate contract.", 65);
  }
}

export function assertDistributionAssets(
  release: unknown,
  policy: EngineDistribution
): void {
  if (typeof release !== "object" || release === null || Array.isArray(release)) {
    throw new CliError("Engine release is malformed.", 65);
  }
  const value = release as Record<string, unknown>;
  if (value.tag_name !== "engine-" + policy.source_sha || !Array.isArray(value.assets)) {
    throw new CliError("Engine release is malformed.", 65);
  }
  const assets = value.assets as Array<Record<string, unknown>>;
  for (const target of REQUIRED_ENGINE_TARGETS) {
    const name = policy.name + "-" + target +
      (engineBinaryName(policy, target).endsWith(".exe") ? ".exe" : "");
    const matches = assets.filter((asset) => asset && asset.name === name);
    if (matches.length !== 1 || matches[0]?.digest !== "sha256:" + policy.binary_sha256[target]) {
      throw new CliError("Engine release asset does not match the pinned digest: " + target, 65);
    }
  }
}

export function engineTarget(platform = process.platform, arch = process.arch): string {
  switch (`${platform}:${arch}`) {
    case "linux:x64":
      return "x86_64-unknown-linux-gnu";
    case "linux:arm64":
      return "aarch64-unknown-linux-gnu";
    case "darwin:arm64":
      return "aarch64-apple-darwin";
    case "darwin:x64":
      return "x86_64-apple-darwin";
    case "win32:x64":
      return "x86_64-pc-windows-msvc";
    default:
      throw new CliError(`Unsupported runner platform for the trusted engine: ${platform}:${arch}.`, 65);
  }
}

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

function parseJson(value: string): unknown {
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
        const parsed = parseJson(value);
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
      const declared = parseJson(want);
      const managed = parseJson(got);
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

export function assertDistributionSource(run: unknown, policy: EngineDistribution): void {
  if (typeof run !== "object" || run === null || Array.isArray(run)) {
    throw new CliError("Engine distribution run metadata is invalid.", 65);
  }
  const value = run as Record<string, unknown>;
  if (value.head_sha !== policy.source_sha) {
    throw new CliError("Engine distribution run does not match the pinned source SHA.", 65);
  }
  if (value.path !== `.github/workflows/${policy.source_workflow}`) {
    throw new CliError("Engine distribution run does not match the pinned source workflow.", 65);
  }
  const repository = value.repository;
  if (
    typeof repository !== "object" ||
    repository === null ||
    Array.isArray(repository) ||
    (repository as Record<string, unknown>).full_name !== policy.source_repository
  ) {
    throw new CliError("Engine distribution run does not match the pinned source repository.", 65);
  }
  if (value.status !== "completed" || value.conclusion !== "success") {
    throw new CliError("Engine distribution run did not complete successfully.", 65);
  }
}

async function fetchPinnedEngine(target: string): Promise<string> {
  const outputDir = mkdtempSync(join(tmpdir(), "aw-engine-contract-"));
  try {
    const binary = await runText(
      process.execPath,
      ["scripts/fetch-engine-artifact.ts", target, outputDir],
      { cwd: ROOT }
    );
    if (!binary) throw new CliError("Pinned engine download returned no path.", 65);
    return binary;
  } finally {
    // The downloaded tree is only needed for this process's lifetime.
    process.once("exit", () => rmSync(outputDir, { recursive: true, force: true }));
  }
}

async function resolvePinnedEnginePolicy(
  binary: string,
  repository?: string
): Promise<string> {
  const output = join(mkdtempSync(join(tmpdir(), "aw-engine-output-")), "branch-policy.txt");
  try {
    await runCommand(
      binary,
      [
        "resolve-branch-policy",
        ...(repository === undefined ? [] : ["--repository", repository]),
        join(ROOT, "policies"),
      ],
      {
        cwd: ROOT,
        env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_REPOSITORY: "" },
      }
    );
    return readFileSync(output, "utf8");
  } finally {
    rmSync(dirname(output), { recursive: true, force: true });
  }
}

export function loadDistributionPolicy(): EngineDistribution {
  const value: unknown = JSON.parse(
    readFileSync(join(ROOT, "policies/engine-distribution.json"), "utf8")
  );
  return parseDistributionPolicy(value);
}

async function main(): Promise<void> {
  const policy = loadDistributionPolicy();
  const run: unknown = JSON.parse(
    await runText("gh", [
      "api",
      `repos/${policy.source_repository}/actions/runs/${policy.distribution_run_id}`,
    ])
  );
  assertDistributionSource(run, policy);
  const target = engineTarget();
  const rulesets: unknown = JSON.parse(
    readFileSync(join(ROOT, "policies/rulesets.json"), "utf8")
  );
  const gateContract: unknown = JSON.parse(
    readFileSync(join(ROOT, "policies/gate-contract.json"), "utf8")
  );
  assertContractBinding(policy, gateContract);
  const release: unknown = JSON.parse(
    await runText("gh", [
      "api",
      `repos/${policy.source_repository}/releases/tags/engine-${policy.source_sha}`,
    ])
  );
  assertDistributionAssets(release, policy);
  const tag: unknown = JSON.parse(
    await runText("gh", [
      "api",
      `repos/${policy.source_repository}/git/ref/tags/engine-${policy.source_sha}`,
    ])
  );
  if (typeof tag !== "object" || tag === null ||
      (tag as { object?: { sha?: string } }).object?.sha !== policy.source_sha) {
    throw new CliError("Engine release tag does not match the pinned source SHA.", 65);
  }
  const binary = process.env.AW_ENGINE_BINARY ?? (await fetchPinnedEngine(target));
  const declared = branchPolicy(rulesets, gateContract);
  for (const repository of declared.repositories) {
    const expected = expectedBranchPolicyOutput(declared, repository);
    const actual = parseEngineOutput(await resolvePinnedEnginePolicy(binary, repository));
    assertPolicyCompatibility(actual, expected);
  }
  console.log(
    `Pinned engine contract verified: ${policy.name} ${policy.version} from run ` +
      `${policy.distribution_run_id} (${policy.source_sha}, ${target}).`
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
