import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  parseDependencyRepairManifest,
  parseDependencyRepairRequest,
  resolveDependencyRepairFacts,
  resolveRepairFile,
  selectDependencyRepair,
} from "../scripts/dependency-repair.ts";
import { needsDependencyRepair } from "../scripts/intake-open-prs.ts";
import { gitPushEnvironment, repairManifestPath } from "../scripts/publish-dependency-repair.ts";

const sha = "a".repeat(40);
const baseSha = "b".repeat(40);

const manifest = {
  schema_version: "1",
  repairs: [
    {
      id: "uv-lock",
      adapter: "uv-lock",
      runner_profile: "linux-standard",
      trusted_actor: "dependabot[bot]",
      trigger_paths: ["pyproject.toml"],
      output_paths: ["uv.lock"],
      tool_version: "0.12.3",
      head_prefix: "dependabot/",
      working_directory: ".",
    },
  ],
};

test("dependency repair manifest is exact and source-owned", () => {
  assert.deepEqual(parseDependencyRepairManifest(manifest), manifest);
  assert.throws(() =>
    parseDependencyRepairManifest({
      ...manifest,
      repairs: [
        {
          ...manifest.repairs[0],
          output_paths: ["../uv.lock"],
        },
      ],
    })
  );
  assert.throws(() =>
    parseDependencyRepairManifest({
      ...manifest,
      repairs: [
        {
          ...manifest.repairs[0],
          trigger_paths: ["uv.lock"],
        },
      ],
    })
  );
});

test("dependency repair request is immutable and PR scoped", () => {
  const request = {
    schema_version: "1",
    request_id: "repair:example:1",
    repository: "fongap-labs/example",
    pr_number: 7,
    head_sha: sha,
  };
  assert.deepEqual(parseDependencyRepairRequest(request), request);
  assert.throws(() => parseDependencyRepairRequest({ ...request, head_sha: "main" }));
  assert.throws(() => parseDependencyRepairRequest({ ...request, pr_number: 0 }));
});

test("dependency repair resolves same-repository open PR facts", async () => {
  const facts = await resolveDependencyRepairFacts(
    {
      async get(path: string): Promise<unknown> {
        if (path.endsWith("/pulls/7")) {
          return {
            state: "open",
            user: { login: "dependabot[bot]" },
            head: {
              sha,
              ref: "dependabot/pip/example-1.2.3",
              repo: { full_name: "fongap-labs/example" },
            },
            base: { sha: baseSha },
          };
        }
        if (path.includes("/pulls/7/files")) {
          return [{ filename: "pyproject.toml" }];
        }
        throw new Error(`unexpected path: ${path}`);
      },
    },
    {
      schema_version: "1",
      request_id: "repair:example:1",
      repository: "fongap-labs/example",
      pr_number: 7,
      head_sha: sha,
    }
  );

  assert.equal(facts.actor, "dependabot[bot]");
  assert.equal(facts.base_sha, baseSha);
  assert.deepEqual(facts.changed_paths, ["pyproject.toml"]);
  assert.equal(
    selectDependencyRepair(parseDependencyRepairManifest(manifest), facts)?.id,
    "uv-lock"
  );
});

test("dependency repair refuses forked, stale, or untrusted PRs", async () => {
  await assert.rejects(
    resolveDependencyRepairFacts(
      {
        async get(path: string): Promise<unknown> {
          if (path.endsWith("/pulls/7")) {
            return {
              state: "open",
              user: { login: "dependabot[bot]" },
              head: {
                sha,
                ref: "dependabot/pip/example-1.2.3",
                repo: { full_name: "someone/fork" },
              },
              base: { sha: baseSha },
            };
          }
          return [];
        },
      },
      {
        schema_version: "1",
        request_id: "repair:example:1",
        repository: "fongap-labs/example",
        pr_number: 7,
        head_sha: sha,
      }
    ),
    /forked PR/
  );

  const facts = {
    repository: "fongap-labs/example",
    pr_number: 7,
    head_sha: sha,
    head_ref: "feature/not-dependabot",
    base_sha: baseSha,
    actor: "human",
    changed_paths: ["pyproject.toml"],
  };
  assert.equal(selectDependencyRepair(parseDependencyRepairManifest(manifest), facts), null);
});

test("intake skips stale, closed and forked PRs during dependency repair discovery", async () => {
  const pull = {
    state: "open", user: { login: "someone" },
    head: { sha, ref: "feature/test", repo: { full_name: "fongap-labs/example" } },
    base: { sha: baseSha },
  };
  for (const candidate of [
    { ...pull, state: "closed" },
    { ...pull, head: { ...pull.head, sha: baseSha } },
    { ...pull, head: { ...pull.head, repo: { full_name: "other/fork" } } },
  ]) {
    const reader = { async get(path: string): Promise<unknown> {
      assert.ok(path.endsWith("/pulls/7"));
      return candidate;
    } };
    assert.equal(await needsDependencyRepair(reader, "fongap-labs/example", 7, sha), false);
  }
});

