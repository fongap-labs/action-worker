import { readFileSync } from "node:fs";
import { latestCiStatus } from "./ci-evidence.ts";
import { prefetchRepositorySnapshots } from "./graphql-prefetch.ts";
import {
  GithubHttpError,
  type GithubReader,
  getJsonString,
  isJsonRecord,
  isRetryableStatus,
  runGithubCli,
  statusAwareReader,
} from "./github-api.ts";
import {
  type HistoricalMainReview,
  reconcileHistoricalMainGuards,
} from "./historical-main-review.ts";
import {
  reconcileMisattributedMainStatuses,
  reconcilePreviousMainStatuses,
} from "./main-status-reconcile.ts";
import {
  type MainWriteSource,
  hasVerifiedMainWriteGuard,
  MainWriteVerificationPendingError,
  validateMainWriteProvenance,
} from "./main-write-guard.ts";
import {
  assertNoOpenMainWriteIncidents,
  IncidentAccessError,
  incidentTitle,
  shouldCreateIncident,
} from "./main-write-incidents.ts";
import {
  isArchivedRepository,
  readRepositoryPolicyText,
  repositoriesForCapability,
} from "./repository-policy.ts";
import { isGovernedBranch } from "./branch-publication-policy.ts";
import { appendLines, CliError, isMain, parseJson } from "./runtime-command.ts";
import {
  hasValidStatusAttestation,
  originalStatusDescription,
  signedStatusDescription,
} from "./status-attestation.ts";
import { handlePublicControlError, isVerifiedPublicRepository, publicControlFailure } from "./public-control-log.ts";
import { postGithubCommitStatus } from "./status-write-retry.ts";

export type AuditResult = {
  repository: string;
  main_sha: string;
  state: "success" | "failure" | "pending";
  detail: string;
};

/** Only explicitly verified public repositories get a row. Free-form details may
 * contain cross-repository identifiers or externally supplied strings. */
export function publicAuditSummary(results: readonly AuditResult[], publicRepositories: ReadonlySet<string>): string[] {
  const visible = results.filter((item) => publicRepositories.has(item.repository));
  const hidden = countAuditResults(results.filter((item) => !publicRepositories.has(item.repository)));
  return [
    "## Main Write Audit",
    `Repository audit status: ${auditObservation(results).status}. Orchestration success does not imply repository acceptance.`,
    "",
    "| Repository | Main SHA | Result |",
    "|---|---|---|",
    ...visible.map((item) =>
      `| ${item.repository} | ${shaPattern.test(item.main_sha) ? item.main_sha : "unknown"} | ${item.state} |`
    ),
    "",
    `Non-public or unverified visibility: ${hidden.verified} verified, ${hidden.rejected} rejected, ${hidden.pending} pending. Per-repository evidence stays in the source repository.`,
  ];
}

export function countAuditResults(results: readonly AuditResult[]): {
  verified: number;
  rejected: number;
  pending: number;
} {
  return {
    verified: results.filter((result) => result.state === "success").length,
    rejected: results.filter((result) => result.state === "failure").length,
    pending: results.filter((result) => result.state === "pending").length,
  };
}

/** Aggregate repository verdicts without exposing private repository identities. */
export function auditObservation(results: readonly AuditResult[]): {
  verified: number;
  rejected: number;
  pending: number;
  status: "PASS" | "FAIL" | "BLOCKED";
} {
  const totals = countAuditResults(results);
  return {
    ...totals,
    status: totals.rejected > 0 ? "FAIL" : totals.pending > 0 || results.length === 0 ? "BLOCKED" : "PASS",
  };
}

/**
 * Transient GitHub read failures have not proved an untrusted main write.
 * Keep the guard pending and fail closed; do not record a permanent incident.
 */
export function isTransientAuditReadFailure(error: unknown): boolean {
  return (
    error instanceof GithubHttpError &&
    (isRetryableStatus(error.status) ||
      error.kind === "primary-rate-limit" ||
      error.kind === "secondary-rate-limit")
  );
}

