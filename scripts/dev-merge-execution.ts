import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { managedRepositoryRulesets } from "./apply-repository-settings.ts";
import { devMergeQueueRule } from "./branch-publication-policy.ts";
import { controlRepositoryOf, type JsonReader, latestCiStatus } from "./ci-evidence.ts";
import {
  devGovernanceReceipt,
  type PrCiScope,
  prCiScopeDescription,
  verifyMergeGroupRun,
} from "./ci-scope-receipt.ts";
import { requireToken } from "./control-token.ts";
import { verifyDevMergeAdmission, verifyDevSquashCommit } from "./dev-merge-admission.ts";
import { assertTrustedDevWrite, devMergeReceiptContext } from "./dev-write-guard.ts";
import {
  GithubHttpError,
  getJsonArray,
  getJsonString,
  githubEnvironment,
  isJsonRecord,
  statusAwareReader,
} from "./github-api.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";
import { sleep } from "./lib/promise-delay-runtime.ts";
import {
  enqueueManagedPull,
  readManagedQueueEntry,
  squashManagedPull,
} from "./managed-pr-squash.ts";
import { listPullQueueRefs, verifyCentralMergeGroupEvidence } from "./merge-group-evidence.ts";
import { prTitleFingerprint } from "./pr-title-fingerprint.ts";
import { hasAdmittedPrivateDevCi } from "./private-ci-evidence.ts";
import { takeProtectionReadToken, withProtectionReads } from "./protection-read-scope.ts";
import { readRepositoryPolicyText, validateRepositoryCapability } from "./repository-policy.ts";
import { appendLines, CliError, handleError, isMain, runCommand } from "./runtime-command.ts";
import {
  latestAttestedStatus,
  originalStatusDescription,
  signedStatusDescription,
} from "./status-attestation.ts";
import { postGithubCommitStatus } from "./status-write-retry.ts";

const appId = 5609149;
const shaPattern = /^[0-9a-f]{40}$/;

// Central queue CI needs one intake cycle plus a full run; GitHub's queue timeout is 30 minutes.
export const queueValidationAttempts = 120;
const queueValidationDelayMs = 15_000;

/** Starts central intake as soon as the queue ref exists; the schedule remains the fallback. */
async function wakeQueueIntake(repository: string): Promise<void> {
  const token = process.env.AW_DISPATCH_API_TOKEN ?? "";
  const controlRepository = process.env.GITHUB_REPOSITORY ?? "";
  if (!token || !controlRepository) return;
  try {
    await runCommand(
      "gh",
      ["api", "--method", "POST", `repos/${controlRepository}/dispatches`, "--input", "-"],
      {
        env: githubEnvironment(token),
        input: JSON.stringify({ event_type: "run-intake", client_payload: { repository } }),
        timeoutMs: 30_000,
        maxBuffer: 1024 * 1024,
      }
    );
  } catch {
    console.warn(
      "::warning::Central intake wake-up failed; scheduled intake still finds the queue."
    );
  }
}

