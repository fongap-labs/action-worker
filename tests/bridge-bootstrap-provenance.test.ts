import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { verifyBridgeBootstrapProvenance } from "../scripts/bridge-bootstrap-provenance.ts";
import type { GithubReader } from "../scripts/github-api.ts";
import { validateMainWriteProvenance } from "../scripts/main-write-guard.ts";
import { CliError } from "../scripts/runtime-command.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bridge = ".github/workflows/notify-action-worker.yml";
const script = ".github/scripts/central-ci.sh";
const template = readFileSync(join(root, "templates", "bridge", "notify-action-worker.yml"), "utf8");
const repository = "fongap-labs/app-source";
const baseSha = "1".repeat(40);
const headSha = "2".repeat(40);
const mainSha = "3".repeat(40);
const blobSha = "4".repeat(40);
const commit = {
  sha: mainSha,
  parents: [{ sha: baseSha }, { sha: headSha }],
  commit: { message: "Merge pull request #1 from fongap-labs/feature/bridge" },
};
const pull = {
  number: 1,
  title: "chore: bridge",
  state: "closed",
  merged: true,
  merged_at: "2026-12-23T19:29:56Z",
  merge_commit_sha: mainSha,
  base: { ref: "main", sha: baseSha },
  head: { ref: "feature/bridge", sha: headSha },
};
const comparison = {
  status: "ahead",
  merge_base_commit: { sha: baseSha },
  files: [{ filename: bridge, status: "added", sha: blobSha }],
};
const content = {
  type: "file",
  encoding: "base64",
  sha: blobSha,
  content: Buffer.from(template).toString("base64"),
};
const baseScriptPath = `repos/${repository}/contents/${script}?ref=${baseSha}`;
const pullPath = `repos/${repository}/pulls/1`;
const comparePath = `repos/${repository}/compare/${baseSha}...${headSha}`;
const contentPath = `repos/${repository}/contents/${bridge}?ref=${headSha}`;

function readerFor(options: {
  baseScript?: unknown;
  pull?: unknown;
  comparison?: unknown;
  content?: unknown;
} = {}): { reader: Pick<GithubReader, "get">; requests: string[] } {
  const requests: string[] = [];
  const reader = {
    async get(path: string): Promise<unknown> {
      requests.push(path);
      if (path === baseScriptPath) {
        if (options.baseScript !== undefined) return options.baseScript;
        throw new CliError("HTTP 404 Not Found", 65);
      }
      if (path === pullPath) return options.pull ?? structuredClone(pull);
      if (path === comparePath) return options.comparison ?? structuredClone(comparison);
      if (path === contentPath) return options.content ?? structuredClone(content);
      throw new Error(`Unexpected API path: ${path}`);
    },
  } satisfies Pick<GithubReader, "get">;
  return { reader, requests };
}

test("a verified first-time public bridge merge proves main write provenance", async () => {
  const { reader, requests } = readerFor();
  assert.equal(
    await verifyBridgeBootstrapProvenance(
      reader,
      repository,
      "main",
      mainSha,
      commit,
      1,
      headSha,
      true
    ),
    true
  );
  assert.ok(requests.includes(comparePath));
  assert.ok(requests.includes(contentPath));
});

test("bridge bootstrap provenance rejects private repositories and existing CI scripts", async () => {
  const privateResult = readerFor();
  assert.equal(
    await verifyBridgeBootstrapProvenance(
      privateResult.reader,
      repository,
      "main",
      mainSha,
      commit,
      1,
      headSha,
      false
    ),
    false
  );
  assert.deepEqual(privateResult.requests, []);

  const existingScript = readerFor({ baseScript: { type: "file", sha: "a".repeat(40) } });
  assert.equal(
    await verifyBridgeBootstrapProvenance(
      existingScript.reader,
      repository,
      "main",
      mainSha,
      commit,
      1,
      headSha,
      true
    ),
    false
  );
});

test("bridge bootstrap provenance requires the exact two-parent merge commit", async () => {
  for (const invalidCommit of [
    { ...commit, parents: [{ sha: baseSha }] },
    { ...commit, parents: [{ sha: baseSha }, { sha: headSha }, { sha: mainSha }] },
    { ...commit, parents: [{ sha: baseSha }, { sha: blobSha }] },
  ]) {
    const { reader } = readerFor();
    assert.equal(
      await verifyBridgeBootstrapProvenance(
        reader,
        repository,
        "main",
        mainSha,
        invalidCommit,
        1,
        headSha,
        true
      ),
      false
    );
  }
});

