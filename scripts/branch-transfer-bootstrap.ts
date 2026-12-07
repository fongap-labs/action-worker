import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { TextDecoder } from "node:util";
import { parse } from "yaml";
import type { JsonReader } from "./ci-evidence.ts";
import { getJsonArray, getJsonString, isJsonRecord } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";

export const mergeGroupBootstrapPath = ".github/workflows/notify-action-worker.yml";

const shaPattern = /^[0-9a-f]{40}$/;

export type TreeEntry = {
  path: string;
  mode: string;
  type: string;
  sha: string;
};

export type DerivedWorkflowTree = {
  baseTreeSha: string;
  baseEntries: TreeEntry[];
  blobSha: string;
  content: string;
};

type TreeWriter = (
  method: "POST",
  path: string,
  body?: unknown
) => Promise<unknown>;

function fail(): never {
  throw new CliError(
    "Workflow promotion is not an exact approved merge-group bootstrap.",
    75
  );
}

function gitBlobSha(content: string): string {
  const bytes = Buffer.from(content, "utf8");
  return createHash("sha1")
    .update("blob " + bytes.length + "\0")
    .update(bytes)
    .digest("hex");
}

function normalizeTreeEntry(value: unknown): TreeEntry {
  if (!isJsonRecord(value)) fail();
  const path = getJsonString(value, "path");
  const type = getJsonString(value, "type");
  const sha = getJsonString(value, "sha");
  let mode = getJsonString(value, "mode");
  if (type === "tree" && (mode === "040000" || mode === "40000")) mode = "40000";
  const validMode =
    (type === "tree" && mode === "40000") ||
    (type === "blob" && ["100644", "100755", "120000"].includes(mode)) ||
    (type === "commit" && mode === "160000");
  if (
    !path ||
    path.startsWith("/") ||
    path.split("/").some((part) => !part || part === "." || part === "..") ||
    !validMode ||
    !shaPattern.test(sha)
  ) {
    fail();
  }
  return { path, mode, type, sha };
}

function readTreeRows(value: unknown, expectedSha: string): TreeEntry[] {
  if (
    !isJsonRecord(value) ||
    getJsonString(value, "sha") !== expectedSha ||
    value.truncated !== false ||
    !Array.isArray(value.tree)
  ) {
    fail();
  }
  const rows = value.tree.map(normalizeTreeEntry);
  const seen = new Set<string>();
  const treePaths = new Set(
    rows.filter((entry) => entry.type === "tree").map((entry) => entry.path)
  );
  for (const entry of rows) {
    if (seen.has(entry.path)) fail();
    seen.add(entry.path);
    const slash = entry.path.lastIndexOf("/");
    const parent = slash < 0 ? "" : entry.path.slice(0, slash);
    if (parent && !treePaths.has(parent)) fail();
  }
  return rows;
}

function sameTreeEntry(left: TreeEntry, right: TreeEntry): boolean {
  return (
    left.path === right.path &&
    left.mode === right.mode &&
    left.type === right.type &&
    left.sha === right.sha
  );
}

function assertOnlyWorkflowChanged(
  baseEntries: TreeEntry[],
  promotedEntries: TreeEntry[],
  path: string,
  expectedBlobSha: string
): void {
  const base = new Map(baseEntries.map((entry) => [entry.path, entry]));
  const promoted = new Map(promotedEntries.map((entry) => [entry.path, entry]));
  if (base.size !== promoted.size || !base.has(path) || !promoted.has(path)) fail();
  const ancestors = new Set<string>();
  const parts = path.split("/");
  for (let index = 1; index < parts.length; index += 1) {
    ancestors.add(parts.slice(0, index).join("/"));
  }
  for (const [entryPath, before] of base) {
    const after = promoted.get(entryPath);
    if (!after || before.mode !== after.mode || before.type !== after.type) fail();
    if (entryPath === path) {
      if (
        before.type !== "blob" ||
        before.mode !== "100644" ||
        after.type !== "blob" ||
        after.mode !== "100644" ||
        after.sha === before.sha ||
        after.sha !== expectedBlobSha
      ) {
        fail();
      }
    } else if (ancestors.has(entryPath) && before.type === "tree") {
      continue;
    } else if (!sameTreeEntry(before, after)) {
      fail();
    }
  }
}

