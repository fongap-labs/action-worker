import { runtimeOperationFence, withDispatchControlReceipt } from "./global-operation-control.ts";
import { requireStatusToken } from "./control-token.ts";
import { parseTaskSourceManifest } from "./dispatch-scheduled-tasks.ts";
import {
  decodeGithubContent,
  getGithubJsonIfExists,
  getJsonString,
  githubEnvironment,
  isJsonRecord,
  statusAwareReader,
} from "./github-api.ts";
import { prefetchTaskSourceRepositories } from "./graphql-prefetch.ts";
import { trustedIntakeTarget } from "./intake-event-scope.ts";
import { readRepositoryPolicyText, repositoriesForCapability } from "./repository-policy.ts";
import { CliError, handleError, isMain, parseJson, runCommand } from "./runtime-command.ts";
import { hasValidStatusAttestation } from "./status-attestation.ts";
import { parseStatusSigningKeys } from "./status-signing-keys.ts";

type GithubSource = {
  get(path: string): Promise<unknown>;
};

type Dispatch = (repository: string, beforeSha: string, headSha: string) => Promise<void>;

export type TaskIntakeResult = {
  repositories: number;
  push_enabled: number;
  dispatched: number;
  in_flight: number;
  already_processed: number;
};

const shaPattern = /^[0-9a-f]{40}$/;
const zeroSha = "0".repeat(40);

function latestTaskStatus(value: unknown, repository: string, sha: string): string {
  if (!isJsonRecord(value) || !Array.isArray(value.statuses)) {
    throw new CliError("GitHub commit status response is invalid.", 65);
  }
  const latest = value.statuses
    .filter((item) => isJsonRecord(item) && getJsonString(item, "context") === "Task Source")
    .sort((left, right) =>
      getJsonString(right, "created_at").localeCompare(getJsonString(left, "created_at"))
    )[0];
  if (
    isJsonRecord(latest) &&
    hasValidStatusAttestation(latest, { repository, sha, context: "Task Source" })
  ) {
    return getJsonString(latest, "state");
  }
  return "";
}

function taskState(
  value: unknown,
  repository: string,
  sha: string
): "dispatch" | "in-flight" | "processed" {
  const state = latestTaskStatus(value, repository, sha);
  if (state === "pending") return "in-flight";
  if (state === "success") return "processed";
  return "dispatch";
}

async function defaultHead(
  source: GithubSource,
  repository: string
): Promise<{ head_sha: string; before_sha: string }> {
  const repo = await source.get(`repos/${repository}`);
  if (!isJsonRecord(repo)) {
    throw new CliError(`GitHub repository response is invalid: ${repository}.`, 65);
  }
  const branch = getJsonString(repo, "default_branch");
  if (!branch) {
    throw new CliError(`Repository default branch is unavailable: ${repository}.`, 65);
  }

  const commit = await source.get(`repos/${repository}/commits/${branch}`);
  if (!isJsonRecord(commit)) {
    throw new CliError(`GitHub commit response is invalid: ${repository}.`, 65);
  }
  const headSha = getJsonString(commit, "sha");
  if (!shaPattern.test(headSha)) {
    throw new CliError(`Repository default head SHA is invalid: ${repository}.`, 65);
  }

  let beforeSha = zeroSha;
  if (Array.isArray(commit.parents) && commit.parents.length > 0) {
    const parent = commit.parents[0];
    if (!isJsonRecord(parent)) {
      throw new CliError(`Repository default head parent is invalid: ${repository}.`, 65);
    }
    beforeSha = getJsonString(parent, "sha");
    if (!shaPattern.test(beforeSha)) {
      throw new CliError(`Repository default head parent SHA is invalid: ${repository}.`, 65);
    }
  }

  return { head_sha: headSha, before_sha: beforeSha };
}

