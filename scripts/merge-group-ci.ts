import { mergeGroupHeadRefPattern } from "./ci-scope-receipt.ts";
import { getGithubJson, getGithubJsonIfExists, getJsonString, isJsonRecord } from "./github-api.ts";
import { appendLines, CliError, handleError, isMain, parseJson } from "./runtime-command.ts";

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const shaPattern = /^[0-9a-f]{40}$/;
const requestIdPattern = /^[A-Za-z0-9._-]{1,200}$/;

export type MergeGroupCiRequest = Readonly<{
  repository: string;
  targetBranch: string;
  headRef: string;
  baseSha: string;
  headSha: string;
  requestId: string;
}>;

type Reader = { get(path: string): Promise<unknown> };

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The bridge payload only wakes Central CI; every identity is checked before it is trusted. */
export function parseMergeGroupCiRequest(payload: unknown): MergeGroupCiRequest {
  if (!isJsonRecord(payload) || payload.schema_version !== "1") {
    throw new CliError("Unsupported merge group CI request.", 64);
  }
  const repository = text(payload.repository);
  const headRef = text(payload.head_ref);
  const headSha = text(payload.head_sha);
  const baseSha = text(payload.merge_group_base_sha);
  const requestId = text(payload.request_id);
  const targetBranch = mergeGroupHeadRefPattern.exec(headRef)?.[1] ?? "";
  if (
    !repositoryPattern.test(repository) ||
    repository.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    throw new CliError("Invalid merge group CI repository.", 64);
  }
  if (!targetBranch || text(payload.target_branch) !== targetBranch) {
    throw new CliError("Merge group head_ref does not match its target branch.", 64);
  }
  if (!shaPattern.test(headSha) || !shaPattern.test(baseSha) || headSha === baseSha) {
    throw new CliError("Merge group CI requires distinct full base and head SHAs.", 64);
  }
  if (!requestIdPattern.test(requestId)) {
    throw new CliError("Invalid merge group CI request_id.", 64);
  }
  return { repository, targetBranch, headRef, baseSha, headSha, requestId };
}

async function readQueueHead(reader: Reader, path: string, headRef: string): Promise<string> {
  const ref = await getGithubJsonIfExists(path, (item) => reader.get(item));
  if (!isJsonRecord(ref) || ref.ref !== headRef || getJsonString(ref.object, "type") !== "commit") {
    return "";
  }
  return getJsonString(ref.object, "sha");
}

/** True only while the queue ref still points at the exact combined commit built on base. */
export async function verifyLiveMergeGroup(
  reader: Reader,
  request: MergeGroupCiRequest
): Promise<boolean> {
  const prefix = `repos/${request.repository}`;
  const refPath = `${prefix}/git/ref/${request.headRef.slice("refs/".length)}`;
  if ((await readQueueHead(reader, refPath, request.headRef)) !== request.headSha) return false;
  const commit = await getGithubJsonIfExists(`${prefix}/git/commits/${request.headSha}`, (item) =>
    reader.get(item)
  );
  if (
    !isJsonRecord(commit) ||
    commit.sha !== request.headSha ||
    !Array.isArray(commit.parents) ||
    ![1, 2].includes(commit.parents.length) ||
    getJsonString(commit.parents[0], "sha") !== request.baseSha
  ) {
    return false;
  }
  // A rebuild between the reads replaces the ref; the pinned commit must still be queued.
  return (await readQueueHead(reader, refPath, request.headRef)) === request.headSha;
}

async function main(): Promise<void> {
  const request = parseMergeGroupCiRequest(
    parseJson(process.env.PAYLOAD ?? "", "Merge group CI payload is not JSON.", 64)
  );
  const token = process.env.GH_TOKEN ?? "";
  if (!token) throw new CliError("GH_TOKEN is required to re-read the merge group.", 77);
  const live = await verifyLiveMergeGroup({ get: (path) => getGithubJson(path, token) }, request);
  if (!live) {
    console.log(
      "::notice::Merge group was rebuilt or removed; the stale queue commit is not tested."
    );
  }
  await appendLines(process.env.GITHUB_OUTPUT, [
    `repository=${request.repository}`,
    "pr_number=0",
    `target_branch=${request.targetBranch}`,
    `base_sha=${request.baseSha}`,
    `head_sha=${request.headSha}`,
    `control_ref=${request.headSha}`,
    `merge_group_ref=${request.headRef}`,
    `should_run=${live}`,
  ]);
  console.log(`Merge group CI request resolved: ${request.targetBranch}, live=${live}`);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
