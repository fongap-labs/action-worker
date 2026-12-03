import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { TextDecoder } from "node:util";
import { parseEntry } from "./changelog-release.ts";
import type { JsonReader } from "./ci-evidence.ts";
import { getJsonArray, getJsonString, isJsonRecord } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";

const bridgePath = ".github/workflows/notify-action-worker.yml";
const callerPath = ".github/workflows/private-source-ci.yml";
const changelogPath = "CHANGELOG.md";
const documentPaths = ["AGENTS.md", changelogPath, "CLAUDE.md", "LICENSE", "README.md"];
const paths = [...documentPaths, bridgePath, callerPath];
const shaPattern = /^[0-9a-f]{40}$/;
type Snapshot = ReadonlyMap<string, string>;

function fail(): never {
  throw new CliError(
    "Private documentation transfer or bridge recovery is not an exact approved snapshot.",
    75
  );
}

function content(snapshot: Snapshot, path: string): string {
  const value = snapshot.get(path);
  if (value === undefined) fail();
  return value;
}

async function readSnapshot(
  reader: JsonReader,
  repository: string,
  sha: string,
  isAncestor = false
): Promise<Snapshot> {
  const root = `repos/${repository}`;
  const commit = await reader.get(`${root}/git/commits/${sha}`);
  const treeSha = isJsonRecord(commit) ? getJsonString(commit.tree, "sha") : "";
  if (!shaPattern.test(sha) || getJsonString(commit, "sha") !== sha || !shaPattern.test(treeSha)) {
    fail();
  }
  const tree = await reader.get(`${root}/git/trees/${treeSha}?recursive=1`);
  if (!isJsonRecord(tree) || tree.sha !== treeSha || tree.truncated !== false) fail();
  const blobs = new Map<string, string>();
  for (const entry of getJsonArray(tree, "tree")) {
    const path = getJsonString(entry, "path");
    if (
      getJsonString(entry, "type") === "tree" &&
      getJsonString(entry, "mode") === "040000" &&
      [".github", ".github/workflows"].includes(path)
    ) {
      continue;
    }
    const blob = getJsonString(entry, "sha");
    if (
      !paths.includes(path) ||
      blobs.has(path) ||
      getJsonString(entry, "mode") !== "100644" ||
      getJsonString(entry, "type") !== "blob" ||
      !shaPattern.test(blob)
    ) {
      fail();
    }
    blobs.set(path, blob);
  }
  if (isAncestor ? documentPaths.some((path) => !blobs.has(path)) : blobs.size !== paths.length) {
    fail();
  }
  const policy: unknown = JSON.parse(readFileSync("policies/security.json", "utf8"));
  const approved = getJsonArray(policy, "approved_workflows");
  const result = new Map<string, string>();
  for (const [path, blob] of blobs) {
    const file = await reader.get(`${root}/contents/${path}?ref=${sha}`);
    if (
      !isJsonRecord(file) ||
      file.type !== "file" ||
      file.path !== path ||
      file.sha !== blob ||
      file.encoding !== "base64" ||
      typeof file.content !== "string"
    ) {
      fail();
    }
    const bytes = Buffer.from(file.content.replace(/\s+/g, ""), "base64");
    if (
      bytes.length === 0 ||
      bytes.length > 64 * 1024 ||
      createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") !== blob
    ) {
      fail();
    }
    const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (
      !value.endsWith("\n") ||
      value.includes("\0") ||
      (path.endsWith(".md") && !value.startsWith("# "))
    ) {
      fail();
    }
    if (path === bridgePath || path === callerPath) {
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (
        !approved.some(
          (entry) =>
            getJsonString(entry, "path") === path && getJsonString(entry, "sha256") === digest
        )
      ) {
        fail();
      }
    }
    result.set(path, value);
  }
  return result;
}