/** The central ruleset, not an environment flag or a dispatch payload, controls activation. */
export function protectedMergeRuleset(
  value: unknown,
  branch: "main" | "dev",
  isController = false,
  queue?: ReturnType<typeof devMergeQueueRule>
): boolean {
  if (
    !isJsonRecord(value) ||
    value.target !== "branch" ||
    value.enforcement !== "active" ||
    !Array.isArray(value.bypass_actors) ||
    value.bypass_actors.length !== 0 ||
    !isJsonRecord(value.conditions) ||
    !isJsonRecord(value.conditions.ref_name) ||
    !Array.isArray(value.conditions.ref_name.include) ||
    value.conditions.ref_name.include.length !== 1 ||
    value.conditions.ref_name.include[0] !== `refs/heads/${branch}` ||
    !Array.isArray(value.conditions.ref_name.exclude) ||
    value.conditions.ref_name.exclude.length !== 0 ||
    !Array.isArray(value.rules)
  ) {
    return false;
  }
  const rules = value.rules.filter(isJsonRecord);
  if (rules.some((rule) => rule.type === "update")) return false;
  const queues = rules.filter((rule) => rule.type === "merge_queue");
  if (queue ? queues.length !== 1 || !isDeepStrictEqual(queues[0], queue) : queues.length !== 0) {
    return false;
  }
  if (branch === "dev" && !rules.some((rule) => rule.type === "creation")) return false;
  for (const type of ["deletion", "non_fast_forward", "required_linear_history"]) {
    if (!rules.some((rule) => rule.type === type)) return false;
  }
  const pr = rules.find((rule) => rule.type === "pull_request")?.parameters;
  const checks = rules.find((rule) => rule.type === "required_status_checks")?.parameters;
  const context = branch === "dev" ? "validate-merge-dev" : "validate-merge";
  const integrationId = branch === "main" && isController ? 15368 : appId;
  return (
    isJsonRecord(pr) &&
    Array.isArray(pr.allowed_merge_methods) &&
    pr.allowed_merge_methods.length === 1 &&
    pr.allowed_merge_methods[0] === "squash" &&
    isJsonRecord(checks) &&
    checks.strict_required_status_checks_policy === true &&
    Array.isArray(checks.required_status_checks) &&
    checks.required_status_checks.some(
      (check) =>
        isJsonRecord(check) && check.context === context && check.integration_id === integrationId
    )
  );
}

export function devMergePolicyEnabled(
  policy: unknown,
  repository: string,
  controlRepository: string,
  repositoryPolicy?: unknown
): boolean {
  const rulesets = managedRepositoryRulesets(
    policy,
    repository,
    controlRepository,
    true,
    repositoryPolicy
  );
  return (
    protectedMergeRuleset(
      rulesets.find((rule) => rule.name === "Protect Dev Branch"),
      "dev",
      false,
      devMergeQueueRule(policy, repository, repositoryPolicy)
    ) &&
    protectedMergeRuleset(
      rulesets.find((rule) => rule.name === "Protect Main Branch"),
      "main",
      repository === controlRepository
    )
  );
}

export async function requireLiveProtection(
  reader: JsonReader,
  repository: string,
  controlRepository: string,
  isPrivate = false,
  queue?: ReturnType<typeof devMergeQueueRule>
): Promise<void> {
  if (isPrivate && queue) {
    throw new CliError("The merge queue is only available for public repositories.", 75);
  }
  let listing: unknown;
  try {
    listing = await reader.get(`repos/${repository}/rulesets?includes_parents=false&per_page=100`);
  } catch (error) {
    if (
      isPrivate &&
      error instanceof GithubHttpError &&
      error.status === 403 &&
      error.kind === "plan-restriction"
    ) {
      console.warn(
        "Private native protection unavailable; central signed admission and write audit remain required."
      );
      return;
    }
    throw error;
  }
  const rulesets = getJsonArray(listing);
  for (const branch of ["main", "dev"] as const) {
    const name = branch === "main" ? "Protect Main Branch" : "Protect Dev Branch";
    const candidates = rulesets.filter((rule) => getJsonString(rule, "name") === name);
    const rule = candidates[0];
    if (!isJsonRecord(rule) || candidates.length !== 1 || !Number.isSafeInteger(rule.id)) {
      throw new CliError("Required live branch protection is missing.", 75);
    }
    const detail = await reader.get(
      `repos/${repository}/rulesets/${rule.id}?includes_parents=false`
    );
    if (
      !protectedMergeRuleset(
        detail,
        branch,
        repository === controlRepository,
        branch === "dev" ? queue : undefined
      )
    ) {
      throw new CliError("Live branch protection does not match the reviewed merge boundary.", 75);
    }
  }
}

type Identity = {
  repository: string;
  prNumber: number;
  headSha: string;
  baseSha: string;
  runUrl: string;
  controlRepository: string;
};

