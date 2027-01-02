import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import {
  assessDshCandidates,
  classifyDshReleaseChannel,
  compareDshVersions,
  discoverDshUpstreamCandidates,
  isPublishedDshRelease,
  parseDshTagRefs,
  upstreamGitCommitReader,
  type DshReleaseTag,
} from "../scripts/dsh-upstream-discovery.ts";
import { readDshValidationPolicy } from "../scripts/dsh-upstream-validation.ts";

const policy = readDshValidationPolicy();
const sha = (letter: string) => letter.repeat(40);
const candidate = (tag: string, version: string, channel: DshReleaseTag["channel"], commit_sha: string): DshReleaseTag => ({
  tag,
  version,
  channel,
  commit_sha,
});

test("DSH SemVer ordering handles prerelease precedence and numeric identifiers", () => {
  assert.equal(compareDshVersions("0.3.0-rc.2", "0.3.0-rc.10"), -1);
  assert.equal(compareDshVersions("0.3.0-beta.1", "0.3.0-rc.1"), -1);
  assert.equal(compareDshVersions("0.3.0-rc.99", "0.3.0"), -1);
  assert.equal(compareDshVersions("0.3.1", "0.3.0"), 1);
  assert.throws(() => compareDshVersions("latest", "0.3.0"), /valid SemVer/u);
});

test("tag parsing keeps the annotated tag's peeled commit and ignores other prefixes", () => {
  const refs = [
    `${sha("1")}\trefs/tags/dsh-v0.3.0-rc.4`,
    `${sha("2")}\trefs/tags/dsh-v0.3.0-rc.4^{}`,
    `${sha("3")}\trefs/tags/dsh-v0.2.2`,
    `${sha("4")}\trefs/tags/other-v9.9.9`,
  ].join("\n");
  assert.deepEqual(parseDshTagRefs(refs, "dsh-v"), [
    {
      tag: "dsh-v0.3.0-rc.4",
      version: "0.3.0-rc.4",
      channel: "rc",
      commit_sha: sha("2"),
    },
    {
      tag: "dsh-v0.2.2",
      version: "0.2.2",
      channel: "stable",
      commit_sha: sha("3"),
    },
  ]);
});

test("L0 observes all tags but admits only stable and RC product candidates", () => {
  const baseline = { version: "0.2.3-alpha.2", commit_sha: sha("a") };
  const tags = [
    candidate("dsh-v0.3.0-rc.4", "0.3.0-rc.4", "rc", sha("b")),
    candidate("dsh-v0.3.0-beta.2", "0.3.0-beta.2", "beta", sha("c")),
    candidate("dsh-v0.3.0", "0.3.0", "stable", sha("d")),
    candidate("dsh-v0.3.0-alpha.5", "0.3.0-alpha.5", "alpha", sha("e")),
  ];
  const result = assessDshCandidates(policy, baseline, tags);
  assert.deepEqual(result.map(({ tag, status }) => [tag, status]), [
    ["dsh-v0.3.0", "CANDIDATE"],
    ["dsh-v0.3.0-rc.4", "CANDIDATE"],
    ["dsh-v0.3.0-beta.2", "REVIEW_REQUIRED"],
    ["dsh-v0.3.0-alpha.5", "REVIEW_REQUIRED"],
  ]);
  assert.deepEqual(result.map(({ channel_allows_automatic_upgrade }) => channel_allows_automatic_upgrade), [
    true,
    true,
    false,
    false,
  ]);
  assert.equal(new Set(result.map(({ candidate_key }) => candidate_key)).size, result.length);
});

test("mixed labels and forged channel metadata cannot admit preview builds", () => {
  assert.equal(classifyDshReleaseChannel("0.4.1-alpha.rc"), "alpha");
  assert.equal(classifyDshReleaseChannel("0.4.1-rc.beta"), "other_prerelease");
  assert.equal(classifyDshReleaseChannel("0.4.1-rc.01"), null);
  const result = assessDshCandidates(policy, { version: "0.4.0-rc.2", commit_sha: sha("a") }, [
    candidate("dsh-v0.4.1-beta.1", "0.4.1-beta.1", "rc", sha("b")),
    candidate("dsh-v0.4.1-alpha.2", "0.4.1-alpha.2", "alpha", sha("c")),
    candidate("dsh-v0.4.1-rc.beta", "0.4.1-rc.beta", "other_prerelease", sha("d")),
    candidate("dsh-v0.4.1-rc.1", "0.4.1-rc.1", "rc", sha("e")),
  ]);
  assert.deepEqual(result.filter(item => item.status === "CANDIDATE").map(item => item.version), ["0.4.1-rc.1"]);
  assert.equal(result.find(item => item.version === "0.4.1-beta.1")?.reason, "TAG_VERSION_OR_COMMIT_INVALID");
});