function preservesChangelog(base: string, source: string): boolean {
  if (base === source) return true;
  const anchor = "## [Unreleased]\n";
  const before = base.split(anchor);
  const after = source.split(anchor);
  if (before.length !== 2 || after.length !== 2 || before[0] !== after[0]) return false;
  const previous = before[1] ?? "";
  const next = after[1] ?? "";
  if (!next.endsWith(previous)) return false;
  const additions = next
    .slice(0, next.length - previous.length)
    .split("\n")
    .filter(Boolean);
  const policy: unknown = JSON.parse(readFileSync("policies/release.json", "utf8"));
  const categories = getJsonArray(policy, "changelog_categories");
  return (
    additions.length > 0 &&
    additions.every((line) => {
      const entry = parseEntry(line);
      return entry !== null && entry.attributes.length === 0 && categories.includes(entry.category);
    })
  );
}

function hasCompletionBridge(value: string): boolean {
  return /^ {2}workflow_run:$/m.test(value) && /^ {2}private-ci-completed:$/m.test(value);
}

export function verifyPrivateDocsMigration(
  base: Snapshot,
  source: Snapshot,
  ancestor: Snapshot
): void {
  const baseBridge = content(base, bridgePath);
  const sourceBridge = content(source, bridgePath);
  if (
    hasCompletionBridge(baseBridge) ||
    !hasCompletionBridge(sourceBridge) ||
    !preservesChangelog(content(base, changelogPath), content(source, changelogPath)) ||
    content(base, "LICENSE") !== content(source, "LICENSE")
  ) {
    fail();
  }
  for (const path of documentPaths.filter((path) => path !== changelogPath && path !== "LICENSE")) {
    if (
      content(base, path) !== content(source, path) &&
      content(base, path) !== content(ancestor, path)
    ) {
      fail();
    }
  }
}

export async function verifyPrivateDocsTransfer(
  reader: JsonReader,
  repository: string,
  baseSha: string,
  sourceSha: string,
  ancestorSha: string,
  isCurrentPlan = false
): Promise<void> {
  const comparison = await reader.get(`repos/${repository}/compare/${baseSha}...${sourceSha}`);
  if (
    !isJsonRecord(comparison) ||
    !["ahead", "diverged"].includes(getJsonString(comparison, "status")) ||
    getJsonString(comparison.merge_base_commit, "sha") !== ancestorSha
  ) {
    fail();
  }
  const [base, source, ancestor] = await Promise.all([
    readSnapshot(reader, repository, baseSha),
    readSnapshot(reader, repository, sourceSha),
    readSnapshot(reader, repository, ancestorSha, true),
  ]);
  verifyPrivateDocsMigration(base, source, ancestor);
  if (
    isCurrentPlan &&
    content(source, callerPath) !== readFileSync("templates/bridge/private-source-ci.yml", "utf8")
  ) {
    fail();
  }
}

export async function verifyApprovedBridgeWrite(
  reader: JsonReader,
  repository: string,
  baseSha: string,
  writeSha: string
): Promise<void> {
  const commit = await reader.get(`repos/${repository}/git/commits/${writeSha}`);
  if (
    !isJsonRecord(commit) ||
    !Array.isArray(commit.parents) ||
    commit.parents.length !== 1 ||
    getJsonString(commit.parents[0], "sha") !== baseSha
  ) {
    fail();
  }
  const [base, source] = await Promise.all([
    readSnapshot(reader, repository, baseSha),
    readSnapshot(reader, repository, writeSha),
  ]);
  if (
    hasCompletionBridge(content(base, bridgePath)) ||
    !hasCompletionBridge(content(source, bridgePath)) ||
    content(base, changelogPath) === content(source, changelogPath) ||
    !preservesChangelog(content(base, changelogPath), content(source, changelogPath)) ||
    paths.some(
      (path) =>
        path !== bridgePath &&
        path !== changelogPath &&
        content(base, path) !== content(source, path)
    )
  ) {
    fail();
  }
}
