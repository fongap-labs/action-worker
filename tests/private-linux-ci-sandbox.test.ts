import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { privateLinuxSandboxArguments } from "../scripts/run-private-linux-ci.ts";

test("private Linux CI gets isolated process namespaces and only scoped mounts", () => {
  const workspace = join(tmpdir(), "aw-private-ci-workspace");
  const runnerTemp = join(tmpdir(), "aw-private-ci-runner-temp");
  const home = join(tmpdir(), "aw-private-ci-home");
  const wrapper = join(runnerTemp, "central-ci-wrapper.sh");
  const args = privateLinuxSandboxArguments({
    workspace,
    runnerTemp,
    home,
    wrapper,
    command: join(workspace, "ci-control", ".github", "scripts", "central-ci.sh"),
    commandArgs: [join(workspace, "target"), "phase-one"],
    environment: {
      CENTRAL_CI_BASE_SHA: "a".repeat(40),
      CENTRAL_CI_HEAD_SHA: "b".repeat(40),
      GITHUB_OUTPUT: join(runnerTemp, "set_output_secret"),
      PATH: "/usr/bin:/bin",
      TARGET_PRIVATE: "true",
      AW_PRIVATE_CI_READ_TOKEN: `ghs_${"c".repeat(32)}`,
    },
  });
  assert.ok(args.includes("--unshare-user"));
  assert.ok(args.includes("--unshare-pid"));
  assert.ok(args.includes("--unshare-ipc"));
  assert.ok(args.includes("--unshare-uts"));
  assert.deepEqual(args.slice(args.indexOf("--bind") + 1, args.indexOf("--bind") + 3), [
    join(workspace, "target"),
    "/sandbox/target",
  ]);
  assert.ok(args.includes(join(workspace, "ci-control")));
  assert.ok(args.includes(join(workspace, "aw")));
  assert.ok(args.includes(home));
  assert.ok(args.includes(runnerTemp));
  assert.ok(args.includes(workspace));
  for (const hidden of ["/home", "/root", "/run", "/var/tmp", "/tmp"]) {
    assert.ok(args.includes(hidden), `runner-sensitive path ${hidden} is hidden`);
  }
  assert.ok(args.includes("/sandbox/ci-control/.github/scripts/central-ci.sh"));
  assert.ok(args.includes("/sandbox/target"));
  assert.ok(!args.join(" ").includes(`ghs_${"c".repeat(32)}`));
  assert.ok(!args.includes("--unshare-net"), "CI dependencies still require outbound network access");
});

test("private Linux sandbox rejects a non-private target and a wrapper inside the source mount", () => {
  const workspace = join(tmpdir(), "aw-private-ci-workspace");
  const options = {
    workspace,
    runnerTemp: join(tmpdir(), "aw-private-ci-runner-temp"),
    home: join(tmpdir(), "aw-private-ci-home"),
    wrapper: join(tmpdir(), "aw-private-ci-runner-temp", "central-ci-wrapper.sh"),
    command: join(workspace, "ci-control", "central-ci.sh"),
    commandArgs: [join(workspace, "target")],
    environment: { TARGET_PRIVATE: "false" },
  };
  assert.throws(
    () => privateLinuxSandboxArguments(options),
    /requires a verified private target/
  );
  assert.throws(
    () =>
      privateLinuxSandboxArguments({
        ...options,
        wrapper: join(workspace, "target", "wrapper.sh"),
        environment: { TARGET_PRIVATE: "true" },
      }),
    /paths are invalid/
  );
});