const shaPattern = /^[0-9a-f]{40}$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function resolveMainAuditRepositories(
  policy: unknown,
  requestedRepository: string
): string[] {
  const managedRepositories = repositoriesForCapability(policy, "pr");
  if (managedRepositories.length === 0) {
    throw new CliError("::error::No managed PR repositories are configured.", 65);
  }

  const requested = requestedRepository.trim();
  if (requested && !repositoryPattern.test(requested)) {
    throw new CliError("::error::MAIN_WRITE_AUDIT_REPOSITORY is invalid.", 64);
  }
  if (requested && !managedRepositories.includes(requested)) {
    throw new CliError(
      `::error::MAIN_WRITE_AUDIT_REPOSITORY is not a managed PR repository: ${requested}.`,
      77
    );
  }
  return requested ? [requested] : managedRepositories;
}

async function publishGuardStatus(
  repository: string,
  sha: string,
  token: string,
  state: "success" | "failure" | "pending",
  description: string,
  runUrl: string
): Promise<void> {
  const signedDescription = signedStatusDescription({
    repository,
    sha,
    state,
    context: "Main Write Guard",
    description,
    targetUrl: runUrl,
  });
  await postGithubCommitStatus({
    repository,
    sha,
    token,
    state,
    context: "Main Write Guard",
    description: signedDescription,
    targetUrl: runUrl,
  });
}

export async function hasReusableSuccessfulMainGuard(
  reader: GithubReader,
  repository: string,
  sha: string
): Promise<boolean> {
  const response = await reader.get(`repos/${repository}/commits/${sha}/status`);
  const newest = latestCiStatus(response, "Main Write Guard");
  if (!newest || getJsonString(newest, "state") !== "success") return false;
  return await hasVerifiedMainWriteGuard(reader, { statuses: [newest] }, repository, sha);
}

export async function hasReusableFailedMainGuard(
  reader: GithubReader,
  repository: string,
  sha: string
): Promise<boolean> {
  try {
    const response = await reader.get(`repos/${repository}/commits/${sha}/status`);
    const newest = latestCiStatus(response, "Main Write Guard");
    return (
      getJsonString(newest, "state") === "failure" &&
      hasValidStatusAttestation(newest, { repository, sha, context: "Main Write Guard" })
    );
  } catch {
    return false;
  }
}

export async function auditRepositoryMain(
  reader: GithubReader,
  repository: string,
  isCentralStatusRequired = true,
  onMainSha?: (sha: string) => void,
  issueToken?: string,
  skipIncidentCheck = false,
  requestedBranch = ""
): Promise<{
  main_sha: string;
  pr_number: number;
  pr_head_sha: string;
  source?: MainWriteSource;
}> {
  const repositoryValue = await reader.get(`repos/${repository}`);
  const stableBranch = requestedBranch || getJsonString(repositoryValue, "default_branch");
  if (!isGovernedBranch(repository, stableBranch)) {
    throw new CliError(
      `::error::Managed repository target branch must be governed: ${repository}.`,
      65
    );
  }
  const mainCommit = await reader.get(`repos/${repository}/commits/${stableBranch}`);
  const mainSha = getJsonString(mainCommit, "sha");
  if (!shaPattern.test(mainSha)) {
    throw new CliError(`::error::Managed repository main SHA is invalid: ${repository}.`, 65);
  }
  onMainSha?.(mainSha);
  const provenance = await validateMainWriteProvenance(
    reader,
    repository,
    mainSha,
    isCentralStatusRequired,
    { repositoryValue, mainCommit },
    stableBranch
  );
  if (!skipIncidentCheck) {
    await assertNoOpenMainWriteIncidents(reader, repository, issueToken, stableBranch);
  }
  return {
    main_sha: mainSha,
    pr_number: provenance.pr_number,
    pr_head_sha: provenance.pr_head_sha,
    ...(provenance.source ? { source: provenance.source } : {}),
  };
}

