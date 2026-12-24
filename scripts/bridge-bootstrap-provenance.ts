import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeGithubContent,
  type GithubReader,
  getGithubJsonIfExists,
  getJsonArray,
  getJsonNumber,
  getJsonString,
  isJsonRecord,
} from "./github-api.ts";
import { CliError } from "./runtime-command.ts";
import {
  type ApprovalEntry,
  assertApprovedBridgeTemplate,
  bridgePath,
  trustedScriptPath,
} from "./verify-bridge-bootstrap.ts";

const workerRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const shaPattern = /^[0-9a-f]{40}$/;

function commitParents(commit: unknown): string[] {
  if (!isJsonRecord(commit)) return [];
  return getJsonArray(commit, "parents").map((parent) => getJsonString(parent, "sha"));
}

/**
 * A public repository whose trusted CI script is absent on the merged PR base
 * may prove provenance only through the exact approved notification bridge.
 * The merged commit must be the two-parent GitHub merge of that PR and must
 * change no file other than the newly added, byte-identical approved template.
 */
export async function verifyBridgeBootstrapProvenance(
  reader: Pick<GithubReader, "get">,
  repository: string,
  targetBranch: string,
  mainSha: string,
  commit: unknown,
  prNumber: number,
  prHeadSha: string,
  repositoryIsPublic: boolean
): Promise<boolean> {
  if (!repositoryIsPublic) return false;
  const parents = commitParents(commit);
  if (parents.length !== 2 || parents[1] !== prHeadSha) return false;
  const baseSha = parents[0];
  if (!baseSha || !shaPattern.test(baseSha)) return false;
  const existingScript = await getGithubJsonIfExists(
    `repos/${repository}/contents/${trustedScriptPath}?ref=${baseSha}`,
    (path) => reader.get(path)
  );
  if (existingScript !== undefined) return false;

  const pull = await reader.get(`repos/${repository}/pulls/${prNumber}`);
  const base = isJsonRecord(pull) ? pull.base : undefined;
  const head = isJsonRecord(pull) ? pull.head : undefined;
  if (
    !isJsonRecord(pull) ||
    getJsonNumber(pull, "number") !== prNumber ||
    getJsonString(pull, "state") !== "closed" ||
    pull.merged !== true ||
    getJsonString(pull, "merged_at") === "" ||
    getJsonString(pull, "merge_commit_sha") !== mainSha ||
    getJsonString(base, "ref") !== targetBranch ||
    getJsonString(base, "sha") !== baseSha ||
    getJsonString(head, "sha") !== prHeadSha
  ) {
    throw new CliError(
      "Trusted bridge bootstrap pull request facts do not match the merged main commit.",
      65
    );
  }

  const comparison = await reader.get(
    `repos/${repository}/compare/${baseSha}...${prHeadSha}`
  );
  const files = isJsonRecord(comparison)
    ? getJsonArray(comparison, "files").filter(isJsonRecord)
    : [];
  const mergeBase = isJsonRecord(comparison) ? comparison.merge_base_commit : undefined;
  if (
    getJsonString(comparison, "status") !== "ahead" ||
    getJsonString(mergeBase, "sha") !== baseSha ||
    files.length !== 1 ||
    getJsonString(files[0], "filename") !== bridgePath ||
    getJsonString(files[0], "status") !== "added"
  ) {
    throw new CliError(
      "Trusted bridge bootstrap accepts only the newly added approved bridge file.",
      65
    );
  }

  const [policy, template, content] = await Promise.all([
    readFile(join(workerRoot, "policies/security.json"), "utf8").then((text) => {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new CliError("Trusted bootstrap security policy is unavailable.", 65);
      }
    }),
    readFile(join(workerRoot, "templates/bridge/notify-action-worker.yml"), "utf8"),
    reader.get(`repos/${repository}/contents/${bridgePath}?ref=${prHeadSha}`),
  ]);
  const approvals =
    isJsonRecord(policy) && Array.isArray(policy.approved_workflows)
      ? (policy.approved_workflows as ApprovalEntry[])
      : undefined;
  if (!approvals) {
    throw new CliError("Trusted bootstrap security policy is unavailable.", 65);
  }
  if (
    !isJsonRecord(content) ||
    getJsonString(content, "type") !== "file" ||
    getJsonString(content, "encoding") !== "base64" ||
    getJsonString(content, "sha") !== getJsonString(files[0], "sha")
  ) {
    throw new CliError("Trusted bootstrap bridge content is invalid.", 65);
  }
  const candidate = decodeGithubContent(content, "Trusted bootstrap bridge content is invalid.");
  assertApprovedBridgeTemplate(template, candidate, approvals);
  return true;
}