export async function scanTaskSources(
  policyValue: unknown,
  source: GithubSource,
  dispatch: Dispatch,
  excludedRepository = "",
  onlyRepository = ""
): Promise<TaskIntakeResult> {
  const repositories = repositoriesForCapability(policyValue, "task").filter(
    (repository) =>
      repository !== excludedRepository && (!onlyRepository || repository === onlyRepository)
  );
  const result: TaskIntakeResult = {
    repositories: repositories.length,
    push_enabled: 0,
    dispatched: 0,
    in_flight: 0,
    already_processed: 0,
  };

  for (const repository of repositories) {
    const facts = await defaultHead(source, repository);
    const manifestPath = `repos/${repository}/contents/.github/task-source.json?ref=${facts.head_sha}`;
    const manifestValue = await getGithubJsonIfExists(manifestPath, source.get);
    if (manifestValue === undefined) {
      continue;
    }

    const manifest = parseTaskSourceManifest(
      parseJson(
        decodeGithubContent(manifestValue, "GitHub task source manifest response is invalid."),
        `Task source manifest must be valid JSON: ${repository}.`,
        65
      )
    );
    if (!manifest.push) {
      continue;
    }
    result.push_enabled += 1;

    const status = await source.get(`repos/${repository}/commits/${facts.head_sha}/status`);
    const state = taskState(status, repository, facts.head_sha);
    if (state === "in-flight") {
      result.in_flight += 1;
      continue;
    }
    if (state === "processed") {
      result.already_processed += 1;
      continue;
    }

    await dispatch(repository, facts.before_sha, facts.head_sha);
    result.dispatched += 1;
  }

  return result;
}

async function dispatchTaskSource(
  controlRepository: string,
  token: string,
  repository: string,
  beforeSha: string,
  headSha: string,
  controlReceipt?: string
): Promise<void> {
  const safeRepository = repository.replace(/[^A-Za-z0-9_.-]/g, "-");
  const body = {
    event_type: "run-task-source",
    client_payload: {
      schema_version: "1",
      request_id: `task-intake:${safeRepository}:${headSha.slice(0, 12)}`,
      repository,
      mode: "push",
      project: "",
      before_sha: beforeSha,
      head_sha: headSha,
    },
  };
  await runCommand(
    "gh",
    ["api", "--method", "POST", `repos/${controlRepository}/dispatches`, "--input", "-"],
    {
      env: githubEnvironment(token),
      input: withDispatchControlReceipt(JSON.stringify(body), controlReceipt),
      timeoutMs: 30_000,
      maxBuffer: 1024 * 1024,
    }
  );
}

/** Never turn missing verification keys into repeated task dispatches. */
export function assertTaskSourceSigningReady(raw: string): void {
  if (!parseStatusSigningKeys(raw)) {
    throw new CliError("AW_STATUS_KEYRING is required to verify Task Source statuses.", 77);
  }
}

async function main(): Promise<void> {
  const controlReceipt = process.env.AW_GLOBAL_CONTROL_RECEIPT;
  const beforePrivilege = runtimeOperationFence("scheduler-dispatch");
  const policyRaw = readRepositoryPolicyText() ?? "";
  const controlToken = process.env.AW_CONTROL_TOKEN ?? "";
  assertTaskSourceSigningReady(process.env.AW_STATUS_KEYRING ?? "");
  const statusToken = requireStatusToken();
  const ingressToken = process.env.AW_DISPATCH_API_TOKEN ?? "";
  const controlRepository = process.env.AW_CONTROL_REPOSITORY ?? "";
  const apiUrl = process.env.GITHUB_API_URL ?? "https://api.github.com";
  if (!policyRaw || !controlToken || !ingressToken || !controlRepository) {
    throw new CliError(
      "AW_REPOSITORY_POLICY, AW_CONTROL_TOKEN, AW_DISPATCH_API_TOKEN, and AW_CONTROL_REPOSITORY are required.",
      64
    );
  }

  const policy = parseJson(policyRaw, "AW_REPOSITORY_POLICY must be valid JSON.", 65);
  const target = trustedIntakeTarget(policy, process.env.AW_INTAKE_TARGET_REPOSITORY ?? "");
  const baseReader = statusAwareReader(apiUrl, controlToken, statusToken);
  let reader = baseReader;
  try {
    const scoped = repositoriesForCapability(policy, "task").filter(
      (repository) =>
        repository !== controlRepository && (!target || repository === target)
    );
    reader = (await prefetchTaskSourceRepositories(baseReader, scoped)).reader;
  } catch {
    console.warn("::notice::GraphQL task-source prefetch unavailable; using REST reads.");
  }
  const result = await scanTaskSources(
    policy,
    {
      get: async (path) => await reader.get(path),
    },
    async (repository, beforeSha, headSha) => {
      await beforePrivilege();
      await dispatchTaskSource(controlRepository, ingressToken, repository, beforeSha, headSha, controlReceipt);
    },
    controlRepository,
    target
  );
  console.log(JSON.stringify(result));
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
