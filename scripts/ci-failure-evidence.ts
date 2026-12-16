import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliError, handleError, isMain } from "./runtime-command.ts";

/** Central classification only; arbitrary log text is never accepted or stored. */
export type FailureCategory =
  | "central_governance_defect"
  | "downstream_code_defect"
  | "compile_failure"
  | "test_failure"
  | "configuration_error"
  | "permission_error"
  | "dependency_error"
  | "runner_platform_error"
  | "external_service_error"
  | "insufficient_evidence";

export type FailureEvidence = {
  schema_version: 1;
  repository: string;
  commit_sha: string;
  pr_number: number | null;
  run_id: number;
  job_id: number | null;
  run_attempt: number;
  action_worker_sha: string;
  workflow: string;
  job: string;
  stage: string;
  failed_step: string;
  result: "failure";
  exit_code: number | null;
  category: FailureCategory;
  summary: string;
  toolchain: Record<string, string>;
  evidence_status: "verified" | "step_name" | "insufficient";
};

const categories = new Set<FailureCategory>([
  "central_governance_defect",
  "downstream_code_defect",
  "compile_failure",
  "test_failure",
  "configuration_error",
  "permission_error",
  "dependency_error",
  "runner_platform_error",
  "external_service_error",
  "insufficient_evidence",
]);

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const shaPattern = /^[0-9a-f]{40}$/;
const stagePattern = /^[a-z][a-z0-9-]{0,40}$/;
const labelPattern = /^[A-Za-z0-9 _().:,\/-]{1,140}$/;
const workflowPattern = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/;
const versionPattern = /^\d+\.\d+(?:\.\d+)?$/;
// Defence in depth: every accepted string is already enum- or pattern-bounded.
const sensitivePattern = /(gh[pousr]_|github_pat_|Bearer\s|-----BEGIN|AKIA[0-9A-Z]{16})/i;

function safeText(value: string, pattern: RegExp, field: string, max = 200): string {
  if (
    typeof value !== "string" ||
    value.length > max ||
    !pattern.test(value) ||
    sensitivePattern.test(value) ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new CliError(`Invalid ${field} in CI failure evidence.`, 65);
  }
  return value;
}

function positiveInteger(value: string | number | null | undefined, field: string): number | null {
  if (value === undefined || value === null || value === "") return null;
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new CliError(`Invalid ${field} in CI failure evidence.`, 65);
  }
  return number;
}

const stageRules: ReadonlyArray<[RegExp, FailureCategory]> = [
  [/runner|setup job|provision|initialize/i, "runner_platform_error"],
  [/permission|token|credential|unauthorized|mint|access denied|HTTP 40[13]/i, "permission_error"],
  [/dependency|lockfile|install|npm ci|cargo fetch|\bERESOLVE\b/i, "dependency_error"],
  [/rate limit|network|timeout|upstream|HTTP 5\d\d|ECONN|EAI_/i, "external_service_error"],
  [/control revision|snapshot|governance engine|stale control/i, "central_governance_defect"],
  [/privacy|forbidden field|secret scan|gitleaks/i, "downstream_code_defect"],
  [/build|compile|cargo build|\btsc\b|typecheck/i, "compile_failure"],
  [/\btests?\b|pytest|\bspec\b|assert|contract/i, "test_failure"],
  [/config|policy|manifest|branch|ruleset|schema|invalid/i, "configuration_error"],
];

/** One authoritative mapping from trusted stage/step labels to a category. */
export function classifyFailureEvidence(
  stage: string,
  failedStep: string
): FailureCategory {
  const label = `${stage} ${failedStep}`;
  for (const [pattern, category] of stageRules) {
    if (pattern.test(label)) return category;
  }
  return "insufficient_evidence";
}

export type FailureEvidenceInput = {
  repository: string;
  commitSha: string;
  prNumber?: number | null;
  runId: number;
  jobId?: number | null;
  runAttempt: number;
  actionWorkerSha: string;
  workflow: string;
  job: string;
  stage: string;
  failedStep: string;
  exitCode?: number | null;
  toolchain?: Record<string, string>;
};