export async function authorizeDevMerge(
  reader: JsonReader,
  policy: unknown,
  identity: Identity,
  repositoryPolicy?: unknown
): Promise<PrCiScope | undefined> {
  if (
    !devMergePolicyEnabled(
      policy,
      identity.repository,
      identity.controlRepository,
      repositoryPolicy
    )
  ) {
    return undefined;
  }
  const { repository, prNumber, headSha, baseSha, runUrl, controlRepository } = identity;
  const source = await reader.get(`repos/${repository}`);
  if (
    !isJsonRecord(source) ||
    typeof source.private !== "boolean" ||
    source.default_branch !== "main" ||
    source.full_name !== repository
  ) {
    throw new CliError("Dev merge requires a managed repository with known visibility.", 75);
  }
  if (
    source.private &&
    !(await hasAdmittedPrivateDevCi(reader, repository, prNumber, baseSha, headSha))
  ) {
    throw new CliError("Private dev merge requires an approved source-owned CI caller.", 75);
  }
  await requireLiveProtection(
    reader,
    repository,
    controlRepository,
    source.private,
    devMergeQueueRule(policy, repository, repositoryPolicy)
  );
  // The first dev baseline requires its own reviewed authorization. No implicit main trust.
  await assertTrustedDevWrite(reader, repository, baseSha, controlRepository);
  const scope = await verifyDevMergeAdmission(
    reader,
    repository,
    prNumber,
    headSha,
    baseSha,
    runUrl,
    controlRepository
  );
  const statuses = await reader.get(`repos/${repository}/commits/${headSha}/status`);
  if (latestCiStatus(statuses, "validate-merge")?.state === "success") {
    throw new CliError("Dev merge head also carries a main merge success.", 75);
  }
  return scope;
}

/** One ordinary PR merge, never a direct branch update or an admin/bypass merge. */
export async function executeDevMerge(
  reader: JsonReader,
  policy: unknown,
  identity: Identity,
  merge: (scope: PrCiScope) => Promise<unknown>,
  record: (scope: PrCiScope, writeSha: string) => Promise<void>,
  repositoryPolicy?: unknown
): Promise<void> {
  const scope = await authorizeDevMerge(reader, policy, identity, repositoryPolicy);
  if (!scope) throw new CliError("Dev merge execution is disabled by central policy.", 75);
  const current = await verifyDevMergeAdmission(
    reader,
    scope.repository,
    scope.prNumber,
    scope.headSha,
    scope.baseSha,
    identity.runUrl,
    identity.controlRepository
  );
  if (prCiScopeDescription(current) !== prCiScopeDescription(scope)) {
    throw new CliError("Dev merge scope changed before execution.", 75);
  }
  const result = await merge(scope);
  const writeSha = getJsonString(result, "sha");
  if (!isJsonRecord(result) || result.merged !== true || !shaPattern.test(writeSha)) {
    throw new CliError("GitHub did not confirm the development squash merge.", 75);
  }
  await verifyDevSquashCommit(reader, scope, writeSha);
  await record(scope, writeSha);
}

type QueueTransport = {
  enqueue: () => Promise<string>;
  entry: () => Promise<string>;
  runs: () => Promise<unknown[]>;
  approve: (run: unknown) => Promise<boolean>;
  result: () => Promise<{ merged: true; sha: string } | undefined>;
  wait: () => Promise<void>;
};

/** Never interpret admission to a queue as a completed merge. */
export async function completeQueuedDevMerge(transport: QueueTransport, attempts = 60) {
  const entry = (await transport.entry()) || (await transport.enqueue());
  if (!entry) throw new CliError("Merge queue did not return an entry.", 75);
  let isApproved = false;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = await transport.result();
    if (result) {
      if (!isApproved) throw new CliError("Queue merged before central approval.", 75);
      return result;
    }
    if (!isApproved) {
      if ((await transport.entry()) !== entry) {
        throw new CliError("Merge queue entry changed or was removed.", 75);
      }
      for (const run of await transport.runs()) {
        if (await transport.approve(run)) {
          isApproved = true;
          break;
        }
      }
    }
    if (attempt + 1 < attempts) await transport.wait();
  }
  throw new CliError("Merge queue did not complete within the bounded validation window.", 75);
}

