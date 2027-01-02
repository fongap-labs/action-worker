import assert from "node:assert/strict";
import { test } from "node:test";
import {
  discoverFailedRuns,
  type FailedRunCandidate,
  findPublicRepairIssueLinks,
  publicRepairIssueSummary,
  safeDiscoveryFailure,
} from "../scripts/repair-failure-discovery.ts";
import { GithubHttpError } from "../scripts/github-api.ts";
import { CliError } from "../scripts/runtime-command.ts";

const since = "2026-11-20T00:00:00Z";
const head = "a".repeat(40);

function repo(name: string, isPrivate = false) {
  return {
    full_name: `fongap-labs/${name}`,
    owner: { login: "fongap-labs" },
    private: isPrivate,
    archived: false,
    disabled: false,
  };
}

function run(id: number, repository: string, conclusion = "failure") {
  return {
    id,
    repository: { full_name: repository },
    status: "completed",
    conclusion,
    created_at: "2026-11-21T00:01:00Z",
    head_sha: head,
    path: ".github/workflows/test.yml",
  };
}

test("discovery failures report only a fixed safe classification", () => {
  const limited = safeDiscoveryFailure(
    new GithubHttpError(403, undefined, { kind: "primary-rate-limit" })
  );
  assert.match(limited, /HTTP 403, primary-rate-limit/);
  const permission = safeDiscoveryFailure(
    new GithubHttpError(403, undefined, { kind: "permission", path: "/repos/secret/private" })
  );
  assert.match(permission, /HTTP 403, permission/);
  assert.doesNotMatch(permission, /secret\/private/);
  const contract = safeDiscoveryFailure(new CliError("fongap-labs/private-name", 77));
  assert.match(contract, /exit 77/);
  assert.match(safeDiscoveryFailure(new CliError("GitHub workflow inventory changed during discovery.", 75)), /RUNS_CHANGED/);
  assert.match(safeDiscoveryFailure(new CliError("GitHub discovery exceeds its bounded scan budget.", 75)), /SCAN_BUDGET/);
  assert.doesNotMatch(contract, /fongap-labs\/private-name/);
  assert.match(safeDiscoveryFailure(new Error("boom")), /did not complete/);
});

test("enumerates both public and private installation repositories without a hardcoded list", async () => {
  const paths: string[] = [];
  const candidates: FailedRunCandidate[] = [];
  const originalLog = console.log;
  let logged = false;
  console.log = () => {
    logged = true;
  };
  try {
    const summary = await discoverFailedRuns(
      {
        async get(path) {
          paths.push(path);
          if (path.startsWith("installation/repositories?")) {
            return { total_count: 2, repositories: [repo("gateway"), repo("private-vault", true)] };
          }
          if (path.includes("status=failure")) {
            const name = path.includes("private-vault") ? "private-vault" : "gateway";
            return {
              total_count: 1,
              workflow_runs: [run(name === "gateway" ? 41 : 42, `fongap-labs/${name}`)],
            };
          }
          if (path.includes("status=timed_out")) {
            return { total_count: 0, workflow_runs: [] };
          }
          throw new Error("unexpected read");
        },
      },
      "fongap-labs",
      since,
      (candidate) => {
        candidates.push(candidate);
      }
    );
    assert.deepEqual(summary, { repositories_scanned: 2, failures_found: 2 });
    assert.deepEqual(
      candidates.map((candidate) => candidate.is_private),
      [false, true]
    );
    assert.equal(paths.filter((path) => path.includes("actions/runs")).length, 4);
    assert.equal(logged, false);
  } finally {
    console.log = originalLog;
  }
});

