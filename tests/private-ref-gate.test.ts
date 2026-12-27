import assert from "node:assert/strict";
import { test } from "node:test";
import { repositoryBranches } from "../scripts/branch-publication-policy.ts";
import { parsePrivateRefArgs } from "../scripts/private-ref-gate.ts";

const repository = "fongap-labs/ai-gateway";
const betaBranch = repositoryBranches(repository).find(
  (record) => !record.isDefault && record.channels.includes("beta")
)!.branch;
const valid = [
  repository,
  "a".repeat(40),
  "b".repeat(40),
  '["checks","desktop"]',
  "true",
  betaBranch,
];

test("private branch evidence CLI requires immutable exact source identity", () => {
  assert.deepEqual(parsePrivateRefArgs(valid), {
    repository,
    beforeSha: "a".repeat(40),
    headSha: "b".repeat(40),
    linuxShards: ["checks", "desktop"],
    hasWindows: true,
    branchName: betaBranch,
  });
});

test("private branch CLI rejects missing or ambiguous evidence", () => {
  const invalid: string[][] = [
    valid.slice(1),
    [...valid, "extra"],
    ["bad/path/repo", ...valid.slice(1)],
    [...valid.slice(0, 5), "unmanaged-branch"],
    [valid[0]!, valid[1]!, valid[1]!, ...valid.slice(3)],
    [...valid.slice(0, 3), "not-json", "true"],
    [...valid.slice(0, 3), "[]", "true"],
    [...valid.slice(0, 3), '["checks","checks"]', "true"],
    [...valid.slice(0, 4), "default"],
  ];
  for (const args of invalid) assert.throws(() => parsePrivateRefArgs(args));
});