test("same and older versions are not automatic upgrades", () => {
  const result = assessDshCandidates(
    policy,
    { version: "0.3.0", commit_sha: sha("a") },
    [
      candidate("dsh-v0.3.0", "0.3.0", "stable", sha("a")),
      candidate("dsh-v0.2.9", "0.2.9", "stable", sha("b")),
      candidate("dsh-v-preview", "preview", null, sha("c")),
    ]
  );
  assert.deepEqual(result.map(({ status, reason }) => [status, reason]), [
    ["BASELINE", null],
    ["NOT_NEWER", null],
    ["REVIEW_REQUIRED", "TAG_VERSION_OR_COMMIT_INVALID"],
  ]);

  const sameVersionDifferentCommit = assessDshCandidates(
    policy,
    { version: "0.3.0", commit_sha: sha("a") },
    [candidate("dsh-v0.3.0", "0.3.0", "stable", sha("b"))]
  );
  assert.equal(sameVersionDifferentCommit[0]?.status, "NOT_NEWER");
});

test("tag retargets and exact-scope rejections block a candidate", () => {
  const tag = candidate("dsh-v0.4.0-rc.1", "0.4.0-rc.1", "rc", sha("e"));
  const identity = {
    target_repository: policy.target_repository,
    target_branch: policy.target_branch,
    upstream_repository: policy.upstream_repository,
    version: tag.version,
    commit_sha: tag.commit_sha,
  };
  const moved = assessDshCandidates(
    policy,
    { version: "0.3.0", commit_sha: sha("a") },
    [tag],
    [{ tag: tag.tag, commit_sha: sha("f") }]
  );
  assert.equal(moved[0]?.reason, "UPSTREAM_TAG_MOVED");

  const rejected = assessDshCandidates(
    policy,
    { version: "0.3.0", commit_sha: sha("a") },
    [tag],
    [],
    [{ ...identity, rejected_at: "2026-12-23T00:00:00.000Z", reason: "manual rejection" }]
  );
  assert.equal(rejected[0]?.status, "REJECTED");
});

test("L0 reads the exact Delta Custom lock and reports its content digest", async () => {
  const branchHead = sha("7");
  const rawLock = `${JSON.stringify(
    {
      schema_version: 1,
      engine: {
        repository: "https://github.com/deepseek-ai/deepseek-harness",
        version: "0.2.3-alpha.2",
        commit: sha("8"),
      },
    },
    null,
    2
  )}\n`;
  const calls: string[] = [];
  const result = await discoverDshUpstreamCandidates(
    policy,
    {
      async get(path: string): Promise<unknown> {
        calls.push(path);
        if (path.endsWith("/commits/main")) return { sha: branchHead };
        if (path.endsWith(`/commits/${sha("9")}`)) {
          return { sha: sha("9"), commit: { tree: { sha: sha("8") } } };
        }
        if (path.includes("/contents/engine/lock.json?ref=")) {
          return {
            encoding: "base64",
            content: Buffer.from(rawLock, "utf8").toString("base64"),
          };
        }
        throw new Error(`Unexpected GitHub path: ${path}`);
      },
    },
    {
      listTags: async () => [candidate("dsh-v0.3.0-rc.1", "0.3.0-rc.1", "rc", sha("9"))],
      isPublishedRelease: async () => true,
    }
  );
  assert.deepEqual(calls, [
    `repos/${policy.target_repository}/commits/main`,
    `repos/${policy.target_repository}/contents/engine/lock.json?ref=${branchHead}`,
    `repos/${policy.upstream_repository}/commits/${sha("9")}`,
  ]);
  assert.equal(result.baseline.branch_head_sha, branchHead);
  assert.equal(result.baseline.version, "0.2.3-alpha.2");
  assert.equal(result.baseline.commit_sha, sha("8"));
  assert.equal(
    result.baseline.lock_digest,
    `sha256:${createHash("sha256").update(rawLock, "utf8").digest("hex")}`
  );
  assert.equal(result.tag_history_available, false);
  assert.equal(result.candidates[0]?.status, "CANDIDATE");
});