test("intake treats a PR with an unsafe file name as not repairable instead of failing", async () => {
  const reader = (filename: string) => ({
    async get(path: string): Promise<unknown> {
      if (path.endsWith("/pulls/7")) {
        return {
          state: "open",
          user: { login: "someone" },
          head: { sha, ref: "chore/remove-files", repo: { full_name: "fongap-labs/example" } },
          base: { sha: baseSha },
        };
      }
      if (path.includes("/pulls/7/files")) {
        return [{ filename }];
      }
      if (path.includes("/contents/.github/dependency-repair.json")) {
        throw new Error("HTTP 404");
      }
      throw new Error(`unexpected path: ${path}`);
    },
  });

  assert.equal(
    await needsDependencyRepair(
      reader("projects/app/legacy/取件箱.spec"),
      "fongap-labs/example",
      7,
      sha
    ),
    false
  );
  assert.equal(
    await needsDependencyRepair(reader("src/main.rs"), "fongap-labs/example", 7, sha),
    false
  );
  await assert.rejects(
    needsDependencyRepair(
      {
        async get(): Promise<unknown> {
          throw new Error("boom");
        },
      },
      "fongap-labs/example",
      7,
      sha
    ),
    /boom/
  );
});

test("dependency repair pushes with an environment credential, not a stored or listed one", () => {
  const environment = gitPushEnvironment("secret-token", "https://github.com/");
  assert.equal(environment.GIT_CONFIG_COUNT, "1");
  assert.equal(environment.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");
  assert.equal(
    environment.GIT_CONFIG_VALUE_0,
    `AUTHORIZATION: basic ${Buffer.from("x-access-token:secret-token").toString("base64")}`
  );
  assert.equal(environment.GIT_TERMINAL_PROMPT, "0");
});

test("repair manifest path interpolates the repository and base SHA", () => {
  assert.equal(
    repairManifestPath("fongap-labs/delta", baseSha),
    `repos/fongap-labs/delta/contents/.github/dependency-repair.json?ref=${baseSha}`
  );
});

test("Node lock repair grants use central tools and one exact lockfile in the working directory", () => {
  const npm = {
    ...manifest.repairs[0],
    id: "npm-lock",
    adapter: "npm-lock",
    tool_version: "central",
    working_directory: "apps/web",
    trigger_paths: ["apps/web/package.json", "apps/web/packages/app/package.json"],
    output_paths: ["apps/web/package-lock.json"],
  };
  const pnpm = {
    ...npm,
    id: "pnpm-lock",
    adapter: "pnpm-lock",
    trigger_paths: ["apps/web/package.json", "apps/web/pnpm-workspace.yaml"],
    output_paths: ["apps/web/pnpm-lock.yaml"],
  };
  assert.deepEqual(parseDependencyRepairManifest({ ...manifest, repairs: [npm, pnpm] }), {
    ...manifest,
    repairs: [npm, pnpm],
  });
  for (const rule of [
    { ...npm, tool_version: "11.0.0" },
    { ...npm, output_paths: ["apps/web/package-lock.json", "src/main.ts"] },
    { ...npm, output_paths: ["package-lock.json"] },
    { ...npm, trigger_paths: ["apps/other/package.json"] },
    { ...npm, working_directory: ".git", output_paths: [".git/package-lock.json"] },
    { ...pnpm, output_paths: ["apps/web/package-lock.json"] },
    { ...manifest.repairs[0], output_paths: [".git/config"] },
  ]) {
    assert.throws(() => parseDependencyRepairManifest({ ...manifest, repairs: [rule] }));
  }
});

test("Node lock repair is restricted to public governed-branch PRs and never managed head branches", () => {
  const rule = {
    ...manifest.repairs[0],
    id: "npm-lock",
    adapter: "npm-lock",
    tool_version: "central",
    trigger_paths: ["package.json"],
    output_paths: ["package-lock.json"],
  };
  const grant = parseDependencyRepairManifest({ ...manifest, repairs: [rule] });
  const facts = {
    repository: "fongap-labs/action-worker",
    pr_number: 7,
    head_sha: sha,
    head_ref: "dependabot/npm/example",
    base_sha: baseSha,
    base_ref: "main",
    is_public: true,
    actor: "dependabot[bot]",
    changed_paths: ["package.json"],
  };
  assert.equal(selectDependencyRepair(grant, facts)?.adapter, "npm-lock");
  assert.equal(selectDependencyRepair(grant, { ...facts, base_ref: "next" })?.adapter, "npm-lock");
  assert.equal(selectDependencyRepair(grant, { ...facts, base_ref: "feature" }), null);
  assert.equal(selectDependencyRepair(grant, { ...facts, is_public: false }), null);
  assert.equal(selectDependencyRepair(grant, { ...facts, head_ref: "main" }), null);
  assert.equal(selectDependencyRepair(grant, { ...facts, head_ref: "next" }), null);
});

test("repair file grants reject symlinks in the output and every ancestor", async () => {
  const directory = await mkdtemp(join(tmpdir(), "repair-path-"));
  try {
    const root = join(directory, "repository");
    const outside = join(directory, "outside");
    await mkdir(root);
    await mkdir(outside);
    await writeFile(join(root, "package-lock.json"), "{}");
    await writeFile(join(outside, "package-lock.json"), "{}");
    await symlink(outside, join(root, "linked"), "junction");
    assert.equal(
      await resolveRepairFile(root, "package-lock.json"),
      join(root, "package-lock.json")
    );
    assert.equal(await resolveRepairFile(root, "uv.lock", true), join(root, "uv.lock"));
    await assert.rejects(resolveRepairFile(root, "linked/package-lock.json"));
    await assert.rejects(resolveRepairFile(root, "linked/uv.lock", true));
    await assert.rejects(resolveRepairFile(root, ".git/config", true));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