function emptyRecord(value: unknown): boolean {
  return isJsonRecord(value) && Object.keys(value).length === 0;
}

function parseWorkflow(content: string): Record<string, unknown> {
  try {
    const value: unknown = parse(content);
    if (!isJsonRecord(value)) fail();
    return value;
  } catch {
    return fail();
  }
}

function hasNoTopLevelEnvironment(workflow: Record<string, unknown>): boolean {
  return !Object.prototype.hasOwnProperty.call(workflow, "env");
}

function eventScopedAwayFromMergeGroup(
  condition: unknown,
  events: Record<string, unknown>
): boolean {
  if (
    typeof condition !== "string" ||
    condition.includes("||") ||
    condition.includes("merge_group")
  ) {
    return false;
  }
  const match = /^github\.event_name\s*==\s*'([a-z][a-z0-9_]*)'(?:\s*&&\s*[^|]+)?$/.exec(
    condition.trim()
  );
  const eventName = match?.[1];
  return Boolean(
    eventName &&
      eventName !== "merge_group" &&
      Object.prototype.hasOwnProperty.call(events, eventName)
  );
}

function validateMergeGroupObserver(job: unknown): void {
  if (
    !isJsonRecord(job) ||
    Object.keys(job).sort().join(",") !==
      "if,name,permissions,runs-on,steps,timeout-minutes" ||
    job.name !== "Observe merge group" ||
    job.if !== "github.event_name == 'merge_group'" ||
    job["runs-on"] !== "ubuntu-24.04" ||
    job["timeout-minutes"] !== 1 ||
    !emptyRecord(job.permissions) ||
    !Array.isArray(job.steps) ||
    job.steps.length !== 1
  ) {
    fail();
  }
  const step = job.steps[0];
  if (
    !isJsonRecord(step) ||
    Object.keys(step).sort().join(",") !== "name,run" ||
    step.name !== "Record merge group event" ||
    step.run !== "echo 'Merge group event observed.'"
  ) {
    fail();
  }
}

function validateSourceWorkflow(content: string): void {
  let approved: string;
  try {
    approved = readFileSync("templates/bridge/notify-action-worker.yml", "utf8");
  } catch {
    return fail();
  }
  if (content !== approved) fail();
  const workflow = parseWorkflow(content);
  const events = workflow.on;
  const jobs = workflow.jobs;
  if (
    !hasNoTopLevelEnvironment(workflow) ||
    !emptyRecord(workflow.permissions) ||
    !isJsonRecord(events) ||
    !isJsonRecord(events.merge_group) ||
    Object.keys(events.merge_group).join(",") !== "types" ||
    !Array.isArray(events.merge_group.types) ||
    events.merge_group.types.length !== 1 ||
    events.merge_group.types[0] !== "checks_requested" ||
    !isJsonRecord(jobs)
  ) {
    fail();
  }
  validateMergeGroupObserver(jobs["merge-group"]);
  for (const [name, job] of Object.entries(jobs)) {
    if (name === "merge-group") continue;
    if (
      !isJsonRecord(job) ||
      !eventScopedAwayFromMergeGroup(job.if, events)
    ) {
      fail();
    }
  }
}

function validateTargetWorkflow(content: string): void {
  const workflow = parseWorkflow(content);
  const events = workflow.on;
  const jobs = workflow.jobs;
  if (
    !hasNoTopLevelEnvironment(workflow) ||
    !emptyRecord(workflow.permissions) ||
    !isJsonRecord(events) ||
    Object.prototype.hasOwnProperty.call(events, "merge_group") ||
    !isJsonRecord(jobs) ||
    Object.prototype.hasOwnProperty.call(jobs, "merge-group") ||
    Object.keys(jobs).length === 0
  ) {
    fail();
  }
  for (const job of Object.values(jobs)) {
    if (
      !isJsonRecord(job) ||
      !eventScopedAwayFromMergeGroup(job.if, events)
    ) {
      fail();
    }
  }
}