async function executeQueuedDevMerge(
  reader: JsonReader,
  scope: PrCiScope,
  identity: Identity,
  writeToken: string
) {
  const prefix = `repos/${scope.repository}`;
  const pullPath = `${prefix}/pulls/${scope.prNumber}`;
  const context = gateContextsForBranch(loadGateContract(), "dev").merge_validation;
  const pull = await reader.get(pullPath);
  const title = getJsonString(pull, "title").replace(/[\r\n]/g, " ");
  if (!title) throw new CliError("Queue PR identity is unavailable.", 75);
  const description = devGovernanceReceipt(scope, prTitleFingerprint(title));
  const verifyHead = async () => {
    const current = await verifyDevMergeAdmission(
      reader,
      scope.repository,
      scope.prNumber,
      scope.headSha,
      scope.baseSha,
      identity.runUrl,
      identity.controlRepository
    );
    const statuses = await reader.get(`${prefix}/commits/${scope.headSha}/status`);
    const status = latestAttestedStatus(statuses, {
      repository: scope.repository,
      sha: scope.headSha,
      context,
    });
    if (
      prCiScopeDescription(current) !== prCiScopeDescription(scope) ||
      status?.state !== "success" ||
      getJsonString(status, "target_url") !== identity.runUrl ||
      originalStatusDescription(status) !== description
    ) {
      throw new CliError("Queue requires the current signed native head gate.", 75);
    }
  };
  return executeVerifiedDevQueue(
    reader,
    scope,
    writeToken,
    async () => {
      await verifyHead();
      return scope;
    },
    async (sha) => {
      const status = {
        repository: scope.repository,
        sha,
        state: "success" as const,
        context,
        description,
        targetUrl: identity.runUrl,
      };
      await postGithubCommitStatus({
        ...status,
        token: requireToken("status"),
        description: signedStatusDescription(status),
      });
    }
  );
}

/** Queue transport is shared by ordinary and explicitly authorized transfer PRs.
 * Callers must independently revalidate their branch-specific admission before publication. */
export async function executeVerifiedDevQueue(
  reader: JsonReader,
  scope: PrCiScope,
  writeToken: string,
  requireCurrent: () => Promise<PrCiScope>,
  publish: (sha: string) => Promise<void>
) {
  if (scope.targetBranch !== "dev") {
    throw new CliError("Only development queue execution is enrolled.", 75);
  }
  const prefix = `repos/${scope.repository}`;
  const pullPath = `${prefix}/pulls/${scope.prNumber}`;
  const approvedBridge = readFileSync("templates/bridge/notify-action-worker.yml", "utf8");
  const pull = await reader.get(pullPath);
  const nodeId = getJsonString(pull, "node_id");
  if (!nodeId) throw new CliError("Queue PR identity is unavailable.", 75);
  await requireCurrent();
  let queueEntry = "";
  let isIntakeWoken = false;
  const centralEvidence = Symbol("central queue CI evidence");
  const entry = async () => {
    const current = await readManagedQueueEntry(nodeId, scope.headSha, "dev", writeToken);
    if (queueEntry && current !== queueEntry) {
      throw new CliError("Merge queue entry changed.", 75);
    }
    if (current) queueEntry = current;
    return current;
  };
  return completeQueuedDevMerge(
    {
      entry,
      enqueue: async () => {
        queueEntry = await enqueueManagedPull(nodeId, scope.headSha, writeToken);
        return queueEntry;
      },
      runs: async () => {
        if (!isIntakeWoken && (await listPullQueueRefs(reader, scope)).length > 0) {
          isIntakeWoken = true;
          await wakeQueueIntake(scope.repository);
        }
        const bridgeRuns = getJsonArray(
          await reader.get(
            `${prefix}/actions/workflows/notify-action-worker.yml/runs?event=merge_group&status=success&per_page=20`
          ),
          "workflow_runs"
        );
        return [...bridgeRuns, centralEvidence];
      },
      approve: async (run) => {
        const current = await requireCurrent();
        const verify = () =>
          run === centralEvidence
            ? verifyCentralMergeGroupEvidence(
                reader,
                current,
                controlRepositoryOf(),
                requireCurrent
              )
            : verifyMergeGroupRun(reader, current, run, approvedBridge, requireCurrent);
        const group = await verify();
        if (!group) return false;
        if (!(await entry())) throw new CliError("The queue entry could not be verified.", 75);
        if (!(await verify())) return false;
        await publish(group.headSha);
        return true;
      },
      result: async () => {
        const current = await reader.get(pullPath);
        const sha = getJsonString(current, "merge_commit_sha");
        if (isJsonRecord(current) && current.merged === true && shaPattern.test(sha)) {
          return { merged: true, sha };
        }
        if (
          getJsonString(current, "state") !== "open" ||
          !isJsonRecord(current) ||
          getJsonString(current.head, "sha") !== scope.headSha ||
          getJsonString(current.base, "ref") !== scope.targetBranch
        ) {
          throw new CliError("Queue PR changed or closed without a merge.", 75);
        }
        return undefined;
      },
      wait: () => sleep(queueValidationDelayMs),
    },
    queueValidationAttempts
  );
}

