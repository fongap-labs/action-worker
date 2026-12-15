import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  fetchAndVerifyPrivateCiEvidence,
  fetchAndVerifyPrivateCiForPull,
  isApprovedPrivateCiBootstrap,
  type PrivateCiIdentity,
  verifyPrivateCiEvidence,
} from "../scripts/private-ci-evidence.ts";
import { PrivateCiPendingError } from "../scripts/private-ci-wait.ts";
import { branchNameForRole } from "../scripts/branch-publication-policy.ts";

const identity: PrivateCiIdentity = {
  repository: "fongap-labs/private-example",
  prNumber: 12,
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  headBranch: "fix/private-ci",
  linuxShards: ["checks", "deny"],
  hasWindows: true,
};
const runHeadSha = "c".repeat(40);
const defaultBranchSha = "d".repeat(40);
const stableBranch = branchNameForRole("stable");
const developmentBranch = branchNameForRole("development");

function fixture() {
  const run = {
    id: 99,
    run_attempt: 1,
    name: `private-ci-${identity.prNumber}-${stableBranch}-${identity.baseSha}-${identity.headSha}`,
    workflow_id: 418196779,
    display_title: `private-ci-${identity.prNumber}-${stableBranch}-${identity.baseSha}-${identity.headSha}`,
    path: `.github/workflows/private-source-ci.yml@${stableBranch}`,
    event: "pull_request_target",
    status: "completed",
    conclusion: "success",
    head_sha: runHeadSha,
    head_branch: stableBranch,
    repository: { full_name: identity.repository, id: 42 },
    pull_requests: [
      {
        number: identity.prNumber,
        head: { sha: identity.headSha, ref: identity.headBranch },
        base: { sha: identity.baseSha, ref: stableBranch },
      },
    ],
  };
  const names = [
    "Verify caller and trusted CI plan",
    "Private security and dependency integrity",
    "Private Linux (checks)",
    "Private Linux (deny)",
    "Private Windows",
    "Private CI / Final gate",
  ];
  const jobs = names.map((name) => ({
    run_id: 99,
    name: `Private source verification / ${name}`,
    status: "completed",
    conclusion: "success",
  }));
  return {
    runs: { total_count: 1, workflow_runs: [run] },
    jobs: { total_count: 6, jobs },
  };
}

test("private CI verifies an exact caller run and every declared job", () => {
  const { runs, jobs } = fixture();
  assert.deepEqual(verifyPrivateCiEvidence(identity, runs, jobs), {
    runId: 99,
    runAttempt: 1,
  });
});

test("private CI accepts a paginated workflow-run response with a larger total count", () => {
  const data = fixture();
  data.runs.total_count = 101;
  assert.deepEqual(verifyPrivateCiEvidence(identity, data.runs, data.jobs), {
    runId: 99,
    runAttempt: 1,
  });
});

test("private CI verification accepts the exact successful run when GitHub omits pull request association metadata", () => {
  const data = fixture();
  data.runs.workflow_runs[0]!.pull_requests = [];
  data.runs.workflow_runs[0]!.path = ".github/workflows/private-source-ci.yml";
  assert.deepEqual(verifyPrivateCiEvidence(identity, data.runs, data.jobs), {
    runId: 99,
    runAttempt: 1,
  });
});

test("private CI verification accepts both supported workflow path formats for the repository default branch", () => {
  for (const path of [
    `.github/workflows/private-source-ci.yml@refs/heads/${stableBranch}`,
    `.github/workflows/private-source-ci.yml@${stableBranch}`,
  ]) {
    const data = fixture();
    data.runs.workflow_runs[0]!.path = path;
    assert.deepEqual(verifyPrivateCiEvidence(identity, data.runs, data.jobs), {
      runId: 99,
      runAttempt: 1,
    });
  }
});

