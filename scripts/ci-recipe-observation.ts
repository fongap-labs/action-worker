import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  decodeGithubContent,
  getGithubJsonIfExists,
  getJsonArray,
  getJsonNumber,
  getJsonString,
  GithubReader,
  isJsonRecord,
  type JsonRecord,
} from "./github-api.ts";
import type { JsonReader } from "./ci-evidence.ts";
import { governedBranch } from "./branch-publication-policy.ts";
import { appendLines, CliError, handleError, isMain, runText } from "./runtime-command.ts";
import { hasValidStatusAttestation, originalStatusDescription, signedStatusDescription, statusRunAttempt } from "./status-attestation.ts";
import { parseTestPackConfig } from "./resolve-test-pack.ts";

const shaPattern = /^[a-f0-9]{40}$/;
const repoPattern = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;
const canonicalAlias = "npm run validate:source";
const splitSourceAlias = "npm run lint && npm run typecheck && npm run validate:source:checks";
const canonicalPhase = "run_phase validate-source npm run validate:source";
const observationContext = "CI Recipe Shadow Observation";
export const maxRecipePlanBytes = 16 * 1024;
export const maxRecipeObservationBytes = 32 * 1024;
const eventActions = ["run-central-ci", "run-central-ci-ref", "run-central-ci-merge-group"];

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function contentDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Opt-in through an existing package manifest; legacy packages do not change execution. */
export function canonicalSourceScript(value: unknown): string | undefined {
  if (!isJsonRecord(value) || !isJsonRecord(value.scripts)) return undefined;
  const scripts = value.scripts;
  const source = getJsonString(scripts, "validate:source");
  if (!source || source.length > 4096 ||
    scripts["validate:merge"] !== canonicalAlias ||
    scripts["validate:deploy"] !== canonicalAlias ||
    ["prevalidate:source", "postvalidate:source", "prevalidate:merge", "postvalidate:merge",
      "prevalidate:deploy", "postvalidate:deploy"].some((key) => Object.hasOwn(scripts, key))
  ) return undefined;
  if (source === splitSourceAlias) {
    const checks = getJsonString(scripts, "validate:source:checks");
    if (!checks || checks.length > 4096 ||
      ["prevalidate:source:checks", "postvalidate:source:checks"].some((key) => Object.hasOwn(scripts, key))
    ) return undefined;
  }
  return source;
}

/** This is an observed declaration, not a proof of arbitrary shell semantics. */
export function declaredCanonicalControl(script: string, sourceScript?: string): boolean {
  if (/CENTRAL_CI_(?:PR_NUMBER|EVENT_ACTION|QUEUE_REF)/.test(script)) return false;
  const lines = script.split(/\r?\n/).map((line) => line.trim());
  const split = sourceScript === splitSourceAlias;
  const expected = split ? [
    "run_phase biome npx --no-install biome check --max-diagnostics=200 .",
    "run_phase typecheck npx --no-install tsc --noEmit",
    canonicalPhase + ":checks",
  ] : [canonicalPhase];
  return lines.filter((line) => line.startsWith("run_phase validate-source ")).length === 1 &&
    expected.every((phase) => lines.filter((line) => line === phase).length === 1);
}

type Inputs = {
  repository: string;
  targetBranch: string;
  branchRole: string;
  eventAction: string;
  baseSha: string;
  diffBaseSha: string;
  headSha: string;
  sourceSha: string;
  controlRef: string;
  centralSha: string;
  policyTree: string;
  runtimeCatalogDigest: string;
  linuxShards: string[];
  hasWindows: boolean;
};

type ImmutableContents = { blob: string; contents: string };

