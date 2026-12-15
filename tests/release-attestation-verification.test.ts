import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";

test("trusted package job must verify provenance after build/attest but before upload", async () => {
  const workflow = parse(await readFile(".github/workflows/release-app.yml", "utf8")) as {
    jobs: Record<
      string,
      {
        needs?: string[];
        if?: string;
        permissions?: Record<string, string>;
        steps?: { name?: string; run?: string }[];
      }
    >;
  };
  const pkg = workflow.jobs.package;
  assert.ok(pkg);
  assert.deepEqual(pkg.needs, ["prepare", "build", "verify", "attest"]);
  assert.equal(pkg.permissions?.attestations, "read");
  assert.notEqual(pkg.permissions?.["id-token"], "write");
  const steps = pkg.steps ?? [];
  const verifyIndex = steps.findIndex(
    (x) => x.name === "Verify build provenance and signer before packaging"
  );
  const packageIndex = steps.findIndex((x) => x.name === "Build manifest and provenance");
  assert.ok(verifyIndex >= 0 && packageIndex > verifyIndex);
  assert.match(steps[verifyIndex]?.run ?? "", /aw-engine" verify-release-attestations/);
  assert.match(steps[verifyIndex]?.run ?? "", /release-verification/);
  const verify = workflow.jobs.verify;
  assert.ok(verify);
  assert.equal(verify.if, undefined);
  assert.ok(verify.steps?.some((step) => step.name === "Verify package digest"));
});
