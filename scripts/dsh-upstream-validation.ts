import { Ajv2020 } from "ajv/dist/2020.js";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type DshValidationTier = "L1" | "L2" | "L3";
export type DshValidationDecision = "PASS" | "FAIL" | "BLOCKED" | "REVIEW_REQUIRED";
export type DshReleaseChannel = "stable" | "alpha" | "beta" | "rc" | "other_prerelease";

export interface DshValidationPolicy {
  readonly target_repository: string;
  readonly target_branch: string;
  readonly upstream_repository: string;
  readonly baseline_lock_path: string;
  readonly release_tag_prefix: string;
  readonly candidate_channels: readonly DshReleaseChannel[];
  readonly automatic_upgrade_channels: readonly DshReleaseChannel[];
  readonly required_checks_by_tier: Readonly<Record<DshValidationTier, readonly string[]>>;
  readonly required_platform_by_check: Readonly<Record<string, string>>;
}

export interface TrustedDshValidationContext {
  readonly run_id: string;
  readonly run_attempt: number;
  readonly pr_number: number;
  readonly head_sha: string;
  readonly base_sha: string;
  readonly expected_candidate_sha: string;
  readonly expected_candidate_lock_digest: string;
  readonly expected_baseline_commit_sha: string;
  readonly expected_baseline_lock_digest: string;
  readonly trusted_workflow_ref: string;
  readonly trusted_verifier_sha: string;
  readonly expected_policy_digest: string;
  readonly expected_test_digest: string;
  readonly expected_environment_digest: string;
  readonly required_tier: DshValidationTier;
}

export interface DshValidationEvaluation {
  readonly decision: DshValidationDecision;
  readonly reasons: readonly string[];
  readonly required_check_ids: readonly string[];
}

interface DshValidationCheck {
  id: string;
  layer: DshValidationTier;
  platform: string | null;
  status: "PASS" | "FAIL" | "BLOCKED" | "REVIEW_REQUIRED" | "SKIPPED";
  reason: string | null;
}

