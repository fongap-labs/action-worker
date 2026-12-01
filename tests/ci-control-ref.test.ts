import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveCiControlDecision } from "../scripts/resolve-ci-control-ref.ts";

const headSha = "a".repeat(40);

function pull(
  options: {
    association?: string;
    baseRef?: string;
    baseSha?: string;
    headRepo?: string;
    headRef?: string;
    headSha?: string;
    state?: string;
  } = {}
): Record<string, unknown> {
  return {
    state: options.state ?? "open",
    author_association: options.association ?? "MEMBER",
    base: {
      ref: options.baseRef ?? "main",
      sha: options.baseSha ?? "b".repeat(40),
      repo: { full_name: "fongap-labs/example" },
    },
    head: {
      sha: options.headSha ?? headSha,
      ref: options.headRef ?? "fix/example",
      repo: { full_name: options.headRepo ?? "fongap-labs/example" },
    },
  };
}

test("normal PRs pin CI control to the immutable base commit", () => {
  assert.deepEqual(
    resolveCiControlDecision("fongap-labs/example", headSha, pull(), ["src/index.ts"]),
    {
      candidate_control: false,
      control_changed: false,
      control_ref: "b".repeat(40),
    }
  );
  for (const baseSha of ["main", "", "abc"]) {
    assert.throws(
      () => resolveCiControlDecision("fongap-labs/example", headSha, pull({ baseSha }), []),
      /immutable base SHA/
    );
  }
});

test("trusted same-repository CI control changes self-validate at the immutable head", () => {
  for (const path of [
    ".github/execution-manifest.json",
    ".github/scripts/central-ci.sh",
    ".github/scripts/central-ci.ps1",
    ".github/scripts/server-edge-ci.sh",
    ".github/test-pack.json",
  ]) {
    assert.deepEqual(
      resolveCiControlDecision(
        "fongap-labs/example",
        headSha,
        pull({ association: "COLLABORATOR" }),
        [path]
      ),
      {
        candidate_control: true,
        control_changed: true,
        control_ref: headSha,
      }
    );
  }
});

test("fork PRs cannot replace trusted CI control", () => {
  assert.throws(
    () =>
      resolveCiControlDecision("fongap-labs/example", headSha, pull({ headRepo: "outside/fork" }), [
        ".github/scripts/central-ci.sh",
      ]),
    /trusted same-repository maintainer PR/
  );
});

test("untrusted same-repository authors cannot replace CI control", () => {
  assert.throws(
    () =>
      resolveCiControlDecision(
        "fongap-labs/example",
        headSha,
        pull({ association: "CONTRIBUTOR" }),
        [".github/execution-manifest.json"]
      ),
    /trusted same-repository maintainer PR/
  );
});

test("candidate CI control resolution fails closed on stale head SHA", () => {
  assert.throws(
    () =>
      resolveCiControlDecision("fongap-labs/example", headSha, pull({ headSha: "c".repeat(40) }), [
        ".github/scripts/central-ci.sh",
      ]),
    /head changed/
  );
});

test("CI control cannot be selected from an unadmitted target or managed source", () => {
  for (const options of [{ baseRef: "dev" }, { headRef: "dev" }, { headRef: "main" }]) {
    assert.throws(
      () => resolveCiControlDecision("fongap-labs/example", headSha, pull(options), []),
      /outside the admitted main CI branch direction/
    );
  }
});

test("explicit dev CI uses the immutable dev control and refuses managed branch heads", () => {
  const repo = "fongap-labs/example";
  const dev = pull({ baseRef: "dev" });
  assert.deepEqual(resolveCiControlDecision(repo, headSha, dev, [], "dev"), {
    candidate_control: false,
    control_changed: false,
    control_ref: "b".repeat(40),
  });
  for (const options of [
    { baseRef: "main" },
    { baseRef: "dev", headRef: "main" },
    { baseRef: "dev", headRef: "dev" },
    { baseRef: "dev", headRepo: "outside/fork" },
  ]) {
    assert.throws(() => resolveCiControlDecision(repo, headSha, pull(options), [], "dev"));
  }
});