async function file(
  reader: JsonReader, repo: string, path: string, ref: string
): Promise<ImmutableContents | undefined> {
  const value = await getGithubJsonIfExists(
    `repos/${repo}/contents/${path}?ref=${ref}`, (p) => reader.get(p)
  );
  if (value === undefined) return undefined;
  if (!isJsonRecord(value) || value.type !== "file" || !shaPattern.test(getJsonString(value, "sha"))) {
    throw new CliError("CI recipe observation source is not an immutable file.", 65);
  }
  return { blob: getJsonString(value, "sha"), contents: decodeGithubContent(value) };
}

async function tree(reader: JsonReader, repo: string, ref: string): Promise<string> {
  const value = await reader.get(`repos/${repo}/git/commits/${ref}`);
  const sha = getJsonString(value, "sha");
  const sourceTree = isJsonRecord(value) ? getJsonString(value.tree, "sha") : "";
  if (sha !== ref || !shaPattern.test(sourceTree)) {
    throw new CliError("CI recipe observation commit or tree is unavailable.", 65);
  }
  return sourceTree;
}

export async function collectShadowPlan(reader: JsonReader, input: Inputs) {
  if (!repoPattern.test(input.repository) || !input.targetBranch ||
    !eventActions.includes(input.eventAction) ||
    !["stable", "beta", "ci-only"].includes(input.branchRole) ||
    ![input.baseSha, input.diffBaseSha, input.headSha, input.sourceSha, input.controlRef,
      input.centralSha, input.policyTree].every((sha) => shaPattern.test(sha)) ||
    !/^[a-f0-9]{64}$/.test(input.runtimeCatalogDigest) ||
    input.linuxShards.length === 0 || input.linuxShards.length > 8 ||
    input.linuxShards.some((shard) => !/^[a-z][a-z0-9-]{0,31}$/.test(shard)) ||
    new Set(input.linuxShards).size !== input.linuxShards.length
  ) return undefined;
  const sourcePackage = await file(reader, input.repository, "package.json", input.sourceSha);
  if (!sourcePackage) return undefined;
  const sourceScript = canonicalSourceScript(JSON.parse(sourcePackage.contents));
  if (!sourceScript) return undefined;
  // All calls below use the immutable, verified snapshot or actual trusted control revision.
  const [sourceTree, baseTree, diffBaseTree, controlTree, controlScript, lock, pack, manifest, securityConfig] =
    await Promise.all([
      tree(reader, input.repository, input.sourceSha),
      tree(reader, input.repository, input.baseSha),
      tree(reader, input.repository, input.diffBaseSha),
      tree(reader, input.repository, input.controlRef),
      file(reader, input.repository, ".github/scripts/central-ci.sh", input.controlRef),
      file(reader, input.repository, "package-lock.json", input.sourceSha),
      file(reader, input.repository, ".github/test-pack.json", input.controlRef),
      file(reader, input.repository, ".github/execution-manifest.json", input.controlRef),
      file(reader, input.repository, ".gitleaks.toml", input.controlRef),
    ]);
  const packRef = pack ? parseTestPackConfig(pack.contents).ref : input.centralSha;
  if (!shaPattern.test(packRef)) return undefined;
  const common = {
    repository: input.repository,
    target_branch: input.targetBranch,
    branch_role: input.branchRole,
    source_tree: sourceTree,
    base_tree: baseTree,
    diff_base_tree: diffBaseTree,
    base_identity_digest: digest([input.baseSha, input.diffBaseSha]),
    source_package_blob: sourcePackage.blob,
    source_command_digest: contentDigest(sourceScript),
    package_lock_blob: lock?.blob ?? null,
    control_script_blob: controlScript?.blob ?? null,
    execution_manifest_blob: manifest?.blob ?? null,
    security_config_blob: securityConfig?.blob ?? null,
    test_pack_config_blob: pack?.blob ?? null,
    pack_ref: packRef,
    central_commit: input.centralSha,
    central_policy_tree: input.policyTree,
    runtime_catalog_digest: input.runtimeCatalogDigest,
    linux_shards: [...input.linuxShards].sort(),
    has_windows: input.hasWindows,
    full_source_validation_required: true as const,
  };
  const canonical = Boolean(lock && controlScript && declaredCanonicalControl(controlScript.contents, sourceScript));
  return {
    schema_version: 1 as const,
    mode: "shadow" as const,
    shared_recipe_candidate_digest: canonical ? digest(common) : null,
    canonical_control_declared: canonical,
    common_material: common,
    execution_context: {
      event_action: input.eventAction,
      control_tree: controlTree,
      // Do not transmit masked raw source SHAs across jobs.
      snapshot_identity_digest: digest([input.repository, input.targetBranch,
        input.headSha, input.sourceSha, input.baseSha, input.diffBaseSha, input.controlRef]),
    },
    authorizes_reuse: false as const,
  };
}