test("private CI refuses stale, forged, skipped and incomplete evidence", () => {
  type Fixture = ReturnType<typeof fixture>;
  const mutations: Array<(value: Fixture) => void> = [
    (v) => {
      v.runs.workflow_runs[0]!.event = "pull_request";
    },
    (v) => {
      v.runs.workflow_runs[0]!.head_sha = "not-a-sha";
    },
    (v) => {
      v.runs.workflow_runs[0]!.path = ".github/workflows/untrusted.yml";
    },
    (v) => {
      v.runs.workflow_runs[0]!.path = `.github/workflows/private-source-ci.yml@${developmentBranch}`;
    },
    (v) => {
      v.runs.workflow_runs[0]!.pull_requests[0]!.head.sha = "d".repeat(40);
    },
    (v) => {
      v.runs.workflow_runs[0]!.display_title =
        `private-ci-13-${stableBranch}-${identity.baseSha}-${identity.headSha}`;
    },
    (v) => {
      v.runs.workflow_runs[0]!.run_attempt = 0;
    },
    (v) => {
      v.runs.workflow_runs[0]!.workflow_id = 0;
    },
    (v) => {
      v.runs.workflow_runs[0]!.name = "Untrusted workflow";
    },
    (v) => {
      v.runs.workflow_runs[0]!.name = "Private source CI";
    },
    (v) => {
      v.runs.workflow_runs[0]!.name =
        `private-ci-${identity.prNumber}-${stableBranch}-${identity.baseSha}-${"c".repeat(40)}`;
    },
    (v) => {
      v.runs.workflow_runs[0]!.display_title =
        `private-ci-${identity.prNumber}-${stableBranch}-${"c".repeat(40)}-${identity.headSha}`;
    },
    (v) => {
      v.runs.workflow_runs[0]!.repository.full_name = "other/repository";
    },
    (v) => {
      v.runs.workflow_runs[0]!.conclusion = "failure";
    },
    (v) => {
      v.runs.workflow_runs[0]!.status = "in_progress";
    },
    (v) => {
      v.runs.total_count = 0;
    },
    (v) => {
      v.jobs.jobs[1]!.conclusion = "skipped";
    },
    (v) => {
      v.jobs.jobs[1]!.conclusion = "failure";
    },
    (v) => {
      v.jobs.jobs[5]!.conclusion = "failure";
    },
    (v) => {
      v.jobs.jobs[5]!.conclusion = "skipped";
    },
    (v) => {
      v.jobs.jobs[1]!.run_id = 100;
    },
    (v) => {
      v.jobs.jobs.pop();
      v.jobs.total_count = 4;
    },
    (v) => {
      v.jobs.jobs.push(v.jobs.jobs[0]!);
      v.jobs.total_count = 6;
    },
    (v) => {
      v.jobs.total_count = 100;
    },
  ];
  for (const mutate of mutations) {
    const current = structuredClone(fixture());
    mutate(current);
    assert.throws(() => verifyPrivateCiEvidence(identity, current.runs, current.jobs));
  }
});

test("private CI accepts legacy caller runs without the optional final gate", () => {
  const data = fixture();
  data.jobs.jobs.pop();
  data.jobs.total_count = 5;
  assert.deepEqual(verifyPrivateCiEvidence(identity, data.runs, data.jobs), {
    runId: 99,
    runAttempt: 1,
  });
});

test("private CI permits a skipped Windows job only when undeclared", () => {
  const data = fixture();
  data.jobs.jobs[4]!.conclusion = "skipped";
  assert.deepEqual(
    verifyPrivateCiEvidence({ ...identity, hasWindows: false }, data.runs, data.jobs),
    { runId: 99, runAttempt: 1 }
  );
  assert.throws(() => verifyPrivateCiEvidence(identity, data.runs, data.jobs));
});

test("private CI rejects stale failures even if an older run passed", () => {
  const data = fixture();
  const stale = structuredClone(data.runs.workflow_runs[0]!);
  stale.id = 100;
  stale.conclusion = "failure";
  data.runs.workflow_runs.push(stale);
  data.runs.total_count = 2;
  assert.throws(() => verifyPrivateCiEvidence(identity, data.runs, data.jobs));
});

