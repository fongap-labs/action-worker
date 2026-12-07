import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import {
  type TreeEntry,
  buildMergeGroupBootstrapWorkflow,
  deriveMergeGroupBootstrapTree,
  materializeMergeGroupBootstrapTree,
  mergeGroupBootstrapPath,
  verifyMergeGroupBootstrapTree,
} from "../scripts/branch-transfer-bootstrap.ts";

const repository = "fongap-labs/product";
const baseSha = "a".repeat(40);
const sourceSha = "b".repeat(40);
const baseTreeSha = "c".repeat(40);
const sourceTreeSha = "d".repeat(40);
const promotedTreeSha = "e".repeat(40);
const targetContent = [
  "name: Existing workflow",
  "on:",
  "  pull_request_target:",
  "    types: [opened]",
  "  push:",
  "    branches: [main]",
  "permissions: {}",
  "jobs:",
  "  pull-request:",
  "    if: github.event_name == 'pull_request_target'",
  "    runs-on: ubuntu-24.04",
  "    permissions: {}",
  "    steps:",
  "      - run: echo existing",
  "  main:",
  "    if: github.event_name == 'push'",
  "    runs-on: ubuntu-24.04",
  "    permissions: {}",
  "    steps:",
  "      - run: echo existing",
  "",
].join("\n");
const sourceContent = readFileSync("templates/bridge/notify-action-worker.yml", "utf8");

function blobSha(content: string): string {
  const bytes = Buffer.from(content, "utf8");
  return createHash("sha1")
    .update("blob " + bytes.length + "\0")
    .update(bytes)
    .digest("hex");
}

function baseRows(): TreeEntry[] {
  return [
    { path: ".github", mode: "040000", type: "tree", sha: "1".repeat(40) },
    { path: ".github/workflows", mode: "040000", type: "tree", sha: "2".repeat(40) },
    {
      path: mergeGroupBootstrapPath,
      mode: "100644",
      type: "blob",
      sha: blobSha(targetContent),
    },
    { path: "README.md", mode: "100644", type: "blob", sha: "3".repeat(40) },
  ];
}

function readerFor(promotedRows: TreeEntry[] = []) {
  const entries = new Map<string, unknown>([
    [
      "repos/" + repository + "/git/commits/" + baseSha,
      { sha: baseSha, tree: { sha: baseTreeSha } },
    ],
    [
      "repos/" + repository + "/git/commits/" + sourceSha,
      { sha: sourceSha, tree: { sha: sourceTreeSha } },
    ],
    [
      "repos/" + repository + "/git/trees/" + baseTreeSha + "?recursive=1",
      { sha: baseTreeSha, truncated: false, tree: baseRows() },
    ],
    [
      "repos/" + repository + "/git/blobs/" + blobSha(targetContent),
      {
        sha: blobSha(targetContent),
        encoding: "base64",
        content: Buffer.from(targetContent, "utf8").toString("base64"),
      },
    ],
    [
      "repos/" + repository + "/contents/" + mergeGroupBootstrapPath + "?ref=" + sourceSha,
      {
        type: "file",
        path: mergeGroupBootstrapPath,
        sha: blobSha(sourceContent),
        encoding: "base64",
        content: Buffer.from(sourceContent, "utf8").toString("base64"),
      },
    ],
    [
      "repos/" + repository + "/git/trees/" + promotedTreeSha + "?recursive=1",
      { sha: promotedTreeSha, truncated: false, tree: promotedRows },
    ],
  ]);
  return {
    async get(path: string): Promise<unknown> {
      const value = entries.get(path);
      if (value === undefined) throw new Error("Unexpected API path: " + path);
      return value;
    },
  };
}

test("bootstrap adds only the isolated merge_group event and observer", () => {
  const promoted = buildMergeGroupBootstrapWorkflow(
    mergeGroupBootstrapPath,
    targetContent,
    sourceContent
  );
  const workflow = parse(promoted) as {
    on: { merge_group: { types: string[] } };
    jobs: Record<string, { if?: string; permissions?: Record<string, never> }>;
  };
  assert.deepEqual(workflow.on.merge_group.types, ["checks_requested"]);
  assert.equal(workflow.jobs["merge-group"]?.if, "github.event_name == 'merge_group'");
  assert.deepEqual(workflow.jobs["merge-group"]?.permissions, {});
  assert.ok(promoted.includes("      - run: echo existing"));
  assert.throws(() =>
    buildMergeGroupBootstrapWorkflow(" .github/workflows/other.yml", targetContent, sourceContent)
  );
  assert.throws(() =>
    buildMergeGroupBootstrapWorkflow(
      mergeGroupBootstrapPath,
      targetContent.replace("permissions: {}", "env:\n  TOKEN: unsafe\npermissions: {}"),
      sourceContent
    )
  );
});

test("bootstrap tree binds the exact generated blob and rejects unrelated changes", async () => {
  const promotedContent = buildMergeGroupBootstrapWorkflow(
    mergeGroupBootstrapPath,
    targetContent,
    sourceContent
  );
  const expectedBlobSha = blobSha(promotedContent);
  const derived = await deriveMergeGroupBootstrapTree(
    readerFor(),
    repository,
    baseSha,
    sourceSha,
    mergeGroupBootstrapPath
  );
  assert.equal(derived.blobSha, expectedBlobSha);
  let createdBlob = "";
  const validRows = baseRows().map((entry) =>
    entry.path === mergeGroupBootstrapPath
      ? { ...entry, sha: expectedBlobSha }
      : entry.type === "tree"
        ? { ...entry, sha: "4".repeat(40) }
        : entry
  );
  const reader = readerFor(validRows);
  const materialized = await materializeMergeGroupBootstrapTree(
    reader,
    async (_method, path, body) => {
      if (path.endsWith("/git/blobs")) {
        createdBlob = String((body as { content: string }).content);
        return { sha: expectedBlobSha };
      }
      assert.ok(path.endsWith("/git/trees"));
      assert.deepEqual(body, {
        base_tree: baseTreeSha,
        tree: [
          {
            path: mergeGroupBootstrapPath,
            mode: "100644",
            type: "blob",
            sha: expectedBlobSha,
          },
        ],
      });
      return { sha: promotedTreeSha };
    },
    {
      repository,
      baseSha,
      sourceSha,
      treeSha: baseTreeSha,
      promotionPath: mergeGroupBootstrapPath,
      promotionBlobSha: expectedBlobSha,
    }
  );
  assert.equal(createdBlob, promotedContent);
  assert.equal(materialized.treeSha, promotedTreeSha);
  await verifyMergeGroupBootstrapTree(
    reader,
    repository,
    baseSha,
    sourceSha,
    promotedTreeSha,
    mergeGroupBootstrapPath,
    expectedBlobSha
  );
  const unrelatedRows = validRows.map((entry) =>
    entry.path === "README.md" ? { ...entry, sha: "5".repeat(40) } : entry
  );
  await assert.rejects(
    verifyMergeGroupBootstrapTree(
      readerFor(unrelatedRows),
      repository,
      baseSha,
      sourceSha,
      promotedTreeSha,
      mergeGroupBootstrapPath,
      expectedBlobSha
    )
  );
});