test("bridge bootstrap provenance rejects mismatched merged PR facts", async () => {
  for (const altered of [
    { ...pull, number: 2 },
    { ...pull, state: "open" },
    { ...pull, merged: false },
    { ...pull, merged_at: "" },
    { ...pull, merge_commit_sha: "9".repeat(40) },
    { ...pull, base: { ...pull.base, ref: "next" } },
    { ...pull, base: { ...pull.base, sha: "9".repeat(40) } },
    { ...pull, head: { ...pull.head, sha: "9".repeat(40) } },
  ]) {
    const { reader } = readerFor({ pull: altered });
    await assert.rejects(
      () =>
        verifyBridgeBootstrapProvenance(
          reader,
          repository,
          "main",
          mainSha,
          commit,
          1,
          headSha,
          true
        ),
      /pull request facts|Trusted bridge bootstrap/
    );
  }
});

test("bridge bootstrap provenance accepts only the newly added bridge file", async () => {
  for (const altered of [
    { ...comparison, status: "diverged" },
    { ...comparison, merge_base_commit: { sha: "9".repeat(40) } },
    { ...comparison, files: [] },
    {
      ...comparison,
      files: [...comparison.files, { filename: "src/index.ts", status: "added", sha: blobSha }],
    },
    { ...comparison, files: [{ ...comparison.files[0], filename: "README.md" }] },
    { ...comparison, files: [{ ...comparison.files[0], status: "modified" }] },
  ]) {
    const { reader } = readerFor({ comparison: altered });
    await assert.rejects(
      () =>
        verifyBridgeBootstrapProvenance(
          reader,
          repository,
          "main",
          mainSha,
          commit,
          1,
          headSha,
          true
        ),
      /Trusted bridge bootstrap/
    );
  }
});

test("bridge bootstrap provenance requires the approved template bytes", async () => {
  for (const altered of [
    { ...content, type: "symlink" },
    { ...content, encoding: "utf-8" },
    { ...content, sha: "9".repeat(40) },
    { ...content, content: Buffer.from(`${template}\n`).toString("base64") },
  ]) {
    const { reader } = readerFor({ content: altered });
    await assert.rejects(
      () =>
        verifyBridgeBootstrapProvenance(
          reader,
          repository,
          "main",
          mainSha,
          commit,
          1,
          headSha,
          true
        ),
      /bridge content is invalid|differs from the security-approved template/
    );
  }
});

function provenanceReader(privateRepository: boolean): {
  reader: GithubReader;
  requests: string[];
} {
  const requests: string[] = [];
  const reader = {
    async get(path: string): Promise<unknown> {
      requests.push(path);
      if (path === `repos/${repository}`) {
        return { default_branch: "main", private: privateRepository };
      }
      if (path === `repos/${repository}/commits/${mainSha}`) return structuredClone(commit);
      if (path === `repos/${repository}/commits/${mainSha}/pulls?per_page=100`) {
        return [structuredClone(pull)];
      }
      if (path === `repos/${repository}/commits/${headSha}/statuses?per_page=100&page=1`) {
        return [];
      }
      if (path === `repos/${repository}/commits/${mainSha}/status`) return { statuses: [] };
      if (path === baseScriptPath) throw new CliError("HTTP 404 Not Found", 65);
      if (path === pullPath) return structuredClone(pull);
      if (path === comparePath) return structuredClone(comparison);
      if (path === contentPath) return structuredClone(content);
      throw new Error(`Unexpected API path: ${path}`);
    },
  } as unknown as GithubReader;
  return { reader, requests };
}

test("main write provenance accepts verified public bridge onboarding after PR statuses are missing", async () => {
  const { reader, requests } = provenanceReader(false);
  assert.deepEqual(await validateMainWriteProvenance(reader, repository, mainSha, true), {
    repository,
    main_sha: mainSha,
    pr_number: 1,
    pr_head_sha: headSha,
    source: "bridge-bootstrap",
  });
  assert.ok(requests.includes(contentPath));
});

test("main write provenance keeps private repository bootstrap rejected", async () => {
  const { reader, requests } = provenanceReader(true);
  await assert.rejects(
    () => validateMainWriteProvenance(reader, repository, mainSha, true),
    /PR Governance/
  );
  assert.equal(requests.includes(contentPath), false);
});
