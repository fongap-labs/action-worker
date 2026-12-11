import assert from "node:assert/strict";
import { test } from "node:test";
import { type CiRangeInputs, resolveCiChangeRange } from "../scripts/ci-change-range.ts";

const base = "a".repeat(40);
const head = "b".repeat(40);
const root = "c".repeat(40);
const input: CiRangeInputs = {
  event: "pull_request",
  prBase: base,
  prHead: head,
  pushBefore: base,
  sha: head,
};

test("CI range resolver preserves pull request and regular push heads", () => {
  const noGit = (): never => {
    throw new Error("Git should not be required for a normal PR or push");
  };
  assert.deepEqual(resolveCiChangeRange(input, noGit), { base, head });
  assert.deepEqual(resolveCiChangeRange({ ...input, event: "push" }, noGit), { base, head });
});

test("CI range resolver uses the current base branch merge base for pull requests", () => {
  const baseTip = "d".repeat(40);
  const calls: string[][] = [];
  const range = resolveCiChangeRange({ ...input, prBaseRef: "main" }, (args) => {
    calls.push(args);
    if (args[0] === "rev-parse") return baseTip;
    if (args[0] === "merge-base") return base;
    return "";
  });
  assert.deepEqual(range, { base, head });
  assert.deepEqual(calls, [
    ["check-ref-format", "refs/remotes/origin/main"],
    ["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"],
    ["merge-base", baseTip, head],
  ]);
});

test("CI range resolver does not fall back to a stale PR base when the current base is unavailable", () => {
  assert.throws(
    () =>
      resolveCiChangeRange({ ...input, prBaseRef: "main" }, (args) => {
        if (args[0] === "rev-parse") throw new Error("base ref unavailable");
        return "";
      }),
    /base ref unavailable/
  );
});
test("CI range resolver recovers the root on a zero-before initial push", () => {
  const calls: string[][] = [];
  const range = resolveCiChangeRange(
    { ...input, event: "push", pushBefore: "0".repeat(40) },
    (args) => {
      calls.push(args);
      return root;
    }
  );
  assert.deepEqual(range, { base: root, head });
  assert.deepEqual(calls, [["rev-list", "--max-parents=0", head]]);
});

test("CI range resolver validates every change since the merge queue base", () => {
  const noGit = (): never => {
    throw new Error("Git should not be required for a merge group");
  };
  const group = { ...input, event: "merge_group", mergeGroupBase: base, mergeGroupHead: head };
  assert.deepEqual(resolveCiChangeRange(group, noGit), { base, head });
  for (const invalid of [
    { ...group, mergeGroupBase: "" },
    { ...group, mergeGroupHead: root },
    { ...group, mergeGroupHead: undefined },
  ]) {
    assert.throws(() => resolveCiChangeRange(invalid, noGit), /Merge group range/);
  }
});

test("CI range resolver prefers parent and falls back to root for other events", () => {
  assert.deepEqual(
    resolveCiChangeRange({ ...input, event: "other" }, () => base),
    {
      base,
      head,
    }
  );
  const calls: string[][] = [];
  const result = resolveCiChangeRange({ ...input, event: "other" }, (args) => {
    calls.push(args);
    if (args[0] === "rev-parse") throw new Error("first commit has no parent");
    return root;
  });
  assert.deepEqual(result, { base: root, head });
  assert.deepEqual(calls, [
    ["rev-parse", `${head}^`],
    ["rev-list", "--max-parents=0", head],
  ]);
});