export type ShadowPlan = NonNullable<Awaited<ReturnType<typeof collectShadowPlan>>>;

const linuxRequiredSteps = [
  "Verify installed central Node and Python",
  "Verify pinned CI checkout",
  "Pin central test pack",
  "Run trusted Linux CI",
  "Run trusted overlay test pack",
] as const;
const securityRequiredSteps = [
  "Fast source syntax screen",
  "Scan the change for secrets",
  "Validate security gate",
  "Check dependency lockfile integrity",
] as const;

/** Read only the initial setup region, never copy raw logs or accept later source output as runner facts. */
export function readRunnerObservation(log: string) {
  const firstLines = log.split("\n").slice(0, 65).map((line) =>
    line.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[^ ]+ /, "").trimEnd()
  );
  const endSetup = firstLines.indexOf("Prepare workflow directory");
  const lines = /^Current runner version: '[0-9.]+'$/.test(firstLines[0] ?? "") && endSetup > 0
    ? firstLines.slice(0, endSetup) : [];
  function group(name: string): string[] {
    const start = lines.indexOf("##[group]" + name);
    const end = lines.indexOf("##[endgroup]", start + 1);
    return start >= 0 && end > start ? lines.slice(start + 1, end) : [];
  }
  function field(values: string[], name: string, pattern: RegExp): string | null {
    const matching = values.filter((line) => line.startsWith(name + ": "));
    const result = matching.length === 1 ? matching[0]!.slice(name.length + 2) : "";
    return pattern.test(result) ? result : null;
  }
  const setup = log.split("\n").slice(0, 1000).map((line) =>
    line.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[^ ]+ /, "").trimEnd()
  );
  const pythonStart = setup.findIndex((line) => /^##\[group\]Run actions\/setup-python@/.test(line));
  const nodeStart = setup.findIndex((line) => /^##\[group\]Run actions\/setup-node@/.test(line));
  const detailsStart = setup.indexOf("##[group]Environment details", nodeStart + 1);
  const detailsEnd = setup.indexOf("##[endgroup]", detailsStart + 1);
  const firstSource = setup.findIndex((line) => line.includes("CENTRAL_CI_SHARD:") || /^central-ci: phase=/.test(line));
  const beforeSource = firstSource < 0 ? setup.length : firstSource;
  const nodeDetails = nodeStart > 0 && detailsStart > nodeStart && detailsEnd > detailsStart && detailsEnd < beforeSource
    ? setup.slice(detailsStart + 1, detailsEnd) : [];
  const pythonLines = pythonStart > 0 && nodeStart > pythonStart && nodeStart < beforeSource
    ? setup.slice(pythonStart, nodeStart) : [];
  const pythonVersion = pythonLines.map((line) => /^Successfully set up CPython \(([0-9.]+)\)$/.exec(line)?.[1])
    .filter(Boolean);
  const nodeLines = nodeDetails.length > 0 ? setup.slice(nodeStart, detailsStart) : [];
  const nodeArch = nodeLines.map((line) =>
    /^(?:Acquiring [0-9.]+ - (x64|arm64|x86) from |Found in cache @ .*?\/(x64|arm64|x86)$)/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => match[1] || match[2]);
  const image = group("Runner Image");
  const tokenPermissions = group("GITHUB_TOKEN Permissions");
  return {
    runner_image: field(image, "Image", /^[A-Za-z0-9_.-]{1,64}$/),
    image_version: field(image, "Version", /^[0-9.]{1,64}$/),
    runner_arch: null, // A tool distribution's architecture is not a hardware attestation.
    installed_node: field(nodeDetails, "node", /^v[0-9]+\.[0-9]+\.[0-9]+$/)?.slice(1) ?? null,
    installed_npm: field(nodeDetails, "npm", /^[0-9]+\.[0-9]+\.[0-9]+$/),
    installed_python: pythonVersion.length === 1 ? pythonVersion[0] ?? null : null,
    node_distribution_arch: nodeArch.length === 1 ? nodeArch[0] ?? null : null,
    token_permissions: tokenPermissions.length > 0 &&
      tokenPermissions.every((line) => line.length <= 80 && /^[A-Za-z ]+: (read|write|none)$/.test(line))
        ? tokenPermissions.slice().sort() : null,
    // The trusted job result is authoritative. This marker is an observation
    // of the project log, not a separate attestation of source-phase execution.
    source_phase_log_observed: log.split("\n").some((line) =>
      /^\d{4}-\d\d-\d\dT[^ ]+ central-ci: phase=validate-source status=passed\r?$/.test(line)
    ),
  };
}

function successfulJob(
  jobs: unknown[], name: string, centralSha: string, runId: number, attempt: number,
  requiredSteps: readonly string[]
): JsonRecord | undefined {
  const matches = jobs.filter((job): job is JsonRecord => isJsonRecord(job) && job.name === name);
  if (matches.length !== 1) return undefined;
  const job = matches[0]!;
  if (job.head_sha !== centralSha || job.run_id !== runId || job.run_attempt !== attempt ||
    job.status !== "completed" || job.conclusion !== "success" || !Number.isSafeInteger(job.id)
  ) return undefined;
  const steps = getJsonArray(job, "steps").filter(isJsonRecord);
  if (requiredSteps.some((name) => {
    const matching = steps.filter((step) => step.name === name);
    return matching.length !== 1 || matching[0]!.status !== "completed" || matching[0]!.conclusion !== "success";
  })) return undefined;
  return job;
}

export async function observeSuccessfulJobs(
  plan: ShadowPlan,
  response: unknown,
  runId: number,
  attempt: number,
  readLog: (jobId: number) => Promise<string>
) {
  const jobList = getJsonArray(response, "jobs");
  if (!Number.isSafeInteger(runId) || runId <= 0 || !Number.isSafeInteger(attempt) || attempt <= 0 ||
    getJsonNumber(response, "total_count") !== jobList.length || jobList.length > 100
  ) return undefined;
  const names = plan.common_material.linux_shards.map((shard) => ({
    name: `Central CI / Linux (${shard}) / Linux`,
    required: linuxRequiredSteps as readonly string[],
  }));
  if (plan.common_material.has_windows) names.push({
    name: "Central CI / Windows / Windows",
    required: ["Verify pinned CI checkout", "Pin central test pack", "Run trusted Windows CI"],
  });
  names.push({ name: "Central CI / Security", required: securityRequiredSteps });
  const matched = [];
  for (const item of names) {
    const job = successfulJob(jobList, item.name, plan.common_material.central_commit, runId, attempt, item.required);
    if (!job) return undefined;
    matched.push({ item, job });
  }
  return await Promise.all(matched.map(async ({ item, job }) => {
    let log = "";
    try { log = await readLog(Number(job.id)); } catch { /* An observation may be incomplete. */ }
    return {
      job_id: Number(job.id),
      job_name: item.name,
      verified_successful_steps: [...item.required],
      ...readRunnerObservation(log),
    };
  }));
}

export function createSignedShadowReceipt(
  plan: ShadowPlan, platforms: NonNullable<Awaited<ReturnType<typeof observeSuccessfulJobs>>>,
  targetHeadSha: string, controlRepository: string, runId: number, attempt: number
) {
  if (!shaPattern.test(targetHeadSha) || !repoPattern.test(controlRepository) ||
    attempt !== Number(process.env.GITHUB_RUN_ATTEMPT || "1")) {
    throw new CliError("CI recipe observation identity is incomplete.", 65);
  }
  const payload = {
    plan,
    publisher: { repository: controlRepository, run_id: runId, run_attempt: attempt },
    target_head_sha: targetHeadSha,
    platforms,
    // Future authoritative reuse needs a canonical isolated source-phase
    // execution and exact platform facts, not just these observations.
    recipe_verified: false,
    authorizes_reuse: false,
  };
  const targetUrl = `https://github.com/${controlRepository}/actions/runs/${runId}`;
  const attestation = {
    context: observationContext,
    state: "success" as const,
    target_url: targetUrl,
    description: signedStatusDescription({
      repository: plan.common_material.repository, sha: targetHeadSha, context: observationContext,
      state: "success", targetUrl, description: "observation-v1=" + Buffer.from(digest(payload), "hex").toString("base64url"),
    }),
  };
  return { payload, attestation };
}

/** Enforce a hard artifact bound; raw source and logs are never serialized. */
export function serializeShadowReceipt(receipt: unknown): string {
  const serialized = JSON.stringify(receipt, null, 2) + "\n";
  if (Buffer.byteLength(serialized, "utf8") > maxRecipeObservationBytes) {
    throw new CliError("CI recipe observation exceeds its artifact size limit.", 65);
  }
  return serialized;
}

/** Verify a shadow artifact for diagnosis only. This is never a merge or reuse gate. */
export function verifySignedShadowReceipt(receipt: unknown): boolean {
  if (!isJsonRecord(receipt) || !isJsonRecord(receipt.payload) || !isJsonRecord(receipt.attestation)) return false;
  try { serializeShadowReceipt(receipt); } catch { return false; }
  const payload = receipt.payload;
  if (payload.recipe_verified !== false || payload.authorizes_reuse !== false ||
      !isJsonRecord(payload.plan) || payload.plan.mode !== "shadow" || payload.plan.authorizes_reuse !== false ||
      !isJsonRecord(payload.plan.common_material) || !isJsonRecord(payload.publisher)) return false;
  return (
    receipt.attestation.context === observationContext &&
    receipt.attestation.state === "success" &&
    statusRunAttempt(receipt.attestation) === getJsonNumber(payload.publisher, "run_attempt") &&
    getJsonString(receipt.attestation, "target_url") === `https://github.com/${getJsonString(payload.publisher, "repository")}/actions/runs/${getJsonNumber(payload.publisher, "run_id")}` &&
    originalStatusDescription(receipt.attestation) === "observation-v1=" + Buffer.from(digest(payload), "hex").toString("base64url") &&
    hasValidStatusAttestation(receipt.attestation, {
      repository: getJsonString(payload.plan.common_material, "repository"),
      sha: getJsonString(payload, "target_head_sha"), context: observationContext,
    })
  );
}

async function main() {
  const env = process.env;
  if (env.CI_RECIPE_PRIVATE !== "false" || env.CI_RECIPE_PUBLIC_VERIFIED !== "true") return;
  if (process.argv[2] === "prepare") {
    const root = env.GITHUB_WORKSPACE ?? "";
    // Avoid extra API work for the existing legacy/unknown projects. This only
    // inspects the immutable planning checkout; the actual merge snapshot is
    // independently fetched below when the canonical script is present.
    try {
      const local = execFileSync("git", ["show", "HEAD:package.json"], { cwd: join(root, "target"), encoding: "utf8" });
      if (!canonicalSourceScript(JSON.parse(local))) return;
    } catch { return; }
    const reader = new GithubReader(env.GITHUB_API_URL ?? "https://api.github.com", env.CI_RECIPE_TARGET_TOKEN ?? "", {
      credential: "app", attemptLimit: 1, timeoutMs: 8000,
    });
    const target = governedBranch(env.CI_RECIPE_REPOSITORY ?? "", env.CI_RECIPE_BRANCH ?? "");
    if (!target || !env.CI_RECIPE_TARGET_TOKEN) return;
    const input = {
      repository: target.repository, targetBranch: target.branch,
      branchRole: target.ciOnly ? "ci-only" : target.channels.includes("stable") ? "stable" : target.channels.includes("beta") ? "beta" : "unmanaged", eventAction: env.CI_RECIPE_EVENT ?? "",
      baseSha: env.CI_RECIPE_BASE ?? "", diffBaseSha: env.CI_RECIPE_DIFF_BASE ?? "",
      headSha: env.CI_RECIPE_HEAD ?? "", sourceSha: env.CI_RECIPE_SOURCE ?? "",
      controlRef: env.CI_RECIPE_CONTROL ?? "", centralSha: env.GITHUB_SHA ?? "",
      policyTree: execFileSync("git", ["rev-parse", "HEAD:policies"], { cwd: root, encoding: "utf8" }).trim(),
      runtimeCatalogDigest: contentDigest(readFileSync(join(root, "policies/dependency-versions.json"), "utf8")),
      linuxShards: JSON.parse(env.CI_RECIPE_LINUX_SHARDS ?? "[]") as string[],
      hasWindows: env.CI_RECIPE_WINDOWS === "true",
    };
    const plan = await collectShadowPlan(reader, input);
    if (plan) {
      const serialized = JSON.stringify(plan);
      if (Buffer.byteLength(serialized, "utf8") > maxRecipePlanBytes) {
        throw new CliError("CI recipe plan exceeds its size limit.", 65);
      }
      await appendLines(env.GITHUB_OUTPUT, ["plan=" + serialized]);
    }
    return;
  }
  if (process.argv[2] !== "publish" || !env.CI_RECIPE_PLAN) return;
  // Plan output comes only from the trusted Prepare job, never from tested code.
  if (Buffer.byteLength(env.CI_RECIPE_PLAN, "utf8") > maxRecipePlanBytes) return;
  const plan = JSON.parse(env.CI_RECIPE_PLAN) as ShadowPlan;
  const runId = Number(env.GITHUB_RUN_ID);
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (plan.mode !== "shadow" || plan.authorizes_reuse !== false ||
    plan.common_material.central_commit !== env.GITHUB_SHA || !repoPattern.test(repository)
  ) return;
  const token = env.GH_TOKEN ?? "";
  if (!token) return;
  const reader = new GithubReader(env.GITHUB_API_URL ?? "https://api.github.com", token, {
    credential: "native", attemptLimit: 1, timeoutMs: 8000,
  });
  const response = await reader.get(`repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`);
  const observed = await observeSuccessfulJobs(plan, response, runId, attempt, async (id) =>
    runText("gh", ["api", `repos/${repository}/actions/jobs/${id}/logs`], {
      env: { ...env, GH_TOKEN: token }, timeoutMs: 12000, maxBuffer: 8 * 1024 * 1024,
    })
  );
  if (!observed) return;
  const receipt = createSignedShadowReceipt(plan, observed, env.CI_RECIPE_HEAD ?? "", repository, runId, attempt);
  writeFileSync(join(env.RUNNER_TEMP ?? "", "ci-recipe-observation.json"), serializeShadowReceipt(receipt), { flag: "wx" });
  await appendLines(env.GITHUB_OUTPUT, ["ready=true"]);
}

if (isMain(import.meta.url)) main().catch(handleError);