async function main(): Promise<void> {
  const protectionToken = takeProtectionReadToken();
  const stage = process.argv[2];
  const identity = {
    repository: process.env.REPOSITORY ?? "",
    prNumber: Number(process.env.PR_NUMBER ?? ""),
    headSha: process.env.HEAD_SHA ?? "",
    baseSha: process.env.BASE_SHA ?? "",
    runUrl: process.env.RUN_URL ?? "",
    controlRepository: process.env.GITHUB_REPOSITORY ?? "",
  };
  const repositoryPolicy: unknown = JSON.parse(readRepositoryPolicyText());
  validateRepositoryCapability(identity.repository, repositoryPolicy, "pr");
  const policy: unknown = JSON.parse(readFileSync("policies/rulesets.json", "utf8"));
  const reader = withProtectionReads(
    statusAwareReader(
      process.env.GITHUB_API_URL ?? "https://api.github.com",
      requireToken("control"),
      requireToken("status")
    ),
    protectionToken,
    [identity.repository]
  );
  if (stage === "authorize") {
    const scope = await authorizeDevMerge(reader, policy, identity, repositoryPolicy);
    if (!scope) {
      console.log(
        "::warning::Dev merge is disabled by central policy; review repository capability and protection."
      );
    }
    await appendLines(process.env.GITHUB_OUTPUT, [`enabled=${Boolean(scope)}`]);
    return;
  }
  if (
    stage !== "execute" ||
    !devMergePolicyEnabled(
      policy,
      identity.repository,
      identity.controlRepository,
      repositoryPolicy
    )
  ) {
    throw new CliError("Dev merge execution is not authorized.", 75);
  }
  const writeToken = process.env.AW_MERGE_WRITE_TOKEN ?? "";
  if (!writeToken) throw new CliError("Scoped development merge token required.", 77);
  await executeDevMerge(
    reader,
    policy,
    identity,
    (scope) =>
      devMergeQueueRule(policy, scope.repository, repositoryPolicy)
        ? executeQueuedDevMerge(reader, scope, identity, writeToken)
        : squashManagedPull(scope.repository, scope.prNumber, scope.headSha, writeToken),
    async (scope, sha) => {
      const status = {
        repository: scope.repository,
        sha,
        state: "success" as const,
        context: devMergeReceiptContext,
        description: `merge-v1=${scope.mergeSha}`,
        targetUrl: identity.runUrl,
      };
      await postGithubCommitStatus({
        ...status,
        token: requireToken("status"),
        description: signedStatusDescription(status),
      });
    },
    repositoryPolicy
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
