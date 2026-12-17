import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { assertBridgeBootstrap } from "../scripts/verify-bridge-bootstrap.ts";

const bridge = ".github/workflows/notify-action-worker.yml";
const template = "approved trusted notification template\n";
const hash = createHash("sha256").update(template).digest("hex");
const policy = [{ path: bridge, sha256: hash }];

test("trusted first-time bridge onboarding does not require a changelog edit", () => {
  assert.doesNotThrow(() => assertBridgeBootstrap([bridge], [bridge], template, template, policy));
});

test("bootstrap rejects source files, build scripts and renamed changes", () => {
  for (const files of [
    [],
    [bridge, "src/index.ts"],
    [bridge, "README.md"],
    [bridge, ".github/scripts/central-ci.sh"],
    [bridge, "tests/foo.ts"],
  ]) {
    assert.throws(() =>
      assertBridgeBootstrap(files, [bridge], template, template, policy)
    );
  }
  assert.throws(() => assertBridgeBootstrap([bridge], [], template, template, policy));
});

test("historical approved hashes do not block bootstrap during bridge migration", () => {
  const historical = [{ path: bridge, sha256: "a".repeat(64) }, ...policy];
  assert.doesNotThrow(() =>
    assertBridgeBootstrap([bridge], [bridge], template, template, historical)
  );
});

test("bootstrap rejects changes to the approved template or approval policy", () => {
  assert.throws(() =>
    assertBridgeBootstrap([bridge], [bridge], template, `${template} `, policy)
  );
  assert.throws(() => assertBridgeBootstrap([bridge], [bridge], template, template, []));
  assert.throws(() =>
    assertBridgeBootstrap([bridge], [bridge], template, template, [
      { path: bridge, sha256: "0".repeat(64) },
    ])
  );
  assert.throws(() =>
    assertBridgeBootstrap([bridge], [bridge], template, template, [...policy, ...policy])
  );
});
