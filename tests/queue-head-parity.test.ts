import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { mergeGroupHeadRefPattern } from "../scripts/ci-scope-receipt.ts";

function isAcceptedByAuthority(headRef: string): boolean {
  if (!mergeGroupHeadRefPattern.test(headRef)) return false;
  const prDigits = headRef.match(/\/pr-([0-9]+)-/)?.[1] ?? "";
  return Number.isSafeInteger(Number(prDigits));
}

test("merge queue head refs agree across the TypeScript authority and the Rust shadow corpus", () => {
  const corpus = readFileSync(
    new URL("../rust-engine/corpus/queue-head-refs.txt", import.meta.url),
    "utf8"
  );
  let cases = 0;
  for (const row of corpus.split("\n")) {
    if (row === "") continue;
    const [expected, headRef] = row.split("\t");
    assert.equal(
      isAcceptedByAuthority(headRef ?? ""),
      expected === "match",
      `unexpected TypeScript result for ${headRef ?? ""}`
    );
    cases += 1;
  }
  assert.ok(cases >= 20, "the shared corpus must cover the authority boundary");
});
