import { readFile } from "node:fs/promises";
import { getJsonString, isJsonRecord, type JsonRecord } from "./github-api.ts";
import {
  type GateContract,
  gateContextsForBranch,
  loadGateContract,
} from "./governance-gate-contract.ts";
import { appendLines, CliError, handleError, isMain, parseJson } from "./runtime-command.ts";

export const activeBranches = ["main", "dev", "next"] as const;
export type ActiveBranch = (typeof activeBranches)[number];
export type CiEventType = "pull_request" | "merge_group" | "push";
export type ValidationScope = "pull-request-merge" | "merge-group" | "branch-push";

export type CiEventInput = {
  eventName: string;
  payload: unknown;
  repository: string;
  ref: string;
  sha: string;
  policyRevision: string;
};

export type CiEvent = {
  repository: string;
  event_type: CiEventType;
  target_branch: ActiveBranch;
  base_sha: string;
  head_sha: string;
  validation_sha: string;
  validation_scope: ValidationScope;
  policy_revision: string;
  check_context: string;
};

type EventFacts = Pick<
  CiEvent,
  "event_type" | "target_branch" | "base_sha" | "head_sha" | "validation_sha" | "validation_scope"
>;

const shaPattern = /^[0-9a-f]{40}$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const branchRefPrefix = "refs/heads/";
const queueRefPattern =
  /^refs\/heads\/gh-readonly-queue\/(main|dev|next)\/pr-[1-9][0-9]*-[0-9a-f]{40}$/;

function reject(reason: string): never {
  throw new CliError(`Untrusted CI event: ${reason}`, 65);
}

function requireRecord(value: unknown, field: string): JsonRecord {
  if (!isJsonRecord(value)) reject(`${field} is missing.`);
  return value;
}

function requireSha(value: unknown, field: string): string {
  if (typeof value !== "string" || !shaPattern.test(value)) {
    reject(`${field} must be a full commit SHA.`);
  }
  return value;
}

export function isActiveBranch(value: string): value is ActiveBranch {
  return (activeBranches as readonly string[]).includes(value);
}

function requireActiveBranch(value: string, field: string): ActiveBranch {
  if (!isActiveBranch(value)) reject(`${field} is not an active branch.`);
  return value;
}

function pullRequestFacts(payload: JsonRecord, repository: string, runSha: string): EventFacts {
  const pull = requireRecord(payload.pull_request, "pull_request");
  const base = requireRecord(pull.base, "pull_request.base");
  const head = requireRecord(pull.head, "pull_request.head");
  if (getJsonString(base.repo, "full_name") !== repository) {
    reject("pull request base repository does not match the run repository.");
  }
  return {
    event_type: "pull_request",
    target_branch: requireActiveBranch(getJsonString(base, "ref"), "pull_request.base.ref"),
    base_sha: requireSha(base.sha, "pull_request.base.sha"),
    head_sha: requireSha(head.sha, "pull_request.head.sha"),
    validation_sha: runSha,
    validation_scope: "pull-request-merge",
  };
}

// A merge group carries no pull_request object; every fact comes from the queue payload.
function mergeGroupFacts(payload: JsonRecord, ref: string, runSha: string): EventFacts {
  if (payload.action !== "checks_requested") {
    reject("merge group action must be checks_requested.");
  }
  const group = requireRecord(payload.merge_group, "merge_group");
  const headRef = getJsonString(group, "head_ref");
  const targetBranch = requireActiveBranch(
    queueRefPattern.exec(headRef)?.[1] ?? "",
    "merge group head ref"
  );
  if (getJsonString(group, "base_ref") !== `${branchRefPrefix}${targetBranch}`) {
    reject("merge group base ref does not match the queue target.");
  }
  if (ref !== headRef) reject("run ref does not match the merge group head ref.");
  const headSha = requireSha(group.head_sha, "merge_group.head_sha");
  if (getJsonString(group.head_commit, "id") !== headSha) {
    reject("merge group head commit does not match its head SHA.");
  }
  if (runSha !== headSha) reject("run commit is not the merge group head.");
  return {
    event_type: "merge_group",
    target_branch: targetBranch,
    base_sha: requireSha(group.base_sha, "merge_group.base_sha"),
    head_sha: headSha,
    validation_sha: headSha,
    validation_scope: "merge-group",
  };
}

function pushFacts(payload: JsonRecord, ref: string, runSha: string): EventFacts {
  if (getJsonString(payload, "ref") !== ref || !ref.startsWith(branchRefPrefix)) {
    reject("push ref is not the run branch.");
  }
  const targetBranch = requireActiveBranch(ref.slice(branchRefPrefix.length), "push ref");
  const headSha = requireSha(payload.after, "push after");
  if (headSha !== runSha) reject("run commit is not the pushed head.");
  return {
    event_type: "push",
    target_branch: targetBranch,
    base_sha: requireSha(payload.before, "push before"),
    head_sha: headSha,
    validation_sha: headSha,
    validation_scope: "branch-push",
  };
}

function eventFacts(input: CiEventInput, payload: JsonRecord, runSha: string): EventFacts {
  switch (input.eventName) {
    case "pull_request":
      return pullRequestFacts(payload, input.repository, runSha);
    case "merge_group":
      return mergeGroupFacts(payload, input.ref, runSha);
    case "push":
      return pushFacts(payload, input.ref, runSha);
  }
  reject("event type is not a validation event.");
}

export function normalizeCiEvent(input: CiEventInput, contract: GateContract): CiEvent {
  if (!repositoryPattern.test(input.repository)) {
    reject("repository must use owner/name format.");
  }
  const runSha = requireSha(input.sha, "run commit");
  const policyRevision = requireSha(input.policyRevision, "policy revision");
  const payload = requireRecord(input.payload, "event payload");
  if (getJsonString(payload.repository, "full_name") !== input.repository) {
    reject("payload repository does not match the run repository.");
  }
  const facts = eventFacts(input, payload, runSha);
  return {
    repository: input.repository,
    ...facts,
    policy_revision: policyRevision,
    check_context: gateContextsForBranch(contract, facts.target_branch).merge_validation,
  };
}

export function ciEventOutputLines(event: CiEvent): string[] {
  return Object.entries(event).map(([key, value]) => `${key}=${value}`);
}

async function main(): Promise<void> {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) throw new CliError("GITHUB_EVENT_PATH is required.", 64);
  const payload = parseJson(await readFile(eventPath, "utf8"), "Event payload is not valid JSON.");
  const event = normalizeCiEvent(
    {
      eventName: process.env.GITHUB_EVENT_NAME ?? "",
      payload,
      repository: process.env.GITHUB_REPOSITORY ?? "",
      ref: process.env.GITHUB_REF ?? "",
      sha: process.env.GITHUB_SHA ?? "",
      policyRevision: process.env.AW_POLICY_REVISION ?? "",
    },
    loadGateContract()
  );
  if (process.env.GITHUB_OUTPUT) {
    await appendLines(process.env.GITHUB_OUTPUT, ciEventOutputLines(event));
  }
  console.log(JSON.stringify(event));
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