test("only actually published upstream releases with matching channel pass admission", async () => {
  const version = "0.4.1-rc.1";
  const tag = "dsh-v" + version;
  const valid = { tag_name: tag, draft: false, prerelease: true, published_at: "2026-12-23T00:00:00Z" };
  const fetchRelease = (data: unknown): typeof fetch => async (url, options) => {
    assert.equal(String(url), "https://api.github.com/repos/deepseek-ai/deepseek-harness/releases/tags/" + tag);
    assert.equal(new Headers(options?.headers).has("authorization"), false);
    return Response.json(data);
  };
  assert.equal(await isPublishedDshRelease(tag, version, fetchRelease(valid)), true);
  for (const data of [{ ...valid, draft: true }, { ...valid, prerelease: false }, { ...valid, tag_name: "other" }, { ...valid, published_at: null }]) {
    assert.equal(await isPublishedDshRelease(tag, version, fetchRelease(data)), false);
  }
  assert.equal(await isPublishedDshRelease(tag, version, async () => new Response(null, { status: 404 })), false);
  await assert.rejects(isPublishedDshRelease(tag, version, async () => new Response(null, { status: 503 })), /HTTP 503/u);
  assert.equal(await isPublishedDshRelease("dsh-v0.4.1-beta.1", "0.4.1-beta.1", async () => {
    throw new Error("must not request beta");
  }), false);
});

test("a DSH tag resolving to a non-commit object requires review", async () => {
  const branchHead = sha("7");
  const lock = `${JSON.stringify(
    {
      schema_version: 1,
      engine: {
        repository: "https://github.com/deepseek-ai/deepseek-harness",
        version: "0.2.3-alpha.2",
        commit: sha("8"),
      },
    },
    null,
    2
  )}\n`;
  const result = await discoverDshUpstreamCandidates(
    policy,
    {
      async get(path: string): Promise<unknown> {
        if (path.endsWith("/commits/main")) return { sha: branchHead };
        if (path.includes("/contents/engine/lock.json?ref=")) {
          return { encoding: "base64", content: Buffer.from(lock, "utf8").toString("base64") };
        }
        return { sha: sha("9"), type: "tag" };
      },
    },
    {
      listTags: async () => [candidate("dsh-v0.3.0-rc.1", "0.3.0-rc.1", "rc", sha("9"))],
      isPublishedRelease: async () => true,
    }
  );
  assert.equal(result.candidates[0]?.status, "REVIEW_REQUIRED");
  assert.equal(result.candidates[0]?.reason, "UPSTREAM_TAG_NOT_COMMIT");
});