function insertAfterAnchor(content: string, section: "on" | "jobs", block: string): string {
  const pattern = section === "on" ? /^on:[ \t]*$/gm : /^jobs:[ \t]*$/gm;
  const matches = [...content.matchAll(pattern)];
  const match = matches[0];
  if (matches.length !== 1 || !match || match.index === undefined) fail();
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const position = match.index + match[0].length;
  return (
    content.slice(0, position) +
    newline +
    block.split("\n").join(newline) +
    content.slice(position)
  );
}

export function buildMergeGroupBootstrapWorkflow(
  path: string,
  targetContent: string,
  sourceContent: string
): string {
  if (
    path !== mergeGroupBootstrapPath ||
    targetContent.length > 64 * 1024 ||
    sourceContent.length > 64 * 1024 ||
    targetContent.includes("\0") ||
    sourceContent.includes("\0") ||
    !targetContent.endsWith("\n") ||
    !sourceContent.endsWith("\n")
  ) {
    fail();
  }
  validateSourceWorkflow(sourceContent);
  validateTargetWorkflow(targetContent);
  const eventBlock = "  merge_group:\n    types: [checks_requested]";
  const jobBlock = [
    "  merge-group:",
    "    name: Observe merge group",
    "    if: github.event_name == 'merge_group'",
    "    runs-on: ubuntu-24.04",
    "    timeout-minutes: 1",
    "    permissions: {}",
    "    steps:",
    "      - name: Record merge group event",
    "        run: echo 'Merge group event observed.'",
  ].join("\n");
  const newline = targetContent.includes("\r\n") ? "\r\n" : "\n";
  const withEvent = insertAfterAnchor(targetContent, "on", eventBlock);
  const result = insertAfterAnchor(withEvent, "jobs", jobBlock);
  if (!result.endsWith(newline)) fail();
  const parsed = parseWorkflow(result);
  const events = parsed.on;
  const jobs = parsed.jobs;
  if (
    !isJsonRecord(events) ||
    !isJsonRecord(events.merge_group) ||
    !isJsonRecord(jobs)
  ) {
    fail();
  }
  validateMergeGroupObserver(jobs["merge-group"]);
  return result;
}

async function commitTreeSha(
  reader: JsonReader,
  repository: string,
  commitSha: string
): Promise<string> {
  const commit = await reader.get("repos/" + repository + "/git/commits/" + commitSha);
  const treeSha = isJsonRecord(commit) ? getJsonString(commit.tree, "sha") : "";
  if (
    getJsonString(commit, "sha") !== commitSha ||
    !shaPattern.test(treeSha)
  ) {
    fail();
  }
  return treeSha;
}

async function readGitBlobText(
  reader: JsonReader,
  repository: string,
  blobSha: string
): Promise<string> {
  const value = await reader.get("repos/" + repository + "/git/blobs/" + blobSha);
  if (
    !isJsonRecord(value) ||
    getJsonString(value, "sha") !== blobSha ||
    getJsonString(value, "encoding") !== "base64" ||
    typeof value.content !== "string"
  ) {
    fail();
  }
  const bytes = Buffer.from(value.content.replace(/\s+/g, ""), "base64");
  if (
    bytes.length === 0 ||
    bytes.length > 64 * 1024 ||
    createHash("sha1")
      .update("blob " + bytes.length + "\0")
      .update(bytes)
      .digest("hex") !== blobSha
  ) {
    fail();
  }
  try {
    const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (content.includes("\0") || !content.endsWith("\n")) fail();
    return content;
  } catch {
    return fail();
  }
}

async function readContentsText(
  reader: JsonReader,
  repository: string,
  commitSha: string,
  path: string
): Promise<string> {
  const file = await reader.get(
    "repos/" + repository + "/contents/" + path + "?ref=" + commitSha
  );
  if (
    !isJsonRecord(file) ||
    getJsonString(file, "type") !== "file" ||
    getJsonString(file, "path") !== path ||
    getJsonString(file, "encoding") !== "base64" ||
    !shaPattern.test(getJsonString(file, "sha")) ||
    typeof file.content !== "string"
  ) {
    fail();
  }
  const sha = getJsonString(file, "sha");
  const bytes = Buffer.from(file.content.replace(/\s+/g, ""), "base64");
  if (
    bytes.length === 0 ||
    bytes.length > 64 * 1024 ||
    createHash("sha1")
      .update("blob " + bytes.length + "\0")
      .update(bytes)
      .digest("hex") !== sha
  ) {
    fail();
  }
  try {
    const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (content.includes("\0") || !content.endsWith("\n")) fail();
    return content;
  } catch {
    return fail();
  }
}

