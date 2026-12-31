import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  privateLinuxSandboxArguments,
  runPrivateLinuxCi,
} from "../scripts/run-private-linux-ci.ts";

test("private Linux CI gets isolated process namespaces and only scoped mounts", () => {
  const workspace = join(tmpdir(), "aw-private-ci-workspace");
  const runnerTemp = join(tmpdir(), "aw-private-ci-runner-temp");
  const home = join(tmpdir(), "aw-private-ci-home");
  const wrapper = join(runnerTemp, "central-ci-wrapper.sh");
  const options = {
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
  };
  const resolver = "/run/systemd/resolve/stub-resolv.conf";
  const args = privateLinuxSandboxArguments(options, resolver);
  assert.ok(args.includes("--unshare-user"));
  assert.ok(args.includes("--unshare-pid"));
  assert.ok(args.includes("--unshare-ipc"));
  assert.ok(args.includes("--unshare-uts"));
  assert.deepEqual(args.slice(args.indexOf("--bind") + 1, args.indexOf("--bind") + 3), [
    join(workspace, "target"),
    "/tmp/aw-private-ci/target",
  ]);
  assert.ok(args.includes(join(workspace, "ci-control")));
  assert.ok(args.includes(join(workspace, "aw")));
  assert.ok(args.includes(home));
  assert.ok(args.includes(runnerTemp));
  assert.ok(args.includes(workspace));
  for (const hidden of ["/home", "/root", "/run", "/var/tmp", "/tmp"]) {
    assert.ok(args.includes(hidden), `runner-sensitive path ${hidden} is hidden`);
  }
  assert.ok(args.includes("/tmp/aw-private-ci/ci-control/.github/scripts/central-ci.sh"));
  assert.ok(args.includes("/tmp/aw-private-ci/target"));
  assert.ok(!args.join(" ").includes(`ghs_${"c".repeat(32)}`));
  assert.ok(!args.includes("--unshare-net"), "CI dependencies still require outbound network access");
  const mask = args.indexOf("/run");
  assert.deepEqual(args.slice(mask - 1, mask + 4), [
    "--tmpfs", "/run", "--ro-bind", resolver, resolver,
  ]);
  const alternate = "/run/systemd/resolve/resolv.conf";
  const alternateArgs = privateLinuxSandboxArguments(options, alternate);
  assert.deepEqual(alternateArgs.slice(mask + 1, mask + 4), ["--ro-bind", alternate, alternate]);
  for (const unexpected of ["/etc/resolv.conf", "/run/secrets/token", "/run/systemd/private"]) {
    assert.ok(!privateLinuxSandboxArguments(options, unexpected).includes(unexpected));
  }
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

test(
  "private Linux CI executes under Bubblewrap with isolated runner files",
  { skip: process.platform !== "linux" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "aw-private-bwrap-integration-"));
    const workspace = join(root, "workspace");
    const runnerTemp = join(root, "runner-temp");
    const home = join(root, "home");
    const target = join(workspace, "target");
    const control = join(workspace, "ci-control");
    const worker = join(workspace, "aw");
    const wrapper = join(runnerTemp, "trusted-wrapper.sh");
    const command = join(control, "phase.sh");

    try {
      await Promise.all([
        mkdir(target, { recursive: true }),
        mkdir(control, { recursive: true }),
        mkdir(worker, { recursive: true }),
        mkdir(runnerTemp, { recursive: true }),
        mkdir(home, { recursive: true }),
      ]);
      await Promise.all(
        [
          join(workspace, "host-marker"),
          join(runnerTemp, "host-marker"),
          join(home, "host-marker"),
        ].map((path) => writeFile(path, "must stay hidden"))
      );
      await writeFile(
        wrapper,
        "#!/usr/bin/env bash\nset -Eeuo pipefail\nscript=\"$1\"\nshift\nsource \"$script\" \"$@\"\n",
        { mode: 0o700 }
      );
      const hostResolver = await realpath("/etc/resolv.conf");
      const hostLookup = spawnSync("getent", ["ahosts", "github.com"], {
        timeout: 10_000,
        stdio: "ignore",
      });
      assert.equal(hostLookup.status, 0, "Host DNS lookup must work before testing the sandbox");
      console.log(`Host resolver path: ${hostResolver}`);
      await writeFile(
        command,
        [
          "#!/usr/bin/env bash",
          "set -Eeuo pipefail",
          "trace=/tmp/aw-private-ci/target/integration-trace.txt",
          "printf 'entered\\n' > \"$trace\"",
          `if [[ -e ${JSON.stringify(join(workspace, "host-marker"))} || -e ${JSON.stringify(join(runnerTemp, "host-marker"))} || -e ${JSON.stringify(join(home, "host-marker"))} ]]; then printf 'runner-file-visible\\n' >> "$trace"; exit 91; fi`,
          'if [[ -n "${AW_PRIVATE_CI_READ_TOKEN:-}" ]]; then printf \'runner-token-visible\\n\' >> "$trace"; exit 92; fi',
          "if touch /tmp/aw-private-ci/ci-control/should-not-write 2>/dev/null; then printf 'control-mount-writable\\n' >> \"$trace\"; exit 93; fi",
          "printf 'runner-files-hidden-and-control-read-only\\n' >> \"$trace\"",
          "if [[ ! -r /etc/resolv.conf ]]; then printf 'resolver-unreadable\\n' >> \"$trace\"; exit 94; fi",
          "if [[ -e /run/systemd/private || -e /run/dbus/system_bus_socket ]]; then printf 'runner-socket-visible\\n' >> \"$trace\"; exit 95; fi",
          "if [[ -w /etc/resolv.conf ]]; then printf 'resolver-writable\\n' >> \"$trace\"; exit 96; fi",
          "if ! timeout 10 getent ahosts github.com >/dev/null; then printf 'sandbox-dns-failed\\n' >> \"$trace\"; exit 94; fi",
          "printf 'sandbox-dns-passed\\n' >> \"$trace\"",
          "curl --fail --silent --show-error --head --max-time 20 https://github.com/ >/dev/null",
          "printf 'bubblewrap-integration-passed' > /tmp/aw-private-ci/target/result.txt",
        ].join("\n"),
        { mode: 0o500 }
      );

      const exitCode = await runPrivateLinuxCi({
        workspace,
        runnerTemp,
        home,
        wrapper,
        command,
        commandArgs: [],
        environment: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          TARGET_PRIVATE: "true",
          AW_PRIVATE_CI_READ_TOKEN: "synthetic-token-must-not-enter-sandbox",
        },
      });

      const trace = await readFile(join(target, "integration-trace.txt"), "utf8").catch(
        () => "trace unavailable"
      );
      assert.equal(exitCode, 0, `Bubblewrap integration exit ${exitCode}; ${trace}`);
      assert.equal(
        await readFile(join(target, "result.txt"), "utf8"),
        "bubblewrap-integration-passed"
      );
      await assert.rejects(readFile(join(control, "should-not-write")), { code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);
