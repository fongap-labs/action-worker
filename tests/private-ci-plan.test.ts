import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inspectPrivateCiPlan, planFromTrustedControl } from "../scripts/private-ci-plan.ts";

const linux = {
  id: "linux",
  runner_profile: "linux-standard",
  command: ["bash", "{control_root}/.github/scripts/central-ci.sh", "{target_root}"],
  timeout_minutes: 180,
  capability_requests: ["source.read"],
};
const windows = {
  id: "windows",
  runner_profile: "windows-build",
  command: [
    "pwsh",
    "-File",
    "{control_root}/.github/scripts/central-ci.ps1",
    "-TargetRoot",
    "{target_root}",
  ],
  timeout_minutes: 90,
  capability_requests: ["source.read"],
};
const manifest = (jobs: unknown[]) => ({
  schema_version: "1",
  operations: { ci: { jobs } },
});

test("trusted source CI uses all approved Linux shards and the declared Windows script", () => {
  const plan = inspectPrivateCiPlan(
    manifest([{ ...linux, matrix: { shard: ["checks", "python", "rust-crates"] } }, windows]),
    true
  );
  assert.deepEqual(plan, {
    linux_shards: ["checks", "python", "rust-crates"],
    has_windows: true,
  });
});

test("a repository without a manifest retains its full Linux job", () => {
  assert.deepEqual(inspectPrivateCiPlan(undefined, false), {
    linux_shards: ["all"],
    has_windows: false,
  });
});

test("missing Windows runners or unsupported job ids fail closed", () => {
  assert.throws(() => inspectPrivateCiPlan(manifest([linux, windows]), false));
  assert.throws(() => inspectPrivateCiPlan(manifest([linux]), true));
  assert.throws(() =>
    inspectPrivateCiPlan(manifest([linux, { ...linux, id: "unmapped-test" }]), false)
  );
  assert.throws(() => inspectPrivateCiPlan(manifest([windows]), true));
});

test("only a control without a manifest or scripts enters the verified documentation route", async () => {
  const root = await mkdtemp(join(tmpdir(), "private-ci-plan-"));
  try {
    assert.deepEqual(await planFromTrustedControl(root), {
      linux_shards: ["all"],
      has_windows: false,
      is_docs_only: true,
    });
    await mkdir(join(root, ".github", "scripts"), { recursive: true });
    const manifestPath = join(root, ".github", "execution-manifest.json");
    await writeFile(manifestPath, JSON.stringify(manifest([linux])));
    await assert.rejects(planFromTrustedControl(root), /Trusted Linux CI entry point/);
    await rm(manifestPath);
    await writeFile(join(root, ".github", "scripts", "central-ci.sh"), "");
    assert.equal((await planFromTrustedControl(root)).is_docs_only, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
