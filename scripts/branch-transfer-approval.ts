import {
  mergeGroupBootstrapPath,
  mergeGroupBootstrapRequestMarker,
} from "./branch-transfer-protocol.ts";
import { branchAuthorizationWorkflow } from "./dev-bootstrap-authorization.ts";
import { getJsonNumber, getJsonString, isJsonRecord } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";

type Reader = { get(path: string): Promise<unknown> };

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const loginPattern = /^[A-Za-z0-9-]{1,39}$/;

/** Explicit manual dispatch by the same current human-account administrator on both repositories. */
export async function assertManualBranchAuthorization(
  reader: Reader,
  controlRepository: string,
  repository: string,
  runId: number,
  attempt: number,
  canSelfBootstrap = false,
  expectedWorkflow = branchAuthorizationWorkflow
): Promise<void> {
  if (
    !repositoryPattern.test(controlRepository) ||
    !repositoryPattern.test(repository) ||
    (repository === controlRepository && !canSelfBootstrap) ||
    !Number.isSafeInteger(runId) ||
    runId < 1 ||
    attempt !== 1
  ) {
    throw new CliError("Branch authorization requires a fresh manual run.", 75);
  }
  const run = await reader.get(`repos/${controlRepository}/actions/runs/${runId}`);
  if (
    !isJsonRecord(run) ||
    getJsonNumber(run, "id") !== runId ||
    getJsonNumber(run, "run_attempt") !== attempt ||
    getJsonString(run.repository, "full_name") !== controlRepository ||
    getJsonString(run, "event") !== "workflow_dispatch" ||
    getJsonString(run, "head_branch") !== "main" ||
    getJsonString(run, "path") !== expectedWorkflow ||
    getJsonString(run, "status") !== "in_progress"
  ) {
    throw new CliError("Branch authorization requires the current trusted manual run.", 75);
  }
  const actorId = getJsonNumber(run.actor, "id");
  const login = getJsonString(run.actor, "login");
  if (
    !loginPattern.test(login) ||
    !Number.isSafeInteger(actorId) ||
    actorId < 1 ||
    getJsonString(run.actor, "type") !== "User" ||
    getJsonString(run.triggering_actor, "type") !== "User" ||
    getJsonNumber(run.triggering_actor, "id") !== actorId ||
    getJsonString(run.triggering_actor, "login") !== login
  ) {
    throw new CliError("Branch authorization requires an explicit user administrator.", 77);
  }
  for (const target of new Set([controlRepository, repository])) {
    const permission = await reader.get(`repos/${target}/collaborators/${login}/permission`);
    if (
      !isJsonRecord(permission) ||
      getJsonString(permission, "permission") !== "admin" ||
      getJsonNumber(permission.user, "id") !== actorId ||
      getJsonString(permission.user, "login") !== login ||
      getJsonString(permission.user, "type") !== "User"
    ) {
      throw new CliError("Branch authorization requires current administrator access.", 77);
    }
  }
}

type HumanActor = { id: number; login: string; type: "User" };

function humanActor(value: unknown): HumanActor | undefined {
  if (!isJsonRecord(value) || getJsonString(value, "type") !== "User") return undefined;
  const id = getJsonNumber(value, "id");
  const login = getJsonString(value, "login");
  if (!Number.isSafeInteger(id) || id < 1 || !loginPattern.test(login)) return undefined;
  return { id, login, type: "User" };
}

function sameHumanActor(left: unknown, right: unknown): boolean {
  const a = humanActor(left);
  const b = humanActor(right);
  return Boolean(a && b && a.id === b.id && a.login === b.login);
}

async function requireRepositoryAdministrators(
  reader: Reader,
  controlRepository: string,
  repository: string,
  actor: HumanActor
): Promise<void> {
  for (const target of new Set([controlRepository, repository])) {
    const permission = await reader.get(
      "repos/" + target + "/collaborators/" + actor.login + "/permission"
    );
    if (
      !isJsonRecord(permission) ||
      getJsonString(permission, "permission") !== "admin" ||
      !sameHumanActor(permission.user, actor)
    ) {
      throw new CliError("Branch authorization requires current administrator access.", 77);
    }
  }
}

/**
 * A repository_dispatch may authorize only the explicitly marked bootstrap request whose
 * trusted source PR workflow was started by the same current human administrator.
 */