test("private CI accepts only the exact audited caller from a protected base SHA", async () => {
  const { runs, jobs } = fixture();
  const callerContent = await readFile("templates/bridge/private-source-ci.yml", "utf8");
  const repositoryPath = `repos/${identity.repository}`;
  const branchPath = `repos/${identity.repository}/branches/${stableBranch}`;
  const callerPath = `repos/${identity.repository}/contents/.github/workflows/private-source-ci.yml?ref=${identity.baseSha}`;
  const defaultCallerPath = `repos/${identity.repository}/contents/.github/workflows/private-source-ci.yml?ref=${defaultBranchSha}`;
  const runCallerPath = `repos/${identity.repository}/contents/.github/workflows/private-source-ci.yml?ref=${runHeadSha}`;
  const runPath = `repos/${identity.repository}/actions/workflows/private-source-ci.yml/runs?event=pull_request_target&per_page=100`;
  const jobPath = `repos/${identity.repository}/actions/runs/99/jobs?per_page=100&filter=latest`;
  const caller = {
    path: ".github/workflows/private-source-ci.yml",
    type: "file",
    encoding: "base64",
    content: Buffer.from(callerContent).toString("base64"),
  };
  const responses = new Map<string, unknown>([
    [repositoryPath, { default_branch: stableBranch }],
    [callerPath, caller],
    [branchPath, { commit: { sha: defaultBranchSha } }],
    [defaultCallerPath, caller],
    [runCallerPath, caller],
    [runPath, runs],
    [jobPath, jobs],
  ]);
  const reader = {
    get: async (path: string): Promise<unknown> => responses.get(path),
  };
  assert.deepEqual(await fetchAndVerifyPrivateCiEvidence(reader, identity), {
    runId: 99,
    runAttempt: 1,
  });

  for (const status of ["queued", "in_progress", "completed"]) {
    const pending = fixture().runs;
    pending.workflow_runs[0]!.status = status;
    pending.workflow_runs[0]!.conclusion = "failure";
    const requested: string[] = [];
    await assert.rejects(
      fetchAndVerifyPrivateCiEvidence(
        {
          get: async (path: string): Promise<unknown> => {
            requested.push(path);
            return path === runPath ? pending : responses.get(path);
          },
        },
        identity
      ),
      (error: unknown) => error instanceof PrivateCiPendingError === (status !== "completed")
    );
    assert.deepEqual(requested, [
      repositoryPath,
      callerPath,
      branchPath,
      defaultCallerPath,
      runPath,
    ]);
  }

  for (const invalid of [
    { ...caller, content: Buffer.from(`${callerContent}# altered`).toString("base64") },
    { ...caller, path: ".github/workflows/unknown.yml" },
    { ...caller, type: "dir" },
    { ...caller, encoding: "utf8" },
  ]) {
    await assert.rejects(
      fetchAndVerifyPrivateCiEvidence(
        {
          get: async (path: string): Promise<unknown> =>
            path === callerPath ? invalid : responses.get(path),
        },
        identity
      )
    );
  }
  const invalidDefaultCaller = {
    ...caller,
    content: Buffer.from(`${callerContent}# altered current default caller`).toString("base64"),
  };
  await assert.rejects(
    fetchAndVerifyPrivateCiEvidence(
      {
        get: async (path: string): Promise<unknown> =>
          path === defaultCallerPath ? invalidDefaultCaller : responses.get(path),
      },
      identity
    )
  );
  const invalidRunCaller = {
    ...caller,
    content: Buffer.from(`${callerContent}# altered default-branch caller`).toString("base64"),
  };
  await assert.rejects(
    fetchAndVerifyPrivateCiEvidence(
      {
        get: async (path: string): Promise<unknown> =>
          path === runCallerPath ? invalidRunCaller : responses.get(path),
      },
      identity
    )
  );
  await assert.rejects(
    fetchAndVerifyPrivateCiEvidence(reader, { ...identity, baseSha: "c".repeat(40) })
  );
});