test("hourly state recovery runs DSH discovery with state and exact-target scopes", () => {
  const raw = readFileSync(".github/workflows/intake.yml", "utf8");
  const workflow = parseYaml(raw) as Record<string, unknown>;
  const jobs = workflow.jobs as Record<string, unknown>;
  const job = jobs["state-recovery"] as Record<string, unknown>;
  assert.match(String(job.if), /github.event_name == 'schedule' && github.event.schedule == '17 \* \* \* \*'/);
  assert.match(String(job.if), /github.event_name == 'repository_dispatch' && github.event.action == 'run-state-recovery'/);
  assert.match(String(job.if), /github.event_name == 'push' && needs.scope-intake.result == 'success' && needs.scope-intake.outputs.mode == 'general'/);
  assert.deepEqual(job.permissions, { contents: "read" });
  const steps = job.steps as Array<Record<string, unknown>>;
  const discovery = steps.find((step) => step.run === "node scripts/dsh-upstream-discovery.ts");
  assert.ok(discovery);
  assert.deepEqual((discovery.env as Record<string, unknown>).AW_STATE_READ_TOKEN, "${{ steps.state_app.outputs.token }}");
  assert.deepEqual((discovery.env as Record<string, unknown>).AW_DSH_TARGET_READ_TOKEN, "${{ steps.dsh_target_app.outputs.token }}");
  const targetToken = steps.find((step) => step.id === "dsh_target_app");
  assert.ok(targetToken);
  const targetTokenWith = targetToken.with as Record<string, unknown>;
  assert.deepEqual(targetTokenWith.repositories, "${{ steps.dsh_scope.outputs.repository_name }}");
  assert.deepEqual(targetTokenWith["permission-contents"], "read");
  assert.deepEqual(targetTokenWith["permission-actions"], "read");
  assert.deepEqual(targetTokenWith["permission-pull-requests"], "read");
  const candidatePr = steps.find((step) => step.run === "node scripts/dsh-upstream-pr.ts");
  assert.ok(candidatePr);
  const candidatePrEnv = candidatePr.env as Record<string, unknown>;
  assert.deepEqual(candidatePrEnv.AW_DSH_TARGET_READ_TOKEN, "${{ steps.dsh_target_app.outputs.token }}");
  assert.deepEqual(candidatePrEnv.AW_DSH_TARGET_WRITE_TOKEN, "${{ steps.dsh_write_app.outputs.token }}");
  assert.deepEqual(candidatePrEnv.AW_DSH_TARGET_ACTIONS_TOKEN, "${{ steps.dsh_actions_app.outputs.token }}");
  const writeToken = steps.find((step) => step.id === "dsh_write_app");
  assert.ok(writeToken);
  const writeTokenWith = writeToken.with as Record<string, unknown>;
  assert.deepEqual(writeTokenWith.repositories, "${{ steps.dsh_scope.outputs.repository_name }}");
  assert.deepEqual(writeTokenWith["permission-contents"], "write");
  assert.deepEqual(writeTokenWith["permission-pull-requests"], "write");
  const actionsToken = steps.find((step) => step.id === "dsh_actions_app");
  assert.ok(actionsToken);
  const actionsTokenWith = actionsToken.with as Record<string, unknown>;
  assert.deepEqual(actionsTokenWith.repositories, "${{ steps.dsh_scope.outputs.repository_name }}");
  assert.deepEqual(actionsTokenWith["permission-actions"], "write");
  const reportConsumer = steps.find((step) => step.run === "node scripts/dsh-upstream-report-consumer.ts");
  assert.ok(reportConsumer);
  assert.equal(discovery.if, "steps.recovery_trigger.outputs.run == 'true'");
  assert.equal(candidatePr.if, "steps.recovery_trigger.outputs.run == 'true'");
  assert.equal(reportConsumer.if, "steps.recovery_trigger.outputs.run == 'true'");
  const reportConsumerEnv = reportConsumer.env as Record<string, unknown>;
  assert.deepEqual(reportConsumerEnv.AW_DSH_TARGET_READ_TOKEN, "${{ steps.dsh_target_app.outputs.token }}");
  assert.deepEqual(reportConsumerEnv.AW_DSH_TARGET_ACTIONS_TOKEN, "${{ steps.dsh_actions_app.outputs.token }}");
  assert.equal(steps.some((step) => step.id === "dsh_scope"), true);
  assert.deepEqual(
    (workflow.on as Record<string, unknown>).schedule,
    [{ cron: "17 * * * *" }, { cron: "17 3 * * 1" }, { cron: "0 20 * * 6" }]
  );
});

test("production discovery and mirror share the same public immutable Git proof, without anonymous REST", async () => {
  const discovery = readFileSync("scripts/dsh-upstream-discovery.ts", "utf8");
  const mirror = readFileSync("scripts/dsh-mirror-reconcile.ts", "utf8");
  assert.match(discovery, /const upstreamReader = upstreamGitCommitReader\(\);/u);
  assert.match(mirror, /import \{ compareDshVersions, upstreamGitCommitReader \} from "\.\/dsh-upstream-discovery\.ts";/u);
  assert.match(mirror, /const upstreamReader = upstreamGitCommitReader\(\);/u);
  assert.doesNotMatch(discovery, /const upstreamReader = new GithubReader/u);
  const reader = upstreamGitCommitReader();
  await assert.rejects(reader.get(`repos/other/repository/commits/${sha("a")}`), /Unsupported DSH upstream commit proof/u);
  await assert.rejects(reader.get("repos/deepseek-ai/deepseek-harness/commits/main"), /Unsupported DSH upstream commit proof/u);
});
