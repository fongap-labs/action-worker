import {
  hasBetaPushGrant,
  parseBetaDeployTargets,
  readBetaDeployPolicy,
} from "./beta-deploy-authorization.ts";
import {
  branchNameForRole,
  existingDevelopmentBranch,
  isDevEnabled,
  readBranchPolicy,
} from "./branch-publication-policy.ts";
import type { JsonReader } from "./ci-evidence.ts";
import { requireToken } from "./control-token.ts";
import { deleteTemporaryDevGuard } from "./create-protected-dev.ts";
import {
  DevBootstrapPendingError,
  devBootstrapContext,
  verifyAuthorizedDevBootstrap,
  verifyAutomaticDevAdoption,
} from "./dev-bootstrap-authorization.ts";
import { recoverInterruptedDevBootstrap } from "./dev-bootstrap-recovery.ts";
import {
  DevWritePendingError,
  devMergeReceiptContext,
  hasVerifiedDevWriteGuard,
  verifyRecordedDevWrite,
} from "./dev-write-guard.ts";
import {
  getGithubJsonIfExists,
  getJsonString,
  isJsonRecord,
  runGithubCli,
  statusAwareReader,
} from "./github-api.ts";
import {
  assertNoOpenManagedWriteIncidents,
  IncidentAccessError,
  incidentTitle,
  shouldCreateIncident,
} from "./main-write-incidents.ts";
import { managedBranchWriteContext } from "./managed-branch-provenance.ts";
import {
  ProtectionReadError,
  takeProtectionReadToken,
  withProtectionReads,
} from "./protection-read-scope.ts";
import {
  hasRepositoryCapability,
  readRepositoryPolicyText,
  repositoriesForCapability,
} from "./repository-policy.ts";
import { appendLines, CliError, handleError, isMain } from "./runtime-command.ts";
import {
  latestAttestedStatus,
  originalStatusDescription,
  signedStatusDescription,
} from "./status-attestation.ts";
import { postGithubCommitStatus } from "./status-write-retry.ts";

/** A completion event selects audit subjects, never grants write authorization. */
export async function completedDevMergePublisher(
  reader: JsonReader,
  controlRepository: string,
  runId: number
): Promise<string> {
  if (!Number.isSafeInteger(runId) || runId < 1) {
    throw new CliError("Invalid development audit trigger.", 65);
  }
  const run = await reader.get(`repos/${controlRepository}/actions/runs/${runId}`);
  if (
    !isJsonRecord(run) ||
    run.id !== runId ||
    getJsonString(run.repository, "full_name") !== controlRepository ||
    run.path !== ".github/workflows/handle-pr-dispatch.yml" ||
    run.head_branch !== branchNameForRole("stable") ||
    run.event !== "repository_dispatch" ||
    run.status !== "completed" ||
    run.conclusion !== "success" ||
    !Number.isSafeInteger(run.run_attempt) ||
    Number(run.run_attempt) < 1
  ) {
    throw new CliError("Development audit requires a trusted completed merge publisher.", 75);
  }
  return `https://github.com/${controlRepository}/actions/runs/${runId}`;
}

export function matchesCompletedDevMerge(
  statuses: unknown,
  repository: string,
  sha: string,
  publisher: string
): boolean {
  const receipt = latestAttestedStatus(statuses, {
    repository,
    sha,
    context: devMergeReceiptContext,
  });
  return (
    receipt?.state === "success" &&
    !latestAttestedStatus(statuses, { repository, sha, context: devBootstrapContext }) &&
    getJsonString(receipt, "target_url") === publisher &&
    /^merge-v1=[0-9a-f]{40}$/.test(originalStatusDescription(receipt))
  );
}

/** Only bootstrap/adoption may need live administrative ruleset reads or guard cleanup. */
export async function requiresDevBootstrapAudit(
  reader: JsonReader,
  repository: string,
  sha: string,
  statuses: unknown,
  controlRepository: string,
  isPublic: boolean,
  isAutomatic: boolean
): Promise<boolean> {
  if (latestAttestedStatus(statuses, { repository, sha, context: devBootstrapContext })) {
    return true;
  }
  if (
    !isPublic ||
    !isAutomatic ||
    repository === controlRepository ||
    latestAttestedStatus(statuses, { repository, sha, context: devMergeReceiptContext })
  ) {
    return false;
  }
  const stable = await reader.get(`repos/${repository}/branches/${branchNameForRole("stable")}`);
  return isJsonRecord(stable) && getJsonString(stable.commit, "sha") === sha;
}

/** Reads one managed development branch and its exact commit status, if that branch exists. */
export async function readDevelopmentBranch(
  reader: JsonReader,
  repository: string
): Promise<{ sha: string; statuses: unknown } | undefined> {
  const developmentBranch = branchNameForRole("development");
  const branch = await getGithubJsonIfExists(
    `repos/${repository}/branches/${developmentBranch}`,
    (path) => reader.get(path)
  );
  const development = existingDevelopmentBranch(branch, developmentBranch);
  if (development === undefined) return undefined;
  const sha = getJsonString(development.commit, "sha");
  const statuses = await reader.get(`repos/${repository}/commits/${sha}/status`);
  return { sha, statuses };
}