export async function deriveMergeGroupBootstrapTree(
  reader: JsonReader,
  repository: string,
  baseSha: string,
  sourceSha: string,
  path: string
): Promise<DerivedWorkflowTree> {
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
    !shaPattern.test(baseSha) ||
    !shaPattern.test(sourceSha) ||
    path !== mergeGroupBootstrapPath
  ) {
    fail();
  }
  const baseTreeSha = await commitTreeSha(reader, repository, baseSha);
  await commitTreeSha(reader, repository, sourceSha);
  const prefix = "repos/" + repository;
  const baseEntries = readTreeRows(
    await reader.get(prefix + "/git/trees/" + baseTreeSha + "?recursive=1"),
    baseTreeSha
  );
  const targetEntry = baseEntries.find((entry) => entry.path === path);
  if (!targetEntry || targetEntry.type !== "blob" || targetEntry.mode !== "100644") fail();
  const [targetContent, sourceContent] = await Promise.all([
    readGitBlobText(reader, repository, targetEntry.sha),
    readContentsText(reader, repository, sourceSha, path),
  ]);
  const content = buildMergeGroupBootstrapWorkflow(path, targetContent, sourceContent);
  return {
    baseTreeSha,
    baseEntries,
    blobSha: gitBlobSha(content),
    content,
  };
}

export async function materializeMergeGroupBootstrapTree(
  reader: JsonReader,
  write: TreeWriter,
  intent: {
    repository: string;
    baseSha: string;
    sourceSha: string;
    treeSha: string;
    promotionPath?: string;
    promotionBlobSha?: string;
  }
): Promise<{ treeSha: string }> {
  const path = intent.promotionPath ?? "";
  if (path !== mergeGroupBootstrapPath) fail();
  const derived = await deriveMergeGroupBootstrapTree(
    reader,
    intent.repository,
    intent.baseSha,
    intent.sourceSha,
    path
  );
  if (derived.blobSha !== intent.promotionBlobSha) fail();
  const prefix = "repos/" + intent.repository;
  const blob = await write("POST", prefix + "/git/blobs", {
    content: derived.content,
    encoding: "utf-8",
  });
  if (!isJsonRecord(blob) || getJsonString(blob, "sha") !== derived.blobSha) fail();
  const tree = await write("POST", prefix + "/git/trees", {
    base_tree: derived.baseTreeSha,
    tree: [
      {
        path,
        mode: "100644",
        type: "blob",
        sha: derived.blobSha,
      },
    ],
  });
  const treeSha = getJsonString(tree, "sha");
  if (!shaPattern.test(treeSha) || treeSha === derived.baseTreeSha) fail();
  const promotedEntries = readTreeRows(
    await reader.get(prefix + "/git/trees/" + treeSha + "?recursive=1"),
    treeSha
  );
  assertOnlyWorkflowChanged(derived.baseEntries, promotedEntries, path, derived.blobSha);
  return { treeSha };
}

export async function verifyMergeGroupBootstrapTree(
  reader: JsonReader,
  repository: string,
  baseSha: string,
  sourceSha: string,
  treeSha: string,
  path: string,
  expectedBlobSha: string
): Promise<{ baseTreeSha: string }> {
  if (path !== mergeGroupBootstrapPath || !shaPattern.test(treeSha)) fail();
  const derived = await deriveMergeGroupBootstrapTree(
    reader,
    repository,
    baseSha,
    sourceSha,
    path
  );
  if (derived.blobSha !== expectedBlobSha) fail();
  const prefix = "repos/" + repository;
  const promotedEntries = readTreeRows(
    await reader.get(prefix + "/git/trees/" + treeSha + "?recursive=1"),
    treeSha
  );
  assertOnlyWorkflowChanged(derived.baseEntries, promotedEntries, path, expectedBlobSha);
  return { baseTreeSha: derived.baseTreeSha };
}