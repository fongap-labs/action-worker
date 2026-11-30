import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyIncrement,
  collectMetrics,
  isSuccessfulRun,
  mapWithLimit,
  parseFixture,
  renderMetrics,
} from "../scripts/update-work-metrics.ts";

const source = `# Action Worker

<!-- work-metrics:start -->
old
<!-- work-metrics:end -->
`;

test("metrics rendering preserves badge order and is idempotent", () => {
  const counts = parseFixture(
    '{"dispatch":7,"pr_governance":12,"ai_review":9,"gate":12,"release_governance":3}'
  );
  const rendered = renderMetrics(source, counts, "fongap-labs/action-worker");
  assert.match(rendered, /Task%20Dispatch-7-2A5588\?style=flat-square&labelColor=1B2A41/);
  assert.match(rendered, /PR%20Governance-12-2E6B73\?/);
  assert.match(rendered, /AI%20Review-9-4B4F8F\?/);
  assert.match(rendered, /Release%20Governance-3-8C6D3F\?/);
  const order = [
    "Task%20Dispatch-",
    "AI%20Review-",
    "PR%20Governance-",
    "Release%20Governance-",
    "Status",
  ];
  const positions = order.map((token) => rendered.indexOf(token));
  assert.deepEqual(
    positions,
    [...positions].sort((left, right) => left - right)
  );
  assert.equal(renderMetrics(rendered, counts, "fongap-labs/action-worker"), rendered);
  assert.equal(
    renderMetrics(source.replaceAll("\n", "\r\n"), counts, "fongap-labs/action-worker").includes(
      "\r"
    ),
    false
  );
});

test("Task Dispatch counts only successful Handle Task Dispatch repository runs", () => {
  const path = ".github/workflows/handle-task-dispatch.yml";
  assert.equal(
    isSuccessfulRun(
      {
        path,
        event: "repository_dispatch",
        conclusion: "success",
      },
      path
    ),
    true
  );
  assert.equal(
    isSuccessfulRun(
      {
        path,
        event: "repository_dispatch",
        conclusion: "failure",
      },
      path
    ),
    false
  );
  assert.equal(
    isSuccessfulRun(
      {
        path,
        event: "push",
        conclusion: "success",
      },
      path
    ),
    false
  );
  assert.equal(
    isSuccessfulRun(
      {
        path: ".github/workflows/handle-pr-dispatch.yml",
        event: "repository_dispatch",
        conclusion: "success",
      },
      path
    ),
    false
  );
});

test("metrics split capped searches and count only verified control runs", async () => {
  const repository = "fongap-labs/action-worker";
  const from = "2026-11-27T00:00:00.000Z";
  const to = "2026-11-27T00:00:03.000Z";
  const paths: string[] = [];
  const counts = await collectMetrics(
    {
      async get(path) {
        paths.push(path);
        if (path === "repos/" + repository) return { created_at: from };
        if (path.endsWith("/runs/2/jobs?per_page=100")) {
          return {
            jobs: [{ steps: [{ name: "Run AI review", conclusion: "success" }] }],
          };
        }
        const query = new URL("https://api.github.com/" + path).searchParams;
        assert.equal(query.get("event"), "repository_dispatch");
        assert.equal(query.get("status"), "success");
        const [start, end] = (query.get("created") ?? "").split("..");
        if (start === from && end === to) {
          return { total_count: 1000, workflow_runs: [] };
        }
        const isFirst = start === from && end === "2026-11-27T00:00:01.000Z";
        assert.ok(isFirst || (start === "2026-11-27T00:00:02.000Z" && end === to));
        return {
          total_count: 1,
          workflow_runs: [
            {
              id: isFirst ? 1 : 2,
              path: isFirst
                ? ".github/workflows/handle-task-dispatch.yml"
                : ".github/workflows/handle-pr-dispatch.yml",
              created_at: start,
              event: "repository_dispatch",
              conclusion: "success",
            },
          ],
        };
      },
    },
    repository,
    Date.parse(to)
  );
  assert.deepEqual(counts, {
    dispatch: 1,
    pr_governance: 1,
    ai_review: 1,
    gate: 0,
    release_governance: 0,
  });
  assert.equal(paths.length, 5);
  await assert.rejects(
    collectMetrics(
      {
        async get(path) {
          return path === "repos/" + repository
            ? { created_at: from }
            : { total_count: 2, workflow_runs: [] };
        },
      },
      repository,
      Date.parse(to)
    ),
    /history is incomplete/
  );
});

test("metrics jobs use bounded concurrency and preserve result order", async () => {
  let active = 0;
  let peak = 0;
  const values = await mapWithLimit([1, 2, 3, 4, 5], 2, async (value) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return value * 2;
  });
  assert.equal(peak, 2);
  assert.deepEqual(values, [2, 4, 6, 8, 10]);
  await assert.rejects(() => mapWithLimit([1], 0, async (value) => value));
});

test("increment mode reads the current badges and derives the gate count", () => {
  const current = renderMetrics(
    source,
    {
      dispatch: 7,
      pr_governance: 12,
      ai_review: 9,
      gate: 12,
      release_governance: 3,
    },
    "fongap-labs/action-worker"
  );
  assert.deepEqual(
    applyIncrement(current, {
      dispatch: 1,
      pr_governance: 1,
      ai_review: 1,
      release_governance: 0,
    }),
    {
      dispatch: 8,
      pr_governance: 13,
      ai_review: 10,
      gate: 13,
      release_governance: 3,
    }
  );
});

test("fixture counts reject fractional or negative values", () => {
  assert.throws(() =>
    parseFixture('{"dispatch":1.5,"pr_governance":0,"ai_review":0,"gate":0,"release_governance":0}')
  );
  assert.throws(() =>
    parseFixture('{"dispatch":-1,"pr_governance":0,"ai_review":0,"gate":0,"release_governance":0}')
  );
});