export function requireAuditCredential(
  name: "AW_STATUS_API_TOKEN" | "AW_ISSUE_API_TOKEN" | "AW_CONTROL_TOKEN",
  permission: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const token = env[name] ?? "";
  if (!token) {
    throw new CliError(
      `::error::Missing required secret ${name}. Configure it in fongap-labs/action-worker → Settings → Secrets and variables → Actions. Required permissions: ${permission} on each managed repository. No token fallback is allowed.`,
      77
    );
  }
  return token;
}

async function main(): Promise<void> {
  const statusToken = requireAuditCredential("AW_STATUS_API_TOKEN", "Commit statuses: Write");
  const issueToken = requireAuditCredential("AW_ISSUE_API_TOKEN", "Issues: Write");
  const controlToken = requireAuditCredential("AW_CONTROL_TOKEN", "managed repository reads");
  const rawPolicy = readRepositoryPolicyText() ?? "";
  const runUrl = process.env.MAIN_WRITE_AUDIT_RUN_URL ?? "";
  const controlRepository = process.env.GITHUB_REPOSITORY ?? "";
  if (!controlToken) {
    throw new CliError("::error::AW_CONTROL_TOKEN is required.", 77);
  }
  if (!rawPolicy) {
    throw new CliError("::error::AW_REPOSITORY_POLICY is required.", 65);
  }
  if (!repositoryPattern.test(controlRepository)) {
    throw new CliError("::error::GITHUB_REPOSITORY is required for Main Write Audit.", 65);
  }

  const policy = parseJson(rawPolicy, "::error::AW_REPOSITORY_POLICY must be valid JSON.", 65);
  const repositories = resolveMainAuditRepositories(
    policy,
    process.env.MAIN_WRITE_AUDIT_REPOSITORY ?? ""
  );

  const historicalFile = parseJson(
    readFileSync("policies/historical-main-reviews.json", "utf8"),
    "Historical main review policy must contain valid JSON.",
    65
  );
  if (
    !isJsonRecord(historicalFile) ||
    historicalFile.schema_version !== 1 ||
    !Array.isArray(historicalFile.cases)
  ) {
    throw new CliError("::error::Historical main review policy schema is invalid.", 65);
  }
  const historicalCases = historicalFile.cases as HistoricalMainReview[];

  // One GraphQL batch resolves repository metadata, main head and signed status
  // contexts for every managed repository; only repositories without a reusable
  // signed Main Write Guard fall through to the full provenance audit below.
  const baseReader = statusAwareReader(
    process.env.GITHUB_API_URL ?? "https://api.github.com",
    controlToken,
    statusToken
  );
  let prefetched: Awaited<ReturnType<typeof prefetchRepositorySnapshots>> = {
    reader: baseReader,
    snapshots: new Map(),
  };
  try {
    prefetched = await prefetchRepositorySnapshots(baseReader, repositories);
  } catch {
    console.warn("::notice::GraphQL main-write prefetch unavailable; using REST reads.");
  }
  const reader = prefetched.reader;
  const results: AuditResult[] = [];
  let statusPublicationErrors = 0;
  const publicRepositories = new Set<string>();
  const requestedBranch = (process.env.MAIN_WRITE_AUDIT_BRANCH ?? "").trim();
  if (requestedBranch && repositories.length > 1) {
    throw new CliError(
      "::error::MAIN_WRITE_AUDIT_BRANCH requires a single targeted repository.",
      64
    );
  }

  for (const repository of repositories) {
    let mainSha = "";
    let hasVerifiedProvenance = false;
    let stableBranch = "";
    try {
      const repositoryValue = await reader.get(`repos/${repository}`);
      if (isVerifiedPublicRepository(repositoryValue, repository)) publicRepositories.add(repository);
      if (isArchivedRepository(repositoryValue)) {
        console.log("::notice::An archived repository was skipped (read-only).");
        continue;
      }
      const liveDefaultBranch = isJsonRecord(repositoryValue)
        ? getJsonString(repositoryValue, "default_branch")
        : "";
      stableBranch = requestedBranch || liveDefaultBranch;
      if (!isGovernedBranch(repository, stableBranch)) {
        throw new CliError(
          `::error::Managed repository target branch must be governed: ${repository}.`,
          65
        );
      }
      const snapshot = prefetched.snapshots.get(repository);
      let prefetchedMainSha =
        snapshot && snapshot.defaultBranch === stableBranch ? snapshot.headSha : "";
      if (!shaPattern.test(prefetchedMainSha)) {
        const mainCommit = await reader.get(
          `repos/${repository}/commits/${encodeURIComponent(stableBranch)}`
        );
        prefetchedMainSha = getJsonString(mainCommit, "sha");
      }
      if (!shaPattern.test(prefetchedMainSha)) {
        throw new CliError(`::error::Managed repository main SHA is invalid: ${repository}.`, 65);
      }
      mainSha = prefetchedMainSha;
      await assertNoOpenMainWriteIncidents(reader, repository, issueToken, stableBranch);
      const prefetchedStatuses = await reader.get(
        `repos/${repository}/commits/${prefetchedMainSha}/status`
      );
      const guard = latestCiStatus(prefetchedStatuses, "Main Write Guard");
      if (
        guard?.state === "success" &&
        hasValidStatusAttestation(guard, {
          repository,
          sha: prefetchedMainSha,
          context: "Main Write Guard",
        }) &&
        (await hasReusableSuccessfulMainGuard(reader, repository, prefetchedMainSha))
      ) {
        // A policy push can add reviewed ancestors without changing the managed head.
        if (process.env.GITHUB_EVENT_NAME === "push" &&
            historicalCases.some((item) => item.repository === repository)) {
          hasVerifiedProvenance = true;
          const restored = await reconcileHistoricalMainGuards(
            reader, repository, mainSha, controlRepository, statusToken, runUrl, historicalCases
          );
          if (restored.length) console.log(`Reconciled historical guard statuses: ${restored.length}.`);
        }
        results.push({
          repository,
          main_sha: prefetchedMainSha,
          state: "success",
          detail:
            originalStatusDescription(guard) || "Reused existing signed Main Write Guard",
        });
        continue;
      }
      const provenance = await auditRepositoryMain(
        reader,
        repository,
        repository !== controlRepository,
        (sha) => {
          mainSha = sha;
        },
        issueToken,
        true,
        stableBranch
      );
      hasVerifiedProvenance = true;
      if (!(await hasReusableSuccessfulMainGuard(reader, repository, mainSha))) {
        await publishGuardStatus(
          repository,
          mainSha,
          statusToken,
          "success",
          provenance.source === "delta-clean-root"
            ? "Verified Delta initialization baseline (no PR; two-file root)"
            : provenance.source === "bridge-bootstrap"
              ? `Verified first-time bridge bootstrap via PR #${provenance.pr_number}`
              : `Trusted main write via PR #${provenance.pr_number}`,
          runUrl
        );
      }
      const historical = await reconcileHistoricalMainGuards(
        reader,
        repository,
        mainSha,
        controlRepository,
        statusToken,
        runUrl,
        historicalCases
      );
      if (historical.length > 0) {
        console.log(
          `Maintainer-reviewed historical Main Write Guard reconciliation: ${historical.length}.`
        );
      }
      // An audited ancestry rewrite is not an ordinary squash merge. Do not
      // re-label original PR/parent statuses as if the rewritten SHAs were merges.
      if (!provenance.source) {
        const restored = await reconcileMisattributedMainStatuses(
          reader,
          repository,
          mainSha,
          provenance.pr_head_sha,
          provenance.pr_number,
          controlRepository,
          statusToken,
          runUrl
        );
        if (restored.length > 0) {
          console.log(
            `Reconciled invalid reverse PR statuses: ${restored.length}.`
          );
        }
        try {
          const previous = await reconcilePreviousMainStatuses(
            reader,
            repository,
            mainSha,
            repository !== controlRepository,
            controlRepository,
            statusToken,
            runUrl
          );
          if (previous.length > 0) {
            console.log(
              `Reconciled previous main statuses: ${previous.length}.`
            );
          }
        } catch (error) {
          console.warn(
            `::warning::Historical main status reconciliation could not complete (${publicControlFailure(error)}).`
          );
        }
      }
      results.push({
        repository,
        main_sha: mainSha,
        state: "success",
        detail:
          provenance.source === "delta-clean-root"
            ? "Verified Delta initial two-file root"
            : provenance.source === "bridge-bootstrap"
              ? `Verified first-time bridge bootstrap (PR #${provenance.pr_number})`
              : `PR #${provenance.pr_number}`,
      });
    } catch (error) {
      const detail =
        error instanceof Error ? error.message.replace(/^::error::/, "") : String(error);
      const transientReadFailure = isTransientAuditReadFailure(error);
      if (hasVerifiedProvenance) {
        // A failed status POST is an operational failure, not evidence of an untrusted write.
        statusPublicationErrors += 1;
        results.push({
          repository,
          main_sha: mainSha,
          state: "pending",
          detail: `Verified provenance; could not publish attestation: ${detail}`,
        });
        continue;
      }
      // Record immutable evidence privately. A later clean merge must not silently close it.
      if (
        shaPattern.test(mainSha) &&
        !(error instanceof IncidentAccessError) &&
        !(error instanceof MainWriteVerificationPendingError) &&
        !transientReadFailure &&
        !detail.startsWith("Unresolved main write incident(s)")
      ) {
        try {
          if (await shouldCreateIncident(reader, repository, mainSha)) {
            const summary = detail.slice(0, 700);
            await runGithubCli(
              [
                "api",
                "--method",
                "POST",
                `repos/${repository}/issues`,
                "-f",
                `title=${incidentTitle(repository, mainSha)}`,
                "-f",
                `body=Main Write Audit rejected ${repository}@${mainSha}.\\n\\nReason: ${summary}\\n\\nRun: ${runUrl}\\n\\nKeep this issue open until a trusted remediation PR is verified and a maintainer accepts the historical incident. A newer successful merge does not retroactively approve this write.`,
              ],
              issueToken
            );
          }
        } catch (reportError) {
          console.error(
            `::error::Could not record main write incident (${publicControlFailure(reportError)}). Check AW_ISSUE_API_TOKEN Issues: Write permission.`
          );
        }
      }
      const statusState =
        error instanceof MainWriteVerificationPendingError || transientReadFailure
          ? "pending"
          : "failure";
      if (shaPattern.test(mainSha)) {
        try {
          if (
            statusState !== "failure" ||
            !(await hasReusableFailedMainGuard(reader, repository, mainSha))
          ) {
            await publishGuardStatus(
              repository,
              mainSha,
              statusToken,
              statusState,
              transientReadFailure
                ? "GitHub API temporarily unavailable"
                : error instanceof MainWriteVerificationPendingError
                  ? "PR evidence is still running"
                  : "Untrusted main write",
              runUrl
            );
          }
        } catch (statusError) {
          statusPublicationErrors += 1;
          console.warn(`::warning::Could not publish a guard status (${publicControlFailure(statusError)}).`);
        }
      }
      results.push({
        repository,
        main_sha: mainSha || "unknown",
        state: statusState,
        detail,
      });
    }
  }

  await appendLines(process.env.GITHUB_STEP_SUMMARY, publicAuditSummary(results, publicRepositories));

  const totals = countAuditResults(results);
  console.log(JSON.stringify({ main_write_audit: auditObservation(results) }));
  if (totals.rejected || totals.pending) {
    console.warn(`::warning::Main Write Guard: ${totals.rejected} rejected, ${totals.pending} pending. Check the source repository's guard status.`);
  }
  console.log(
    `Main Write Audit completed: ${totals.verified} verified, ${totals.rejected} rejected, ${totals.pending} pending. Each repository is enforced by its own Main Write Guard status; repository violations do not fail the central intake.`
  );
  if (statusPublicationErrors > 0) {
    console.error(
      `::error::Main Write Audit could not publish ${statusPublicationErrors} repository guard status(es). Check Commit statuses: Write permission.`,
    );
    throw new CliError("Guard status publication failed.", 77);
  }
}

if (isMain(import.meta.url)) {
  main().catch((error: unknown) => handlePublicControlError(error, "Main Write Audit"));
}
