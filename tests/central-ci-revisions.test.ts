import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

type Step = { id?: string; run?: string; shell?: string };
function steps(file: string, job: string): Step[] {
  return parse(readFileSync(`.github/workflows/central-ci-${file}.yml`, "utf8")).jobs[job].steps;
}
const prepare = steps("dispatch", "prepare");
const bind = prepare.find((step) => step.id === "revisions")!.run!;
const head = "a".repeat(40);
const base = "b".repeat(40);
const merge = "c".repeat(40);
const facts = { head_sha: head, base_sha: base, diff_base_sha: base, control_ref: base, merge_sha: merge };

function execute(script: string, payload: Record<string, string>, env: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "ci-revisions-"));
  try {
    const event = join(root, "event.json");
    const output = join(root, "output");
    writeFileSync(event, JSON.stringify({ client_payload: payload }));
    writeFileSync(output, "");
    const result = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: output, ...env },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr);
    const lines = readFileSync(output, "utf8").trim().split("\n").filter(Boolean);
    return { log: result.stdout, values: Object.fromEntries(lines.map((line) => line.split("="))) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("public and private PRs transport masked revisions without sending them as job outputs", () => {
  const payload = { repository: "example/project", head_sha: head, base_sha: base };
  for (const privateRepo of [true, false]) {
    const mock = `curl() { echo '{"private":${privateRepo}}'; }\n`;
    const { log } = execute(mock + prepare[0]!.run, payload);
    assert.equal(log.includes("::add-mask::example/project"), privateRepo);
    for (const sha of [base, head]) assert.ok(log.includes("::add-mask::" + sha));
    const { values } = execute(bind, payload, facts);
    assert.deepEqual(values, {
      head_sha: "head_sha",
      base_sha: "base_sha",
      diff_base_sha: "base_sha",
      control_ref: "base_sha",
      merge_sha: merge,
    });
    for (const job of ["native-private-pilot", "native-private-ref", "security", "finalize", "linux"]) {
      const first = steps(job === "linux" ? "sandbox" : "dispatch", job)[0]!;
      assert.equal(first.id, "identities");
      const local = execute(first.run!, payload).values;
      for (const key of Object.keys(facts) as (keyof typeof facts)[]) {
        assert.equal(local[values[key]] || values[key], facts[key]);
      }
    }
  }
});

test("legacy dispatch, queue and candidate control retain separate verified revisions", () => {
  const { values } = execute(bind, { head_sha: head }, facts);
  assert.equal(values.base_sha, base);
  assert.equal(values.control_ref, base);
  const diff = "d".repeat(40);
  const queue = execute(
    bind,
    { head_sha: head, merge_group_base_sha: base },
    {
      ...facts,
      control_ref: head,
      diff_base_sha: diff,
    }
  ).values;
  assert.equal(queue.control_ref, "head_sha");
  assert.equal(queue.base_sha, "merge_group_base_sha");
  assert.equal(queue.diff_base_sha, diff);
  assert.throws(() => execute(bind, { head_sha: base }, facts), /Head revision mismatch/);
  assert.throws(
    () => execute(bind, { head_sha: head }, { ...facts, control_ref: "main" }),
    /Invalid resolved/
  );
});