test("pages installation inventory and failure runs without truncating the scan", async () => {
  const inventory = Array.from({ length: 101 }, (_, i) => repo(`repo-${i}`));
  const candidates: FailedRunCandidate[] = [];
  let pages = 0;
  const summary = await discoverFailedRuns(
    {
      async get(path) {
        if (path.startsWith("installation/repositories?")) {
          return {
            total_count: 101,
            repositories: path.endsWith("page=1") ? inventory.slice(0, 100) : inventory.slice(100),
          };
        }
        if (path.includes("status=timed_out")) return { total_count: 0, workflow_runs: [] };
        if (path.includes("/repo-0/actions/runs")) {
          pages += 1;
          const first = path.endsWith("page=1");
          return {
            total_count: 101,
            workflow_runs: Array.from({ length: first ? 100 : 1 }, (_, i) =>
              run(first ? i + 1 : 101, "fongap-labs/repo-0")
            ),
          };
        }
        return { total_count: 0, workflow_runs: [] };
      },
    },
    "fongap-labs",
    since,
    (candidate) => {
      candidates.push(candidate);
    }
  );
  assert.equal(summary.repositories_scanned, 101);
  assert.equal(summary.failures_found, 101);
  assert.equal(candidates.length, 101);
  assert.equal(pages, 2);
});

test("rejects cross-owner installation, duplicate repositories and unstable inventory", async () => {
  for (const repos of [
    [{ ...repo("other"), owner: { login: "outside" } }],
    [repo("same"), repo("same")],
  ]) {
    await assert.rejects(
      discoverFailedRuns(
        {
          async get() {
            return { total_count: repos.length, repositories: repos };
          },
        },
        "fongap-labs",
        since,
        () => undefined
      )
    );
  }
  await assert.rejects(
    discoverFailedRuns(
      {
        async get(path) {
          if (path.endsWith("page=1")) {
            return {
              total_count: 101,
              repositories: Array.from({ length: 100 }, (_, i) => repo(`repo-${i}`)),
            };
          }
          return { total_count: 102, repositories: [repo("last")] };
        },
      },
      "fongap-labs",
      since,
      () => undefined
    ),
    /changed/
  );
});

test("discovers GitHub-managed Dependabot failures alongside repository workflows", async () => {
  const candidates: FailedRunCandidate[] = [];
  const dynamic = {
    ...run(13, "fongap-labs/gateway"),
    path: "dynamic/dependabot/dependabot-updates",
    event: "dynamic",
    actor: { login: "dependabot[bot]" },
  };
  const summary = await discoverFailedRuns(
    {
      async get(path) {
        if (path.startsWith("installation/")) {
          return { total_count: 1, repositories: [repo("gateway")] };
        }
        return path.includes("status=failure")
          ? { total_count: 2, workflow_runs: [run(12, "fongap-labs/gateway"), dynamic] }
          : { total_count: 0, workflow_runs: [] };
      },
    },
    "fongap-labs",
    since,
    (candidate) => {
      candidates.push(candidate);
    }
  );
  assert.equal(summary.failures_found, 2);
  assert.deepEqual(candidates.map((candidate) => candidate.workflow_path), [
    ".github/workflows/test.yml",
    dynamic.path,
  ]);
});

test("rejects failed-run payloads with mismatched provenance or false success", async () => {
  for (const bad of [
    { conclusion: "success" },
    { status: "in_progress" },
    { head_sha: "not-a-sha" },
    { repository: { full_name: "outside/repository" } },
    { created_at: "2025-01-01T00:00:00Z" },
    { path: "unexpected.yml" },
    { path: "dynamic/dependabot/dependabot-updates", event: "push", actor: { login: "dependabot[bot]" } },
    { path: "dynamic/dependabot/dependabot-updates", event: "dynamic", actor: { login: "outside" } },
    { path: "dynamic/unknown", event: "dynamic", actor: { login: "dependabot[bot]" } },
  ]) {
    let calls = 0;
    await assert.rejects(
      discoverFailedRuns(
        {
          async get(path) {
            if (path.startsWith("installation/")) {
              return { total_count: 1, repositories: [repo("gateway")] };
            }
            if (path.includes("status=failure")) {
              return {
                total_count: 1,
                workflow_runs: [{ ...run(12, "fongap-labs/gateway"), ...bad }],
              };
            }
            return { total_count: 0, workflow_runs: [] };
          },
        },
        "fongap-labs",
        since,
        () => {
          calls += 1;
        }
      )
    );
    assert.equal(calls, 0);
  }
});