interface DshValidationReport {
  schema_version: "1.0";
  overall_status: DshValidationDecision;
  tier: DshValidationTier;
  target: {
    repository: string;
    branch: string;
    pr_number: number | null;
    head_sha: string | null;
    base_sha: string | null;
    tested_sha: string | null;
  };
  upstream: { repository: string; version: string | null; tag: string | null; commit_sha: string | null };
  baseline: { commit_sha: string | null; lock_digest: string | null };
  candidate: {
    version: string | null;
    tag: string | null;
    commit_sha: string | null;
    digest: string | null;
    lock_digest: string | null;
  };
  execution: {
    mode: "local" | "ci";
    run_id: string | null;
    run_attempt: number | null;
    workflow_ref: string | null;
    verifier_sha: string | null;
    policy_digest: string | null;
    test_digest: string | null;
    environment_digest: string | null;
  };
  checks: DshValidationCheck[];
  blocking_reasons: string[];
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const schema = JSON.parse(
  readFileSync(join(ROOT, "contracts/dsh-upstream-validation-report.json"), "utf8")
) as Record<string, unknown>;
const ajv = new Ajv2020({ allErrors: true, strict: false });
const addFormats = createRequire(import.meta.url)("ajv-formats") as typeof import("ajv-formats").default;
addFormats(ajv);
const validateReportSchema = ajv.compile(schema);
const tiers: readonly DshValidationTier[] = ["L1", "L2", "L3"];
const checkIdPattern = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

/** Parse the centrally owned required checks; report-supplied `required` flags are never used. */
export function parseDshValidationPolicy(value: unknown): DshValidationPolicy {
  if (
    !isRecord(value) ||
    value.schema_version !== 1 ||
    !nonEmptyText(value.target_repository) ||
    !nonEmptyText(value.target_branch) ||
    !nonEmptyText(value.upstream_repository) ||
    value.baseline_lock_path !== "engine/lock.json" ||
    !nonEmptyText(value.release_tag_prefix) ||
    !Array.isArray(value.candidate_channels) ||
    !Array.isArray(value.automatic_upgrade_channels) ||
    !isRecord(value.required_checks_by_tier) ||
    !isRecord(value.required_platform_by_check)
  ) {
    throw new Error("DSH upstream validation policy is invalid.");
  }
  const releaseChannels: readonly DshReleaseChannel[] = [
    "stable",
    "alpha",
    "beta",
    "rc",
    "other_prerelease",
  ];
  const candidateChannels = value.candidate_channels;
  const automaticChannels = value.automatic_upgrade_channels;
  if (
    candidateChannels.length === 0 ||
    !candidateChannels.every((channel) => releaseChannels.includes(channel as DshReleaseChannel)) ||
    new Set(candidateChannels).size !== candidateChannels.length ||
    !automaticChannels.every((channel) =>
      candidateChannels.includes(channel as DshReleaseChannel)
    ) ||
    new Set(automaticChannels).size !== automaticChannels.length
  ) {
    throw new Error("DSH upstream validation release channel policy is invalid.");
  }
  const checks: Record<DshValidationTier, readonly string[]> = {
    L1: [],
    L2: [],
    L3: [],
  };
  for (const tier of tiers) {
    const entries = value.required_checks_by_tier[tier];
    if (
      !Array.isArray(entries) ||
      entries.length === 0 ||
      !entries.every((entry) => typeof entry === "string" && checkIdPattern.test(entry)) ||
      new Set(entries).size !== entries.length
    ) {
      throw new Error(`DSH upstream validation policy has invalid ${tier} checks.`);
    }
    checks[tier] = entries as string[];
  }
  for (const [index, tier] of tiers.entries()) {
    const required = checks[tier];
    for (const earlier of tiers.slice(0, index)) {
      if (checks[earlier].some((id) => !required.includes(id))) {
        throw new Error("DSH upstream validation checks must increase monotonically by tier.");
      }
    }
  }
  const platforms: Record<string, string> = {};
  for (const [id, platform] of Object.entries(value.required_platform_by_check)) {
    if (!checkIdPattern.test(id) || !nonEmptyText(platform)) {
      throw new Error("DSH upstream validation policy has an invalid required platform.");
    }
    if (!tiers.some((tier) => checks[tier].includes(id))) {
      throw new Error(`DSH upstream validation platform policy references unknown check ${id}.`);
    }
    platforms[id] = platform;
  }
  return {
    target_repository: value.target_repository,
    target_branch: value.target_branch,
    upstream_repository: value.upstream_repository,
    baseline_lock_path: value.baseline_lock_path,
    release_tag_prefix: value.release_tag_prefix,
    candidate_channels: candidateChannels as DshReleaseChannel[],
    automatic_upgrade_channels: automaticChannels as DshReleaseChannel[],
    required_checks_by_tier: checks,
    required_platform_by_check: platforms,
  };
}

/** Load the versioned central policy and fail closed if it is malformed. */
export function readDshValidationPolicy(): DshValidationPolicy {
  const raw = readFileSync(join(ROOT, "policies/dsh-upstream-validation.json"), "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("DSH upstream validation policy is invalid JSON.");
  }
  return parseDshValidationPolicy(parsed);
}

function result(
  decision: DshValidationDecision,
  reasons: string[],
  requiredCheckIds: readonly string[]
): DshValidationEvaluation {
  return { decision, reasons, required_check_ids: requiredCheckIds };
}

function decisionFromStatus(value: unknown): DshValidationDecision | undefined {
  return value === "PASS" || value === "FAIL" || value === "BLOCKED" || value === "REVIEW_REQUIRED"
    ? value
    : undefined;
}

/**
 * Validate report syntax, exact target provenance and every centrally required
 * check. `overall_status` and per-check `required` are not trusted for PASS.
 */
export function evaluateDshValidationReport(
  value: unknown,
  context: TrustedDshValidationContext,
  policy: DshValidationPolicy = readDshValidationPolicy()
): DshValidationEvaluation {
  const required = policy.required_checks_by_tier[context.required_tier];
  if (!validateReportSchema(value)) {
    const errors = (validateReportSchema.errors ?? [])
      .slice(0, 12)
      .map((error: { instancePath?: string; message?: string }) => `${error.instancePath || "/"} ${error.message ?? "is invalid"}`);
    return result("BLOCKED", [`REPORT_SCHEMA_INVALID: ${errors.join("; ")}`], required);
  }
  const report = value as DshValidationReport;
  const reasons: string[] = [];
  const tierIndex = (tier: DshValidationTier) => tiers.indexOf(tier);
  if (tierIndex(report.tier) < tierIndex(context.required_tier)) {
    reasons.push("REPORT_TIER_INSUFFICIENT");
  }
  if (
    report.target.repository !== policy.target_repository ||
    report.target.branch !== policy.target_branch ||
    report.target.pr_number !== context.pr_number ||
    report.target.head_sha !== context.head_sha ||
    report.target.base_sha !== context.base_sha ||
    report.target.tested_sha !== context.head_sha
  ) {
    reasons.push("TARGET_IDENTITY_MISMATCH");
  }
  if (
    report.execution.mode !== "ci" ||
    report.execution.run_id !== context.run_id ||
    report.execution.run_attempt !== context.run_attempt ||
    report.execution.workflow_ref !== context.trusted_workflow_ref ||
    report.execution.verifier_sha !== context.trusted_verifier_sha
  ) {
    reasons.push("UNTRUSTED_EXECUTION_IDENTITY");
  }
  if (
    report.upstream.repository !== policy.upstream_repository ||
    report.upstream.commit_sha !== context.expected_candidate_sha ||
    report.candidate.commit_sha !== context.expected_candidate_sha ||
    report.candidate.lock_digest !== context.expected_candidate_lock_digest ||
    (report.upstream.tag !== null && report.candidate.tag !== report.upstream.tag) ||
    (report.upstream.version !== null && report.candidate.version !== report.upstream.version)
  ) {
    reasons.push("CANDIDATE_IDENTITY_MISMATCH");
  }
  if (
    report.baseline.commit_sha !== context.expected_baseline_commit_sha ||
    report.baseline.lock_digest !== context.expected_baseline_lock_digest
  ) {
    reasons.push("BASELINE_IDENTITY_MISMATCH");
  }
  if (report.execution.policy_digest !== context.expected_policy_digest) {
    reasons.push("POLICY_DIGEST_MISMATCH");
  }
  if (report.execution.test_digest !== context.expected_test_digest) {
    reasons.push("TEST_DIGEST_MISMATCH");
  }
  if (report.execution.environment_digest !== context.expected_environment_digest) {
    reasons.push("ENVIRONMENT_DIGEST_MISMATCH");
  }

  const checkById = new Map<string, DshValidationCheck>();
  const duplicateIds = new Set<string>();
  for (const check of report.checks) {
    if (checkById.has(check.id)) duplicateIds.add(check.id);
    else checkById.set(check.id, check);
  }
  if (duplicateIds.size > 0) reasons.push(`DUPLICATE_CHECK_IDS: ${[...duplicateIds].sort().join(",")}`);
  for (const id of required) {
    const check = checkById.get(id);
    if (check === undefined) {
      reasons.push(`REQUIRED_CHECK_MISSING: ${id}`);
      continue;
    }
    const expectedPlatform = policy.required_platform_by_check[id];
    if (expectedPlatform !== undefined && check.platform !== expectedPlatform) {
      reasons.push(`REQUIRED_PLATFORM_MISSING: ${id}@${expectedPlatform}`);
      continue;
    }
    if (check.status !== "PASS") {
      reasons.push(`${check.status}: ${id}${check.reason ? `: ${check.reason}` : ""}`);
    }
  }
  if (report.blocking_reasons.length > 0) {
    reasons.push(`REPORT_BLOCKING_REASONS: ${report.blocking_reasons.join(",")}`);
  }
  if (report.overall_status !== "PASS") {
    reasons.push(`REPORT_STATUS_${report.overall_status}`);
  }

  if (reasons.length === 0) return result("PASS", [], required);
  if (reasons.some((reason) => reason.startsWith("FAIL:"))) return result("FAIL", reasons, required);
  if (reasons.some((reason) => reason.startsWith("REVIEW_REQUIRED:")) || reasons.includes("REPORT_STATUS_REVIEW_REQUIRED")) {
    return result("REVIEW_REQUIRED", reasons, required);
  }
  const reportDecision = decisionFromStatus(report.overall_status);
  if (reportDecision === "FAIL" || reportDecision === "REVIEW_REQUIRED") {
    return result(reportDecision, reasons, required);
  }
  return result("BLOCKED", reasons, required);
}
