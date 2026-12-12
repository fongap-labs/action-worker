import assert from "node:assert/strict";
import test from "node:test";
import { compareContextPaths } from "../scripts/compare-shadow-context.ts";

test("shadow comparison matches identical path sets regardless of order or duplicates", () => {
  assert.deepEqual(compareContextPaths(["a.txt", "b.txt"], ["b.txt", "a.txt", "a.txt"]), {
    context_count: 2,
    rust_count: 2,
    missing: [],
    extra: [],
    is_match: true,
  });
});

test("shadow comparison reports missing and extra paths deterministically", () => {
  assert.deepEqual(compareContextPaths(["a.txt", "c.txt"], ["b.txt", "c.txt"]), {
    context_count: 2,
    rust_count: 2,
    missing: ["a.txt"],
    extra: ["b.txt"],
    is_match: false,
  });
});