async function main(): Promise<void> {
  const protectionToken = takeProtectionReadToken();
  const trigger = process.env.DEV_WRITE_AUDIT_TRIGGER_RUN_ID ?? "";
  const mode = process.env.DEV_WRITE_AUDIT_MODE ?? "sweep";
  if (
    !["full", "merge", "sweep"].includes(mode) ||
    (mode === "merge" ? !trigger : Boolean(trigger)) ||
    (mode === "full" ? !protectionToken : Boolean(protectionToken))
  ) {
    throw new CliError("Development audit mode or credential boundary is invalid.", 77);
  }
  const controlRepository = process.env.GITHUB_REPOSITORY ?? "";
  const runUrl = process.env.DEV_WRITE_AUDIT_RUN_URL ?? "";
  if (!runUrl.startsWith(`https://github.com/${controlRepository}/actions/runs/`)) {
    throw new CliError("Invalid development audit publisher.", 65);
  }
  const statusToken = requireToken("status");
  const issueToken = requireToken("issue");
  const repositoryPolicy: unknown = JSON.parse(readRepositoryPolicyText());
  const repositories = repositoriesForCapability(repositoryPolicy, "pr");
  const ordinaryReader = statusAwareReader(
    process.env.GITHUB_API_URL ?? "https://api.github.com",
    requireToken("control"),
    statusToken
  );
  const reader = withProtectionReads(ordinaryReader, protectionToken, repositories);
  const publisher = trigger
    ? await completedDevMergePublisher(reader, controlRepository, Number(trigger))
    : "";
  const rulesetPolicy = readBranchPolicy();
  const context = managedBranchWriteContext(branchNameForRole("development"));
  const betaTargets = parseBetaDeployTargets(readBetaDeployPolicy());
  const wakeRepositories = new Set<string>();
  let isBootstrapRequired = false;
  for (const repository of repositories) {
    const isAutomatic = isDevEnabled(rulesetPolicy, repository);
    const repo = await reader.get(`repos/${repository}`);
    if (!isJsonRecord(repo) || repo.full_name !== repository) {
      throw new CliError("Development audit repository identity is invalid.", 65);
    }
    const developmentBranch = branchNameForRole("development");
    const development = await readDevelopmentBranch(reader, repository);
    if (development === undefined) continue;
    const { sha, statuses } = development;
    if (publisher && !matchesCompletedDevMerge(statuses, repository, sha, publisher)) continue;
    const canWakeBeta =
      publisher !== "" &&
      repo.private === false &&
      hasRepositoryCapability(repository, repositoryPolicy, "deploy") &&
      hasBetaPushGrant(betaTargets, repository);
    let description: string;
    let state: "success" | "failure" | "pending";
    try {
      await assertNoOpenManagedWriteIncidents(reader, repository, developmentBranch, issueToken);
      if (await hasVerifiedDevWriteGuard(reader, repository, sha, statuses, controlRepository)) {
        if (canWakeBeta) wakeRepositories.add(repository);
        continue;
      }
      const bootstrapCandidate =
        mode !== "merge" &&
        (await requiresDevBootstrapAudit(
          reader,
          repository,
          sha,
          statuses,
          controlRepository,
          repo.private === false,
          isAutomatic
        ));
      if (mode === "sweep" && bootstrapCandidate) {
        isBootstrapRequired = true;
        console.log("Development bootstrap requires protected reconciliation.");
        continue;
      }
      if (mode === "full" && !bootstrapCandidate) continue;
      if (mode !== "full") {
        // Both ordinary sweeps and completion events reconstruct immutable merge proof.
        description = (await verifyRecordedDevWrite(reader, repository, sha, controlRepository))
          .description;
      } else {
        const recovered = await recoverInterruptedDevBootstrap(
          reader,
          repository,
          sha,
          statuses,
          controlRepository,
          (id) =>
            deleteTemporaryDevGuard(
              process.env.GITHUB_API_URL ?? "https://api.github.com",
              protectionToken,
              repository,
              id
            )
        );
        const bootstrap =
          recovered ??
          (await verifyAuthorizedDevBootstrap(
            reader,
            repository,
            sha,
            statuses,
            controlRepository
          ));
        const adopted =
          bootstrap === undefined && isAutomatic && repo.private === false
            ? await verifyAutomaticDevAdoption(reader, repository, sha, statuses, controlRepository)
            : undefined;
        description =
          bootstrap ??
          adopted ??
          (await verifyRecordedDevWrite(reader, repository, sha, controlRepository)).description;
      }
      state = "success";
    } catch (error) {
      if (error instanceof DevWritePendingError || error instanceof DevBootstrapPendingError) {
        description = "Development write verification pending";
        state = "pending";
      } else if (
        error instanceof CliError &&
        !(error instanceof IncidentAccessError) &&
        !(error instanceof ProtectionReadError)
      ) {
        description = "Untrusted development write";
        state = "failure";
        if (
          !error.message.startsWith("::error::Unresolved dev write incident(s)") &&
          (await shouldCreateIncident(reader, repository, sha, developmentBranch))
        ) {
          await runGithubCli(
            [
              "api",
              "--method",
              "POST",
              `repos/${repository}/issues`,
              "-f",
              `title=${incidentTitle(sha, developmentBranch)}`,
              "-f",
              `body=Dev Write Audit rejected ${repository}@${sha}. Review the immutable merge evidence.\n\nRun: ${runUrl}`,
            ],
            issueToken
          );
        }
      } else {
        // API, permission and transport failures do not prove an unauthorized write.
        throw error;
      }
    }
    const existing = latestAttestedStatus(statuses, { repository, sha, context });
    if (state !== "success" && existing?.state === state) continue;
    const status = { repository, sha, state, context, description, targetUrl: runUrl };
    await postGithubCommitStatus({
      ...status,
      token: statusToken,
      description: signedStatusDescription(status),
    });
    console.log(`Dev write audit: ${repository}@${sha} ${state}`);
    if (canWakeBeta && state === "success") wakeRepositories.add(repository);
  }
  await appendLines(process.env.GITHUB_OUTPUT, [
    `bootstrap_required=${isBootstrapRequired}`,
    `beta_push_wake=${wakeRepositories.size > 0}`,
    `beta_push_repository=${wakeRepositories.size === 1 ? [...wakeRepositories][0] : ""}`,
  ]);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