test("native CI acceptance binds private repo, PR and exact merge parents", async () => {
  const { runs, jobs } = fixture();
  const mergeSha = "d".repeat(40);
  const callerContent = await readFile("templates/bridge/private-source-ci.yml", "utf8");
  const branchPath = `repos/${identity.repository}/branches/${stableBranch}`;
  const callerPath = `repos/${identity.repository}/contents/.github/workflows/private-source-ci.yml?ref=${identity.baseSha}`;
  const defaultCallerPath = `repos/${identity.repository}/contents/.github/workflows/private-source-ci.yml?ref=${defaultBranchSha}`;
  const runCallerPath = `repos/${identity.repository}/contents/.github/workflows/private-source-ci.yml?ref=${runHeadSha}`;
  const runPath = `repos/${identity.repository}/actions/workflows/private-source-ci.yml/runs?event=pull_request_target&per_page=100`;
  const jobsPath = `repos/${identity.repository}/actions/runs/99/jobs?per_page=100&filter=latest`;
  const request = {
    repository: identity.repository,
    prNumber: identity.prNumber,
    baseSha: identity.baseSha,
    headSha: identity.headSha,
    mergeSha,
    linuxShards: identity.linuxShards,
    hasWindows: identity.hasWindows,
  };
  const values = new Map<string, unknown>([
    [
      `repos/${identity.repository}`,
      { private: true, full_name: identity.repository, default_branch: stableBranch },
    ],
    [
      `repos/${identity.repository}/pulls/${identity.prNumber}`,
      {
        number: identity.prNumber,
        state: "open",
        base: { ref: stableBranch, sha: identity.baseSha, repo: { full_name: identity.repository } },
        head: {
          sha: identity.headSha,
          ref: identity.headBranch,
          repo: { full_name: identity.repository },
        },
      },
    ],
    [
      `repos/${identity.repository}/git/commits/${mergeSha}`,
      { sha: mergeSha, parents: [{ sha: identity.baseSha }, { sha: identity.headSha }] },
    ],
    [
      callerPath,
      {
        path: ".github/workflows/private-source-ci.yml",
        type: "file",
        encoding: "base64",
        content: Buffer.from(callerContent).toString("base64"),
      },
    ],
    [branchPath, { commit: { sha: defaultBranchSha } }],
    [
      defaultCallerPath,
      {
        path: ".github/workflows/private-source-ci.yml",
        type: "file",
        encoding: "base64",
        content: Buffer.from(callerContent).toString("base64"),
      },
    ],
    [
      runCallerPath,
      {
        path: ".github/workflows/private-source-ci.yml",
        type: "file",
        encoding: "base64",
        content: Buffer.from(callerContent).toString("base64"),
      },
    ],
    [runPath, runs],
    [jobsPath, jobs],
  ]);
  const reader = { get: async (path: string): Promise<unknown> => values.get(path) };
  assert.deepEqual(await fetchAndVerifyPrivateCiForPull(reader, request), {
    runId: 99,
    runAttempt: 1,
  });

  const repos = values.get(`repos/${identity.repository}`) as {
    private: boolean;
    full_name: string;
  };
  const pull = values.get(`repos/${identity.repository}/pulls/${identity.prNumber}`) as {
    state: string;
    base: { ref: string; sha: string; repo: { full_name: string } };
    head: { sha: string; ref: string; repo: { full_name: string } };
  };
  const merge = values.get(`repos/${identity.repository}/git/commits/${mergeSha}`) as {
    sha: string;
    parents: Array<{ sha: string }>;
  };
  const obsolete: Array<() => void> = [
    () => {
      pull.base.ref = developmentBranch;
    },
    () => {
      pull.state = "closed";
    },
    () => {
      pull.base.sha = "c".repeat(40);
    },
    () => {
      pull.head.sha = "c".repeat(40);
    },
  ];
  for (const mutate of obsolete) {
    const before = structuredClone(pull);
    mutate();
    await assert.rejects(fetchAndVerifyPrivateCiForPull(reader, request), {
      name: "CliError",
      exitCode: 75,
    });
    Object.assign(pull, before);
  }
  const invalids: Array<() => void> = [
    () => {
      repos.private = false;
    },
    () => {
      pull.head.repo.full_name = "outside/fork";
    },
    () => {
      merge.parents[0]!.sha = "c".repeat(40);
    },
    () => {
      merge.parents.reverse();
    },
  ];
  for (const mutate of invalids) {
    const repoBefore = structuredClone(repos);
    const pullBefore = structuredClone(pull);
    const mergeBefore = structuredClone(merge);
    mutate();
    await assert.rejects(fetchAndVerifyPrivateCiForPull(reader, request));
    Object.assign(repos, repoBefore);
    Object.assign(pull, pullBefore);
    Object.assign(merge, mergeBefore);
  }
});

