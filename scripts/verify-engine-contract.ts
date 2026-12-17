import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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

type RolePolicy = { branches: Record<string, string>; contexts: Record<string, Record<string, string>> };

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() !== value || value.length === 0) {
    throw new CliError(`Managed branch policy is invalid: ${field}.`, 65);
  }
  return value;
}

/** Read roles and their branches from policy. No role name is implied by code. */
export function rolePolicy(rulesets: unknown, gateContract: unknown): RolePolicy {
  if (typeof rulesets !== "object" || rulesets === null || Array.isArray(rulesets)) {
    throw new CliError("Managed branch policy is invalid.", 65);
  }
  if (typeof gateContract !== "object" || gateContract === null || Array.isArray(gateContract)) {
    throw new CliError("Gate contract is invalid.", 65);
  }
  const declared = (rulesets as Record<string, unknown>).branch_roles;
  const contexts = (gateContract as Record<string, unknown>).branch_status_contexts;
  if (typeof declared !== "object" || declared === null || Array.isArray(declared)) {
    throw new CliError("Managed branch role policy is invalid.", 65);
  }
  if (typeof contexts !== "object" || contexts === null || Array.isArray(contexts)) {
    throw new CliError("Gate contract branch status contexts are invalid.", 65);
  }
  const branches: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [role, value] of Object.entries(declared)) {
    if (!/^[a-z][a-z0-9_]*$/.test(role)) {
      throw new CliError(`Managed branch role name is invalid: ${role}.`, 65);
    }
    const branch = text(value, `branch_roles.${role}`);
    if (!/^[A-Za-z0-9._-]+$/.test(branch) || seen.has(branch)) {
      throw new CliError("Managed branch role policy is invalid.", 65);
    }
    seen.add(branch);
    branches[role] = branch;
  }
  if (Object.keys(branches).length === 0 || !Object.hasOwn(branches, "stable")) {
    throw new CliError("Managed branch role policy is invalid.", 65);
  }
  for (const role of Object.keys(contexts)) {
    if (!Object.hasOwn(branches, role)) {
      throw new CliError(`Gate contract has undeclared status context role: ${role}.`, 65);
    }
  }
  const resolved: Record<string, Record<string, string>> = {};
  for (const role of Object.keys(branches)) {
    const entry = (contexts as Record<string, unknown>)[role];
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new CliError(`Gate contract has no status contexts for role: ${role}.`, 65);
    }
    if (Object.keys(entry).length !== 3) {
      throw new CliError(
        `Gate contract branch_status_contexts.${role} has missing or unsupported keys.`,
        65
      );
    }
    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(entry)) {
      values[key] = text(value, `branch_status_contexts.${role}.${key}`);
    }
    for (const key of ["pr_governance", "ci_evidence", "merge_validation"]) {
      if (!(key in values)) {
        throw new CliError(`Gate contract is missing branch_status_contexts.${role}.${key}.`, 65);
      }
    }
    resolved[role] = values;
  }
  return { branches, contexts: resolved };
}

/** The exact KEY=VALUE lines a contract-compatible engine must resolve. */
export function expectedBranchPolicyOutput(policy: RolePolicy): Map<string, string> {
  const expected = new Map<string, string>();
  for (const [role, branch] of Object.entries(policy.branches)) {
    const prefix = role.toUpperCase();
    const contexts = policy.contexts[role]!;
    expected.set(`${prefix}_BRANCH`, branch);
    expected.set(`${prefix}_PR_GOVERNANCE`, contexts.pr_governance!);
    expected.set(`${prefix}_CI_EVIDENCE`, contexts.ci_evidence!);
    expected.set(`${prefix}_MERGE_GATE`, contexts.merge_validation!);
  }
  expected.set("MANAGED_BRANCHES", JSON.stringify(Object.values(policy.branches)));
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

/** MANAGED_BRANCHES is order-insensitive; every other line is exact. */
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
        try {
          const parsed = JSON.parse(value) as unknown;
          return Array.isArray(parsed) && parsed.every((item) => typeof item === "string")
            ? (parsed as string[])
            : undefined;
        } catch {
          return undefined;
        }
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
    if (want === undefined) {
      throw new CliError(`Pinned engine reports an undeclared branch role: ${key}.`, 65);
    }
    if (got === undefined) {
      throw new CliError(`Pinned engine does not support a declared branch role: ${key}.`, 65);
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

async function resolvePinnedEnginePolicy(binary: string): Promise<string> {
  const output = join(mkdtempSync(join(tmpdir(), "aw-engine-output-")), "branch-policy.txt");
  try {
    await runCommand(binary, ["resolve-branch-policy", join(ROOT, "policies")], {
      cwd: ROOT,
      env: { ...process.env, GITHUB_OUTPUT: output },
    });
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
  const expected = expectedBranchPolicyOutput(rolePolicy(rulesets, gateContract));
  const actual = parseEngineOutput(await resolvePinnedEnginePolicy(binary));
  assertPolicyCompatibility(actual, expected);
  console.log(
    `Pinned engine contract verified: ${policy.name} ${policy.version} from run ` +
      `${policy.distribution_run_id} (${policy.source_sha}, ${target}).`
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
