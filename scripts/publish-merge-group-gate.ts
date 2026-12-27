import {
  assertCurrentMergeCiScope,
  assertReadyForAutomaticMerge,
} from "./auto-merge-pr.ts";
import { defaultControlRepository, type JsonReader } from "./ci-evidence.ts";
import { readCurrentPrCiScope } from "./ci-scope-receipt.ts";
import { getJsonString, GithubReader, isJsonRecord } from "./github-api.ts";
import { runtimeOperationFence } from "./global-operation-control.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";
import {
  verifyLiveQueuedMergeGroupEvidence,
  verifyReusablePrCiForQueue,
} from "./merge-group-evidence.ts";
import { prTitleFingerprint } from "./pr-title-fingerprint.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";
import {
  latestAttestedStatus,
  originalStatusDescription,
  signedStatusDescription,
} from "./status-attestation.ts";
import { postGithubCommitStatus } from "./status-write-retry.ts";

export type QueueGateIdentity = {
  targetBranch: string;
  prNumber: number;
};

/** Extract the PR identity from the immutable merge-group queue ref. */
export function parseQueueGateIdentity(mergeGroupRef: string): QueueGateIdentity {
  const match =
    /^refs\/heads\/gh-readonly-queue\/([^/]+)\/pr-([1-9][0-9]*)-([0-9a-f]{40})$/.exec(
      mergeGroupRef
    );
  if (!match) {
    throw new CliError("Merge group queue identity is invalid.", 65);
  }
  return {
    targetBranch: match[1]!,
    prNumber: Number(match[2]),
  };
}

export type MergeGroupGateStatus = {
  repository: string;
  sha: string;
  state: "success";
  context: string;
  description: string;
  targetUrl: string;
  token: string;
};

export type PublishMergeGroupGateOptions = {
  repository: string;
  headSha: string;
  baseSha: string;
  targetBranch: string;
  mergeGroupRef: string;
  controlRepository?: string;
  activeControlRunUrl?: string;
  statusToken: string;
  publish?: (status: MergeGroupGateStatus) => Promise<void>;
  beforePrivilege?: () => Promise<void>;
};

async function publishSignedStatus(
  status: MergeGroupGateStatus,
  beforePrivilege: () => Promise<void>
): Promise<void> {
  await postGithubCommitStatus({
    repository: status.repository,
    sha: status.sha,
    state: status.state,
    context: status.context,
    description: signedStatusDescription(status),
    targetUrl: status.targetUrl,
    token: status.token,
    beforeWrite: beforePrivilege,
  });
}

/**
 * After central CI succeeds for a live merge-group combined commit, verify the
 * current PR approval, scope and queue evidence and publish the signed queue
 * gate directly. This replaces the merge executor's long Runner polling: the
 * gate is bound only to the group whose queue ref and evidence still match.
 */
