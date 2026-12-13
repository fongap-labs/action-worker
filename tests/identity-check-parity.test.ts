import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const activeBranches = ["main", "dev", "next"];
const isActiveBranch = (branch: string) => activeBranches.includes(branch);
const shaPattern = /^[0-9a-f]{40}$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

test("identity checks agree with the Rust shadow corpus", () => {
  const corpus = readFileSync(
    new URL("../rust-engine/corpus/identity-check-cases.txt", import.meta.url),
    "utf8"
  );
  for (const row of corpus.split("\n")) {
    if (row === "") continue;
    const [sha = "", branch = "", repository = "", expected = ""] = row.split("\t");
    const actual =
      `${Number(shaPattern.test(sha))}${Number(isActiveBranch(branch))}` +
      `${Number(repositoryPattern.test(repository))}`;
    assert.equal(actual, expected, `unexpected authority result for ${row}`);
  }
});
