import assert from "node:assert/strict";
import { test } from "node:test";
import { parseNativePrivateCiArgs, verifyPrivateCiSnapshot } from "../scripts/private-ci-gate.ts";
import { PrivateCiPendingError } from "../scripts/private-ci-wait.ts";
import { CliError } from "../scripts/runtime-command.ts";

const valid = [
  "fongap-labs/ai-gateway",
  "491",
  "a".repeat(40),
  "b".repeat(40),
  "c".repeat(40),
  '["checks","deny"]',
  "true",
];

test("native private CI CLI requires a complete immutable identity", () => {
  assert.deepEqual(parseNativePrivateCiArgs(valid), {
    repository: "fongap-labs/ai-gateway",
    prNumber: 491,
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    mergeSha: "c".repeat(40),
    linuxShards: ["checks", "deny"],
    hasWindows: true,
  });
});

test("native private CI CLI rejects incomplete, mutable, or malformed identities", () => {
  const broken: string[][] = [
    valid.slice(0, -1),
    [...valid, "unused"],
    ["bad/repo/name", ...valid.slice(1)],
    [valid[0]!, "0", ...valid.slice(2)],
    [valid[0]!, "1e3", ...valid.slice(2)],
    [valid[0]!, valid[1]!, "main", ...valid.slice(3)],
    [...valid.slice(0, 5), "not-json", "true"],
    [...valid.slice(0, 5), "[]", "true"],
    [...valid.slice(0, 5), '["checks","checks"]', "true"],
    [...valid.slice(0, 6), "default"],
  ];
  for (const args of broken) assert.throws(() => parseNativePrivateCiArgs(args));
});

test("snapshot verification defers only pending evidence and never retries", async () => {
  let calls = 0;
  assert.deepEqual(
    await verifyPrivateCiSnapshot(async () => {
      calls += 1;
      throw new PrivateCiPendingError();
    }),
    { pending: true }
  );
  assert.equal(calls, 1);

  const verified = { runId: 44, runAttempt: 1 };
  assert.deepEqual(await verifyPrivateCiSnapshot(async () => verified), { result: verified });

  const failure = new Error("Private CI evidence failed.");
  await assert.rejects(
    verifyPrivateCiSnapshot(async () => {
      throw failure;
    }),
    (caught: unknown) => caught === failure
  );
});

test("snapshot verification ignores a superseded completion event", async () => {
  assert.deepEqual(
    await verifyPrivateCiSnapshot(async () => {
      throw new CliError("Private CI verification snapshot is no longer current.", 75);
    }),
    { superseded: true },
  );
});