test("quota, permissions and incomplete pages fail closed rather than invent a complete scan", async () => {
  for (const inventory of [
    { total_count: 501, repositories: [] },
    { total_count: 2, repositories: [repo("only")] },
    { total_count: 1, repositories: [{ ...repo("one"), private: "unknown" }] },
  ]) {
    await assert.rejects(
      discoverFailedRuns(
        {
          async get() {
            return inventory;
          },
        },
        "fongap-labs",
        since,
        () => undefined
      )
    );
  }
  await assert.rejects(
    discoverFailedRuns(
      {
        async get(path) {
          if (path.startsWith("installation/")) {
            return { total_count: 1, repositories: [repo("gateway")] };
          }
          throw new Error("HTTP 403 forbidden");
        },
      },
      "fongap-labs",
      since,
      () => undefined
    ),
    /403/
  );
});

test("invalid owner or time range is rejected without touching GitHub", async () => {
  const cases: Array<[string, string]> = [
    ["outside/org", since],
    ["fongap-labs", "yesterday"],
  ];
  for (const [owner, cutoff] of cases) {
    let reads = 0;
    await assert.rejects(
      discoverFailedRuns(
        {
          async get() {
            reads += 1;
            throw new Error("must not read");
          },
        },
        owner,
        cutoff,
        () => undefined
      ),
      /scope/
    );
    assert.equal(reads, 0);
  }
});

test("a late repository permission failure does not deliver earlier candidates", async () => {
  const delivered: FailedRunCandidate[] = [];
  await assert.rejects(
    discoverFailedRuns(
      {
        async get(path) {
          if (path.startsWith("installation/repositories?")) {
            return { total_count: 2, repositories: [repo("private-source", true), repo("later")] };
          }
          if (path.includes("/private-source/actions/runs")) {
            if (path.includes("status=failure")) {
              return { total_count: 1, workflow_runs: [run(101, "fongap-labs/private-source")] };
            }
            return { total_count: 0, workflow_runs: [] };
          }
          throw new Error("HTTP 403: subsequent repository denied");
        },
      },
      "fongap-labs",
      since,
      (candidate) => {
        delivered.push(candidate);
      }
    ),
    /403/
  );
  assert.equal(delivered.length, 0);
});

test("successful scans dispatch only after the last repository and status page is validated", async () => {
  const delivered: FailedRunCandidate[] = [];
  let completedInventory = false;
  const summary = await discoverFailedRuns(
    {
      async get(path) {
        if (path.startsWith("installation/repositories?")) {
          return { total_count: 2, repositories: [repo("first"), repo("last", true)] };
        }
        if (path.includes("status=timed_out")) {
          if (path.includes("/last/actions/runs")) completedInventory = true;
          return { total_count: 0, workflow_runs: [] };
        }
        const name = path.includes("/first/") ? "first" : "last";
        return {
          total_count: 1,
          workflow_runs: [run(name === "first" ? 11 : 12, `fongap-labs/${name}`)],
        };
      },
    },
    "fongap-labs",
    since,
    (candidate) => {
      assert.equal(completedInventory, true);
      delivered.push(candidate);
    }
  );
  assert.deepEqual(summary, { repositories_scanned: 2, failures_found: 2 });
  assert.deepEqual(
    delivered.map((candidate) => candidate.run_id),
    [11, 12]
  );
});