export function buildFailureEvidence(input: FailureEvidenceInput): FailureEvidence {
  const repository = safeText(input.repository, repositoryPattern, "repository");
  const commitSha = safeText(input.commitSha, shaPattern, "commit SHA");
  const actionWorkerSha = safeText(input.actionWorkerSha, shaPattern, "Action Worker SHA");
  const workflow = safeText(input.workflow, workflowPattern, "workflow");
  const job = safeText(input.job, labelPattern, "job");
  const stage = safeText(input.stage, stagePattern, "stage");
  const failedStep = safeText(input.failedStep, labelPattern, "failed step");
  const runId = positiveInteger(input.runId, "run ID");
  const runAttempt = positiveInteger(input.runAttempt, "run attempt");
  if (runId === null || runAttempt === null) {
    throw new CliError("CI failure evidence requires run identity.", 65);
  }
  const prNumber = positiveInteger(input.prNumber, "PR number");
  const jobId = positiveInteger(input.jobId, "job ID");
  const exitCode = input.exitCode === undefined || input.exitCode === null
    ? null
    : Number(input.exitCode);
  if (exitCode !== null && (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255)) {
    throw new CliError("Invalid exit code in CI failure evidence.", 65);
  }
  const toolchain: Record<string, string> = {};
  for (const [name, version] of Object.entries(input.toolchain ?? {})) {
    if (!["node", "python", "rust"].includes(name)) {
      throw new CliError("Invalid toolchain name in CI failure evidence.", 65);
    }
    toolchain[name] = safeText(version, versionPattern, "toolchain version", 20);
  }
  const category = classifyFailureEvidence(stage, failedStep);
  const evidenceStatus =
    category === "insufficient_evidence" ? "insufficient" : exitCode === null ? "step_name" : "verified";
  return {
    schema_version: 1,
    repository,
    commit_sha: commitSha,
    pr_number: prNumber,
    run_id: runId,
    job_id: jobId,
    run_attempt: runAttempt,
    action_worker_sha: actionWorkerSha,
    workflow,
    job,
    stage,
    failed_step: failedStep,
    result: "failure",
    exit_code: exitCode,
    category,
    summary: `${category}: the ${stage} stage failed at the step named above; the merge gate is unchanged.`,
    toolchain,
    evidence_status: evidenceStatus,
  };
}

/**
 * Writes evidence only for a failed job. The caller uploads the returned path;
 * a successful job performs no write and no upload.
 */
export function writeFailureEvidence(
  env: NodeJS.ProcessEnv,
  directory: string
): string | undefined {
  if (env.CI_JOB_STATUS !== "failure") return undefined;
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (!repositoryPattern.test(repository)) {
    throw new CliError("CI failure evidence requires a repository identity.", 65);
  }
  const workflow = (env.CI_WORKFLOW_PATH || env.GITHUB_WORKFLOW_REF || "")
    .replace(/^[^/]+\/[^/]+\//, "")
    .split("@")[0] ?? "";
  const stage = env.CI_FAILURE_STAGE ?? "";
  const toolchain: Record<string, string> = {};
  for (const [name, value] of [
    ["node", env.AW_NODE_VERSION],
    ["python", env.AW_PYTHON_VERSION],
    ["rust", env.AW_RUST_VERSION],
  ] as const) {
    if (value) toolchain[name] = value;
  }
  const evidence = buildFailureEvidence({
    repository,
    commitSha: env.GITHUB_SHA ?? "",
    prNumber: !env.PR_NUMBER || env.PR_NUMBER === "0" ? null : Number(env.PR_NUMBER),
    runId: Number(env.GITHUB_RUN_ID),
    jobId: env.JOB_ID ? Number(env.JOB_ID) : null,
    runAttempt: Number(env.GITHUB_RUN_ATTEMPT),
    actionWorkerSha: env.AW_SHA ?? "",
    workflow,
    job: env.GITHUB_JOB ?? "",
    stage,
    failedStep: env.CI_FAILED_STEP || stage,
    exitCode: env.CI_FAILURE_EXIT_CODE ? Number(env.CI_FAILURE_EXIT_CODE) : null,
    toolchain,
  });
  // A caller may only describe its own repository; never store another repo's identity.
  if (evidence.repository !== repository) {
    throw new CliError("CI failure evidence repository identity is inconsistent.", 65);
  }
  // No failed step and no exit code means the job never produced execution evidence
  // (runner or platform failure). Say so instead of implying a verified step failure.
  if (!env.CI_FAILED_STEP && env.CI_FAILURE_EXIT_CODE === undefined) {
    evidence.evidence_status = "insufficient";
  }
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "ci-failure.json");
  writeFileSync(path, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  return path;
}

function main(): void {
  const directory = process.env.CI_FAILURE_EVIDENCE_DIR ?? "";
  if (!/^[^\u0000-\u001f]+$/.test(directory)) {
    throw new CliError("CI failure evidence directory is required.", 65);
  }
  const path = writeFailureEvidence(process.env, directory);
  // Never print evidence content; artifact upload is the only transport.
  console.log(path ? "CI failure evidence written." : "CI job succeeded; no evidence written.");
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    handleError(error);
  }
}
