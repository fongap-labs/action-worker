import {
  assertCurrentMergeCiScope,
  assertReadyForAutomaticMerge,
} from "./auto-merge-pr.ts";
import { defaultControlRepository, type JsonReader } from "./ci-evidence.ts";
import { readCurrentPrCiScope } from "./ci-scope-receipt.ts";
import { getJsonString, GithubReader, isJsonRecord } from "./github-api.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";
import {
  verifyCentralMergeGroupEvidence,
  verifyReusablePrCiForQueue,
} from "./merge-group-evidence.ts";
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
  statusToken: string;
  publish?: (status: MergeGroupGateStatus) => Promise<void>;
};

async function publishSignedStatus(status: MergeGroupGateStatus): Promise<void> {
  await postGithubCommitStatus({
    repository: status.repository,
    sha: status.sha,
    state: status.state,
    context: status.context,
    description: signedStatusDescription(status),
    targetUrl: status.targetUrl,
    token: status.token,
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
  const scope = await readCurrentPrCiScope(
    reader,
    repository,
    identity.prNumber,
    prHeadSha,
    options.targetBranch
  );
  if (!scope || scope.baseSha !== options.baseSha) {
    throw new CliError("Merge group PR CI snapshot is no longer current.", 75);
  }
  const statuses = await reader.get(`repos/${repository}/commits/${prHeadSha}/status`);
  const contract = loadGateContract();
  const contexts = gateContextsForBranch(contract, options.targetBranch);
  const governanceStatus = latestAttestedStatus(statuses, {
    repository,
    sha: prHeadSha,
    context: contexts.pr_governance,
  });
  const governanceRunUrl = getJsonString(governanceStatus, "target_url");
  if (!governanceRunUrl) {
    throw new CliError("Merge group PR governance proof is unavailable.", 75);
  }
  const mergeGate = latestAttestedStatus(statuses, {
    repository,
    sha: prHeadSha,
    context: contexts.merge_validation,
  });
  const description = originalStatusDescription(mergeGate);
  if (mergeGate?.state !== "success" || !description) {
    throw new CliError("Merge group requires the current signed PR merge gate.", 75);
  }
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
  let verified = await verifyReusablePrCiForQueue(reader, scope, controlRepository);
  if (!verified) {
    verified = await verifyCentralMergeGroupEvidence(
      reader,
      scope,
      controlRepository,
      async () => scope
    );
  }
  if (!verified || verified.headSha !== options.headSha) {
    throw new CliError("Merge group evidence does not cover the queued commit.", 75);
  }
  const groupStatuses = await reader.get(`repos/${repository}/commits/${options.headSha}/status`);
  const existing = latestAttestedStatus(groupStatuses, {
    repository,
    sha: options.headSha,
    context: contexts.merge_validation,
  });
  if (existing?.state === "success" && originalStatusDescription(existing) === description) {
    return "already-present";
  }
  const status: MergeGroupGateStatus = {
    repository,
    sha: options.headSha,
    state: "success",
    context: contexts.merge_validation,
    description,
    targetUrl: governanceRunUrl,
    token: options.statusToken,
  };
  await (options.publish ?? publishSignedStatus)(status);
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
  const result = await publishMergeGroupGate(reader, {
    repository,
    headSha,
    baseSha,
    targetBranch,
    mergeGroupRef,
    controlRepository: process.env.AW_CONTROL_REPOSITORY || undefined,
    statusToken,
  });
  console.log(JSON.stringify({ gate: "merge_validation", result }));
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