test("private dev run title cannot reuse a main result at identical SHAs", () => {
  const { runs, jobs } = fixture();
  const dev = { ...identity, targetBranch: developmentBranch };
  assert.throws(() => verifyPrivateCiEvidence(dev, runs, jobs));
  const run = runs.workflow_runs[0]!;
  run.name = `private-ci-${identity.prNumber}-${developmentBranch}-${identity.baseSha}-${identity.headSha}`;
  run.display_title = `private-ci-${identity.prNumber}-${developmentBranch}-${identity.baseSha}-${identity.headSha}`;
  run.pull_requests[0]!.base.ref = developmentBranch;
  assert.deepEqual(verifyPrivateCiEvidence(dev, runs, jobs), { runId: 99, runAttempt: 1 });
  assert.throws(() => verifyPrivateCiEvidence(identity, runs, jobs));
});

test("private dev caller initialization admits only the exact metadata snapshot", async () => {
  const { repository, prNumber, baseSha, headSha } = identity;
  const root = `repos/${repository}`;
  const caller = ".github/workflows/private-source-ci.yml";
  const template = await readFile("templates/bridge/private-source-ci.yml", "utf8");
  const mergeSha = "d".repeat(40);
  const treeSha = "e".repeat(40);
  const file = (path: string, content: string) => ({
    path,
    type: "file",
    encoding: "base64",
    content: Buffer.from(content).toString("base64"),
  });
  const pull = {
    number: prNumber,
    state: "open",
    author_association: "OWNER",
    base: { ref: developmentBranch, sha: baseSha, repo: { private: true, full_name: repository } },
    head: { ref: "chore/private-ci", sha: headSha, repo: { full_name: repository } },
  };
  const compare = {
    status: "ahead",
    ahead_by: 1,
    behind_by: 0,
    merge_base_commit: { sha: baseSha },
    files: [{ filename: caller, status: "added" }],
  };
  const values = new Map<string, unknown>([
    [root, { private: true, full_name: repository }],
    [`${root}/pulls/${prNumber}`, pull],
    [`${root}/compare/${baseSha}...${headSha}`, compare],
    [
      `${root}/git/commits/${headSha}`,
      { sha: headSha, tree: { sha: treeSha }, parents: [{ sha: baseSha }] },
    ],
    [
      `${root}/git/commits/${mergeSha}`,
      { sha: mergeSha, tree: { sha: treeSha }, parents: [{ sha: baseSha }, { sha: headSha }] },
    ],
    [
      `${root}/git/trees/${headSha}?recursive=1`,
      {
        truncated: false,
        tree: [{ path: caller, type: "blob", mode: "100644" }],
      },
    ],
    [`${root}/contents/${caller}?ref=${headSha}`, file(caller, template)],
  ]);
  const reader = { get: async (path: string): Promise<unknown> => values.get(path) };
  const verify = () => isApprovedPrivateCiBootstrap(reader, repository, prNumber, baseSha, headSha);
  const request = { ...identity, mergeSha, targetBranch: developmentBranch };
  assert.equal(await verify(), true);
  const verifyTransfer = () =>
    isApprovedPrivateCiBootstrap(reader, repository, prNumber, baseSha, headSha, true);
  assert.equal(await verifyTransfer(), false);
  values.set(`${root}/pulls/${prNumber}`, {
    ...pull,
    draft: false,
    base: { ...pull.base, ref: stableBranch },
    head: { ...pull.head, ref: developmentBranch },
  });
  assert.equal(await verifyTransfer(), true);
  assert.equal(await verify(), false);
  values.set(`${root}/contents/${caller}?ref=${headSha}`, file(caller, template + "# modified"));
  assert.equal(await verifyTransfer(), false);
  values.set(`${root}/contents/${caller}?ref=${headSha}`, file(caller, template));
  values.set(`${root}/pulls/${prNumber}`, pull);
  assert.deepEqual(await fetchAndVerifyPrivateCiForPull(reader, request), { bootstrap: true });
  // Upgrading from any already approved base caller to the current template is
  // a single-file, one-commit change and must not require pin-shape equality.
  values.set(`${root}/contents/${caller}?ref=${baseSha}`, file(caller, template));
  values.set(`${root}/compare/${baseSha}...${headSha}`, {
    ...compare,
    files: [{ filename: caller, status: "modified" }],
  });
  assert.equal(await verify(), true);
  // The same one-file caller upgrade is also admissible on a non-draft stable PR.
  values.set(`${root}/pulls/${prNumber}`, {
    ...pull,
    draft: false,
    base: { ...pull.base, ref: stableBranch },
  });
  assert.equal(await verify(), true);
  values.set(`${root}/pulls/${prNumber}`, pull);
  values.delete(`${root}/contents/${caller}?ref=${baseSha}`);
  values.set(`${root}/compare/${baseSha}...${headSha}`, compare);
  for (const [path, invalid] of [
    [
      `${root}/compare/${baseSha}...${headSha}`,
      { ...compare, files: [...compare.files, { filename: "src/index.ts", status: "modified" }] },
    ],
    [`${root}/contents/${caller}?ref=${headSha}`, file(caller, template + "# modified")],
    [`${root}/contents/${caller}?ref=${baseSha}`, file(caller, "unapproved")],
    [`${root}/pulls/${prNumber}`, { ...pull, author_association: "NONE" }],
    [`${root}/pulls/${prNumber}`, { ...pull, base: { ...pull.base, ref: stableBranch } }],
  ] as const) {
    const original = values.get(path);
    values.set(path, invalid);
    assert.equal(await verify(), false);
    if (original === undefined) values.delete(path);
    else values.set(path, original);
  }
  values.set(`${root}/pulls/${prNumber}`, pull);
  values.set(`${root}/git/commits/${headSha}`, {
    sha: headSha,
    tree: { sha: treeSha },
    parents: [{ sha: baseSha }],
  });
  values.set(`${root}/compare/${baseSha}...${headSha}`, compare);
  values.delete(`${root}/contents/${caller}?ref=${baseSha}`);

  values.set(root, { private: false, full_name: repository });
  values.set(root, { private: true, full_name: repository });
  values.set(`${root}/contents/${caller}?ref=${baseSha}`, file(caller, template));
  values.delete(`${root}/contents/${caller}?ref=${baseSha}`);
  values.set(`${root}/git/commits/${mergeSha}`, {
    sha: mergeSha,
    tree: { sha: "f".repeat(40) },
    parents: [{ sha: baseSha }, { sha: headSha }],
  });
  await assert.rejects(fetchAndVerifyPrivateCiForPull(reader, request));
});

test("private source CI caller template pin is approved for the repaired worker", async () => {
  const template = await readFile("templates/bridge/private-source-ci.yml", "utf8");
  const policy = JSON.parse(await readFile("policies/security.json", "utf8")) as {
    approved_workflows: { path: string; sha256: string }[];
  };
  const workerSha = "28d50e4e7dfa3529ada03424b392059e9038f9ad";
  const digest = createHash("sha256")
    .update(template.replace(/\\r\\n/g, "\\n"))
    .digest("hex");

  assert.ok(template.includes("private-source-ci.yml@" + workerSha));
  assert.ok(template.includes("action_worker_sha: " + workerSha));
  assert.ok(
    policy.approved_workflows.some(
      (item) => item.path === ".github/workflows/private-source-ci.yml" && item.sha256 === digest
    )
  );
});