export async function publishMergeGroupGate(
  reader: JsonReader,
  options: PublishMergeGroupGateOptions
): Promise<"published" | "already-present"> {
  const identity = parseQueueGateIdentity(options.mergeGroupRef);
  if (identity.targetBranch !== options.targetBranch) {
    throw new CliError("Merge group target branch does not match CI scope.", 65);
  }
  const repository = options.repository;
  const controlRepository = options.controlRepository ?? defaultControlRepository;
  const pull = await reader.get(`repos/${repository}/pulls/${identity.prNumber}`);
  if (!isJsonRecord(pull)) {
    throw new CliError("Merge group pull request is unavailable.", 75);
  }
  const prHeadSha = isJsonRecord(pull.head) ? getJsonString(pull.head, "sha") : "";
  if (!/^[0-9a-f]{40}$/.test(prHeadSha)) {
    throw new CliError("Merge group pull request head SHA is invalid.", 75);
  }
  const pullBaseRef = isJsonRecord(pull.base) ? getJsonString(pull.base, "ref") : "";
  if (
    pull.state !== "open" ||
    pull.merged === true ||
    pull.draft !== false ||
    pull.number !== identity.prNumber ||
    pullBaseRef !== options.targetBranch
  ) {
    throw new CliError(
      "Merge group pull request head SHA is invalid or no longer matches the admitted pull request.",
      75
    );
  }
  const scope = await readCurrentPrCiScope(
    reader,
    repository,
    identity.prNumber,
    prHeadSha,
    options.targetBranch
  );
  const contract = loadGateContract();
  const contexts = gateContextsForBranch(contract, repository, options.targetBranch);
  let description = "";
  let targetUrl = "";
  // Fast reusable path: the queued tree is identical to the already-verified PR snapshot.
  if (scope && scope.baseSha === options.baseSha) {
    const reusable = await verifyReusablePrCiForQueue(reader, scope, controlRepository);
    if (reusable && reusable.headSha === options.headSha) {
      const statuses = await reader.get(`repos/${repository}/commits/${prHeadSha}/status`);
      const governanceStatus = latestAttestedStatus(statuses, {
        repository,
        sha: prHeadSha,
        context: contexts.pr_governance,
      });
      const governanceRunUrl = getJsonString(governanceStatus, "target_url");
      const mergeGate = latestAttestedStatus(statuses, {
        repository,
        sha: prHeadSha,
        context: contexts.merge_validation,
      });
      const reusableDescription = originalStatusDescription(mergeGate);
      if (governanceRunUrl && mergeGate?.state === "success" && reusableDescription) {
        try {
          assertReadyForAutomaticMerge(
            pull,
            statuses,
            repository,
            identity.prNumber,
            prHeadSha,
            options.baseSha,
            governanceRunUrl,
            controlRepository,
            options.targetBranch,
            scope
          );
          await assertCurrentMergeCiScope(
            reader,
            statuses,
            repository,
            identity.prNumber,
            prHeadSha,
            options.baseSha,
            options.targetBranch
          );
          description = reusableDescription;
          targetUrl = governanceRunUrl;
        } catch (error) {
          // A stale PR snapshot falls through to the central queue evidence path below.
          if (!(error instanceof CliError)) throw error;
        }
      }
    }
  }
  // Non-reusable path: central CI tested the live combined queue commit on the current base.
  // GitHub's live queue ref and signed queue-scoped CI Evidence are the authority there; the
  // PR's own snapshot may legitimately lag after the base branch advanced.
  if (!description) {
    const live = await verifyLiveQueuedMergeGroupEvidence(reader, {
      repository,
      targetBranch: options.targetBranch,
      prNumber: identity.prNumber,
      prHeadSha,
      baseSha: options.baseSha,
      headSha: options.headSha,
      mergeGroupRef: options.mergeGroupRef,
      controlRepository,
      activeControlRunUrl: options.activeControlRunUrl,
    });
    if (!live) {
      throw new CliError("Merge group evidence does not cover the queued commit.", 75);
    }
    const title = getJsonString(pull, "title");
    if (!title) {
      throw new CliError("Merge group pull request title is unavailable.", 75);
    }
    const fingerprint = prTitleFingerprint(title);
    description = `title-sha256=${fingerprint} `;
    targetUrl = live.targetUrl;
  }
  const groupStatuses = await reader.get(`repos/${repository}/commits/${options.headSha}/status`);
  const existing = latestAttestedStatus(groupStatuses, {
    repository,
    sha: options.headSha,
    context: contexts.merge_validation,
  });
  // Verify the authority even when a signed success was already present.
  // This does not revoke a gate previously accepted by GitHub.
  const beforePrivilege = options.beforePrivilege ?? runtimeOperationFence("merge");
  if (existing?.state === "success" && originalStatusDescription(existing) === description) {
    await beforePrivilege();
    return "already-present";
  }
  const status: MergeGroupGateStatus = {
    repository,
    sha: options.headSha,
    state: "success",
    context: contexts.merge_validation,
    description,
    targetUrl,
    token: options.statusToken,
  };
  if (options.publish) {
    await beforePrivilege();
    await options.publish(status);
  } else {
    await publishSignedStatus(status, beforePrivilege);
  }
  return "published";
}

async function main(): Promise<void> {
  const repository = process.env.REPOSITORY ?? "";
  const headSha = process.env.HEAD_SHA ?? "";
  const baseSha = process.env.AW_CI_SCOPE_BASE_SHA ?? "";
  const targetBranch = process.env.AW_CI_SCOPE_BRANCH ?? "";
  const mergeGroupRef = process.env.AW_CI_SCOPE_MERGE_GROUP_REF ?? "";
  const readToken = process.env.QUEUE_READ_TOKEN ?? process.env.AW_GATE_READ_TOKEN ?? "";
  const statusToken = process.env.AW_STATUS_API_TOKEN ?? "";
  if (
    !repository ||
    !/^[0-9a-f]{40}$/.test(headSha) ||
    !/^[0-9a-f]{40}$/.test(baseSha) ||
    !targetBranch ||
    !mergeGroupRef ||
    !readToken ||
    !statusToken ||
    !process.env.AW_STATUS_KEYRING
  ) {
    throw new CliError("Merge group gate publication requires complete immutable identity and credentials.", 77);
  }
  const reader = new GithubReader(process.env.GITHUB_API_URL ?? "https://api.github.com", readToken);
  // Extract the dedicated credential before processing any target data.
  const beforePrivilege = runtimeOperationFence("merge");
  const result = await publishMergeGroupGate(reader, {
    beforePrivilege,
    repository,
    headSha,
    baseSha,
    targetBranch,
    mergeGroupRef,
    controlRepository: process.env.AW_CONTROL_REPOSITORY || undefined,
    activeControlRunUrl: process.env.RUN_URL || undefined,
    statusToken,
  });
  console.log(JSON.stringify({ gate: "merge_validation", result }));
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
