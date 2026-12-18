import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { trustedPaths } from "../scripts/trusted-change-set.ts";

function isSafe(path: string): boolean {
  try {
    return trustedPaths({ acmr_paths: [path], acr_paths: [] }, "acmr_paths").length === 1;
  } catch {
    return false;
  }
}

test("path safety checks agree with the Rust shadow corpus", () => {
  const corpus = readFileSync(
    new URL("../rust-engine/corpus/path-safety-cases.txt", import.meta.url),
    "utf8"
  );
  for (const row of corpus.split(/\r?\n/)) {
    if (row === "") continue;
    const [path = "", expected = ""] = row.split("\t");
    assert.equal(isSafe(path), expected === "1", `unexpected authority result for ${row}`);
  }
});

test("path safety respects the shared length bound", () => {
  assert.equal(isSafe("a".repeat(512)), true);
  assert.equal(isSafe("a".repeat(513)), false);
});