test("an over-budget organization scan fails without partially delivering candidates", async () => {
  let deliveries = 0;
  const summary = discoverFailedRuns(
    {
      async get(path) {
        if (path.startsWith("installation/repositories?")) {
          return {
            total_count: 11,
            repositories: Array.from({ length: 11 }, (_, i) => repo(`source-${i}`)),
          };
        }
        if (path.includes("status=timed_out")) {
          return { total_count: 0, workflow_runs: [] };
        }
        const match = /repos\/fongap-labs\/source-(\d+)\/actions\/runs/.exec(path);
        const page = Number(/[?&]page=(\d+)/.exec(path)?.[1]);
        assert.ok(match);
        assert.ok(Number.isInteger(page) && page >= 1 && page <= 3);
        const index = Number(match[1]);
        return {
          total_count: 300,
          workflow_runs: Array.from({ length: 100 }, (_, i) =>
            run(index * 1000 + (page - 1) * 100 + i + 1, `fongap-labs/source-${index}`)
          ),
        };
      },
    },
    "fongap-labs",
    since,
    () => {
      deliveries += 1;
    }
  );
  await assert.rejects(summary, /candidate budget exceeded/);
  assert.equal(deliveries, 0);
});

test("scheduled linkage filters out private and unrelated failures before any Issue read", async () => {
  const candidates: FailedRunCandidate[] = [
    {
      repository: "fongap-labs/private-vault",
      is_private: true,
      run_id: 41,
      head_sha: head,
      conclusion: "failure",
      created_at: since,
      workflow_path: ".github/workflows/ci.yml",
    },
    {
      repository: "fongap-labs/action-worker",
      is_private: false,
      run_id: 42,
      head_sha: head,
      conclusion: "failure",
      created_at: since,
      workflow_path: ".github/workflows/ci.yml",
    },
    {
      repository: "fongap-labs/action-worker",
      is_private: true,
      run_id: 43,
      head_sha: head,
      conclusion: "failure",
      created_at: since,
      workflow_path: ".github/workflows/ci.yml",
    },
  ];
  candidates.push({
    ...candidates[1]!,
    run_id: 44,
  });
  const paths: string[] = [];
  const linked = await findPublicRepairIssueLinks(
    {
      async get(path) {
        paths.push(path);
        return [
          {
            number: 17,
            state: "open",
            body: `<!-- aw-repair-failure:v1 run=42 sha=${head} -->`,
          },
          {
            number: 19,
            state: "open",
            body: `<!-- aw-repair-failure:v1 run=41 sha=${head} -->`,
          },
        ];
      },
    },
    candidates
  );
  assert.equal(linked.public_candidates, 2);
  assert.deepEqual(linked.unlinked_run_ids, [44]);
  assert.deepEqual(linked.links, [{ run_id: 42, head_sha: head, issue_number: 17 }]);
  assert.deepEqual(paths, [
    "repos/fongap-labs/action-worker/issues?state=open&per_page=100&page=1",
  ]);
  const summary = publicRepairIssueSummary(
    linked.public_candidates,
    linked.links,
    linked.unlinked_run_ids
  );
  assert.match(summary, /runs\/44/);
  assert.match(summary, /without an associated open Issue: 1/);
  const bounded = publicRepairIssueSummary(
    21,
    [],
    Array.from({ length: 21 }, (_, index) => 100 + index)
  );
  assert.match(bounded, /runs\/119/);
  assert.doesNotMatch(bounded, /runs\/120/);
  assert.match(bounded, /Additional unlinked runs not displayed: 1/);
  assert.match(summary, /issues\/17/);
  assert.match(summary, /actions\/runs\/42/);
  assert.doesNotMatch(summary, /private-vault|runs\/41|runs\/43/);
  assert.doesNotMatch(summary, /<!--|<script>/);
});

test("no public findings skip Issue queries and public summary stays count-only", async () => {
  let reads = 0;
  const result = await findPublicRepairIssueLinks(
    {
      async get() {
        reads += 1;
        throw new Error("Unexpected Issue lookup");
      },
    },
    [
      {
        repository: "fongap-labs/internal-vault",
        is_private: true,
        run_id: 1,
        head_sha: head,
        conclusion: "failure",
        created_at: since,
        workflow_path: ".github/workflows/ci.yml",
      },
    ]
  );
  assert.equal(reads, 0);
  assert.deepEqual(result, { public_candidates: 0, links: [], unlinked_run_ids: [] });
  assert.doesNotMatch(publicRepairIssueSummary(0, [], []), /internal-vault|runs\/1/);
});