export async function assertAutomaticBootstrapTransferAuthorization(
  reader: Reader,
  options: {
    controlRepository: string;
    repository: string;
    prNumber: number;
    sourceSha: string;
    promotionPath: string;
    requestId: string;
    runId: number;
    attempt: number;
  }
): Promise<void> {
  const {
    controlRepository,
    repository,
    prNumber,
    sourceSha,
    promotionPath,
    requestId,
    runId,
    attempt,
  } = options;
  const request = /^pr-([1-9][0-9]*)-([1-9][0-9]*)-([1-9][0-9]*)-([1-9][0-9]*)$/.exec(requestId);
  if (
    controlRepository !== "fongap-labs/action-worker" ||
    !repositoryPattern.test(repository) ||
    repository === controlRepository ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1 ||
    !/^[0-9a-f]{40}$/.test(sourceSha) ||
    promotionPath !== mergeGroupBootstrapPath ||
    !request ||
    Number(request[2]) !== prNumber ||
    Number(request[4]) !== 1 ||
    !Number.isSafeInteger(runId) ||
    runId < 1 ||
    attempt !== 1
  ) {
    throw new CliError("Automatic transfer requires an exact bootstrap request.", 75);
  }

  const dispatchRun = await reader.get("repos/" + controlRepository + "/actions/runs/" + runId);
  const actor = humanActor(isJsonRecord(dispatchRun) ? dispatchRun.actor : undefined);
  if (
    !isJsonRecord(dispatchRun) ||
    getJsonNumber(dispatchRun, "id") !== runId ||
    getJsonNumber(dispatchRun, "run_attempt") !== attempt ||
    getJsonString(dispatchRun.repository, "full_name") !== controlRepository ||
    getJsonString(dispatchRun, "event") !== "repository_dispatch" ||
    getJsonString(dispatchRun, "head_branch") !== "main" ||
    getJsonString(dispatchRun, "path") !== ".github/workflows/handle-pr-dispatch.yml" ||
    getJsonString(dispatchRun, "status") !== "in_progress" ||
    !actor ||
    !sameHumanActor(dispatchRun.triggering_actor, actor)
  ) {
    throw new CliError("Automatic transfer requires the current trusted dispatcher run.", 75);
  }

  const pull = await reader.get("repos/" + repository + "/pulls/" + prNumber);
  const head = isJsonRecord(pull) && isJsonRecord(pull.head) ? pull.head : {};
  const base = isJsonRecord(pull) && isJsonRecord(pull.base) ? pull.base : {};
  const headRepository = isJsonRecord(head.repo) ? head.repo : {};
  const baseRepository = isJsonRecord(base.repo) ? base.repo : {};
  const targetRepositoryId = getJsonNumber(headRepository, "id");
  if (
    !isJsonRecord(pull) ||
    getJsonNumber(pull, "number") !== prNumber ||
    getJsonString(pull, "state") !== "open" ||
    pull.draft !== false ||
    getJsonString(head, "ref") !== "dev" ||
    getJsonString(head, "sha") !== sourceSha ||
    getJsonString(base, "ref") !== "main" ||
    getJsonString(headRepository, "full_name") !== repository ||
    getJsonString(baseRepository, "full_name") !== repository ||
    !Number.isSafeInteger(targetRepositoryId) ||
    targetRepositoryId < 1 ||
    getJsonNumber(baseRepository, "id") !== targetRepositoryId ||
    Number(request[1]) !== targetRepositoryId ||
    !sameHumanActor(pull.user, actor) ||
    !getJsonString(pull, "body").includes(mergeGroupBootstrapRequestMarker)
  ) {
    throw new CliError(
      "Automatic transfer PR no longer matches the authorized bootstrap request.",
      75
    );
  }

  const sourceRunId = Number(request[3]);
  const sourceRunAttempt = Number(request[4]);
  if (!Number.isSafeInteger(sourceRunId) || sourceRunId < 1) {
    throw new CliError("Automatic transfer source run identity is invalid.", 75);
  }
  const sourceRun = await reader.get("repos/" + repository + "/actions/runs/" + sourceRunId);
  const sourceActor = humanActor(isJsonRecord(sourceRun) ? sourceRun.actor : undefined);
  const sourcePulls =
    isJsonRecord(sourceRun) && Array.isArray(sourceRun.pull_requests)
      ? sourceRun.pull_requests
      : [];
  const linkedPull = sourcePulls.some((candidate) => {
    if (!isJsonRecord(candidate)) return false;
    const sourceHead = isJsonRecord(candidate.head) ? candidate.head : {};
    const sourceBase = isJsonRecord(candidate.base) ? candidate.base : {};
    const sourceHeadRepository = isJsonRecord(sourceHead.repo) ? sourceHead.repo : {};
    const sourceBaseRepository = isJsonRecord(sourceBase.repo) ? sourceBase.repo : {};
    return (
      getJsonNumber(candidate, "number") === prNumber &&
      getJsonString(sourceHead, "ref") === "dev" &&
      getJsonString(sourceHead, "sha") === sourceSha &&
      getJsonString(sourceBase, "ref") === "main" &&
      getJsonNumber(sourceHeadRepository, "id") === targetRepositoryId &&
      getJsonNumber(sourceBaseRepository, "id") === targetRepositoryId
    );
  });
  if (
    !isJsonRecord(sourceRun) ||
    getJsonNumber(sourceRun, "id") !== sourceRunId ||
    getJsonNumber(sourceRun, "run_attempt") !== sourceRunAttempt ||
    getJsonString(sourceRun.repository, "full_name") !== repository ||
    getJsonString(sourceRun, "event") !== "pull_request_target" ||
    getJsonString(sourceRun, "path") !== ".github/workflows/notify-action-worker.yml" ||
    getJsonString(sourceRun, "head_branch") !== "dev" ||
    getJsonString(sourceRun, "head_sha") !== sourceSha ||
    getJsonString(sourceRun, "status") !== "completed" ||
    getJsonString(sourceRun, "conclusion") !== "success" ||
    !sourceActor ||
    !sameHumanActor(sourceRun.triggering_actor, sourceActor) ||
    !sameHumanActor(sourceActor, actor) ||
    !linkedPull
  ) {
    throw new CliError("Automatic transfer source workflow evidence is not trusted.", 75);
  }

  await requireRepositoryAdministrators(reader, controlRepository, repository, actor);
}
