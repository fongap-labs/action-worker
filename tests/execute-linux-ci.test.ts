import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  chooseLinuxManifestCommand,
  executeManifestLinuxCi,
  isBridgeBootstrapChange,
  needsDeltaDesignTokenContract,
} from "../scripts/execute-linux-ci.ts";

const bootstrap = ["bash", "{control_root}/.github/scripts/central-ci.sh", "{target_root}"];
function manifest(command: string[], matrix?: { shard: string[] }) {
  return {
    schema_version: "1",
    operations: {
      ci: {
        jobs: [
          {
            id: "linux",
            runner_profile: "linux-standard",
            command,
            timeout_minutes: 30,
            capability_requests: ["source.read"],
            ...(matrix ? { matrix } : {}),
          },
        ],
      },
    },
  };
}

test("missing legacy script permits only a bounded checked-out Node.js manifest command", () => {
  const root = mkdtempSync(join(tmpdir(), "manifest-linux-"));
  try {
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "scripts", "verify.mjs"), "console.log('ok')\n");
    assert.deepEqual(chooseLinuxManifestCommand(manifest(bootstrap), root), { kind: "bootstrap" });
    assert.deepEqual(
      chooseLinuxManifestCommand(
        manifest(["node", "{target_root}/scripts/verify.mjs", "--ci"]),
        root
      ),
      {
        kind: "node",
        script: join(root, "scripts", "verify.mjs"),
        args: ["--ci"],
        timeoutMs: 1_800_000,
      }
    );
    const choice = chooseLinuxManifestCommand(
      manifest(["node", "{target_root}/scripts/verify.mjs", "--ci"], {
        shard: ["unit", "build"],
      }),
      root,
      "unit"
    );
    assert.equal(choice.kind, "node");
    if (choice.kind === "node") {
      assert.deepEqual(choice.args, ["--ci", "unit"]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("manifest CI refuses unsafe executables, scripts and undeclared privileges", () => {
  const root = mkdtempSync(join(tmpdir(), "manifest-deny-"));
  try {
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "scripts", "verify.mjs"), "");
    for (const command of [
      ["bash", "-lc", "echo unsafe"],
      ["node", "-e", "console.log(1)"],
      ["node", "{target_root}/../secret.mjs"],
      ["node", "{target_root}/scripts/missing.mjs"],
      ["node", "{control_root}/scripts/verify.mjs"],
    ]) {
      assert.throws(() => chooseLinuxManifestCommand(manifest(command), root));
    }
    assert.throws(
      () => chooseLinuxManifestCommand(manifest(bootstrap), root, "unknown"),
      /bridge bootstrap cannot declare Linux shards/
    );
    assert.throws(
      () =>
        chooseLinuxManifestCommand(
          manifest(["node", "{target_root}/scripts/verify.mjs", "--ci"]),
          root,
          "unknown"
        ),
      /shard was not declared/
    );
    const privileged = manifest(["node", "{target_root}/scripts/verify.mjs"]);
    privileged.operations.ci.jobs[0]?.capability_requests.push("deployment.production");
    assert.throws(
      () => chooseLinuxManifestCommand(privileged, root),
      /additional runner capabilities/
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Linux fallback accepts only a safe Windows job from the trusted manifest", () => {
  const root = mkdtempSync(join(tmpdir(), "manifest-dual-platform-"));
  try {
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "scripts", "verify.mjs"), "console.log('ok')\\n");
    const linux = manifest(["node", "{target_root}/scripts/verify.mjs", "--ci"]);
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
    const jobs = linux.operations.ci.jobs as Array<Record<string, unknown>>;
    jobs.push(windows);
    assert.equal(chooseLinuxManifestCommand(linux, root).kind, "node");

    const altered = { ...windows, capability_requests: ["source.read", "deployment.production"] };
    jobs[1] = altered;
    assert.throws(() => chooseLinuxManifestCommand(linux, root), /at most one safe Windows job/);
    jobs[1] = {
      ...windows,
      command: ["pwsh", "-File", "{target_root}/../outside.ps1", "-TargetRoot", "{target_root}"],
    };
    assert.throws(() => chooseLinuxManifestCommand(linux, root));
    jobs[1] = { ...windows, runner_profile: "linux-standard" };
    assert.throws(() => chooseLinuxManifestCommand(linux, root));
    jobs[1] = { ...windows, artifacts: [{ name: "private", path: "home" }] };
    assert.throws(() => chooseLinuxManifestCommand(linux, root), /at most one safe Windows job/);
    jobs[1] = windows;
    jobs.push({ ...windows, id: "other-platform" });
    assert.throws(() => chooseLinuxManifestCommand(linux, root), /at most one safe Windows job/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Windows-only manifests cannot execute an unverified Linux product command", () => {
  const windowsOnly = {
    schema_version: "1",
    operations: {
      ci: {
        jobs: [
          {
            id: "windows",
            runner_profile: "windows-build",
            command: [
              "pwsh",
              "-File",
              "{control_root}/.github/scripts/central-ci.ps1",
              "-TargetRoot",
              "{target_root}",
            ],
            timeout_minutes: 60,
            capability_requests: ["source.read"],
          },
        ],
      },
    },
  };
  assert.throws(
    () => chooseLinuxManifestCommand(windowsOnly, process.cwd()),
    /requires one Linux job and at most one safe Windows job/
  );
});

test("bridge bootstrap detection does not require a changelog update", () => {
  assert.equal(isBridgeBootstrapChange([".github/workflows/notify-action-worker.yml"]), true);
  assert.equal(
    isBridgeBootstrapChange([".github/workflows/notify-action-worker.yml", "README.md"]),
    false
  );
  for (const paths of [
    [],
    ["CHANGELOG.md"],
    ["src/index.ts", "CHANGELOG.md"],
    ["CHANGELOG.md", "CHANGELOG.md"],
  ]) {
    assert.equal(isBridgeBootstrapChange(paths), false);
  }
});

test("public repositories without a manifest verify only the approved bridge and documentation bootstraps", async () => {
  const root = mkdtempSync(join(tmpdir(), "manifest-bridge-"));
  const target = join(root, "target");
  const control = join(root, "control");
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: target, encoding: "utf8" }).trim();
  const savedRepository = process.env.TARGET_REPOSITORY;
  const savedPrivate = process.env.TARGET_PRIVATE;
  try {
    mkdirSync(target);
    mkdirSync(control);
    git("init", "-q");
    git("config", "user.email", "bridge-test");
    git("config", "user.name", "Bridge Test");
    writeFileSync(join(target, "README.md"), "base\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD");
    mkdirSync(join(target, ".github", "workflows"), { recursive: true });
    copyFileSync(
      resolve(
        dirname(fileURLToPath(import.meta.url)),
        "..",
        "templates",
        "bridge",
        "notify-action-worker.yml"
      ),
      join(target, ".github", "workflows", "notify-action-worker.yml")
    );
    git("add", ".");
    git("commit", "-q", "-m", "bridge");
    const head = git("rev-parse", "HEAD");

    process.env.TARGET_REPOSITORY = "fongap-labs/app-source";
    process.env.TARGET_PRIVATE = "false";
    await assert.doesNotReject(() => executeManifestLinuxCi(target, control, base, head));
    await assert.rejects(
      () => executeManifestLinuxCi(target, control, base, head, "unit"),
      /cannot declare Linux shards/
    );

    writeFileSync(join(target, "README.md"), "changed\n");
    git("add", ".");
    git("commit", "-q", "-m", "ordinary change");
    await assert.doesNotReject(() => executeManifestLinuxCi(target, control, head, git("rev-parse", "HEAD")));

    mkdirSync(join(target, ".github"), { recursive: true });
    writeFileSync(
      join(target, ".github", "execution-manifest.json"),
      JSON.stringify(
        manifest(["node", "{target_root}/projects/baton/scripts/ci.mjs"]),
        null,
        2
      )
    );
    git("add", ".");
    git("commit", "-q", "-m", "execution manifest bootstrap");
    await assert.doesNotReject(
      () => executeManifestLinuxCi(target, control, git("rev-parse", "HEAD~1"), git("rev-parse", "HEAD"))
    );

    writeFileSync(join(target, "src.js"), "process.exit(1);\n");
    git("add", ".");
    git("commit", "-q", "-m", "source change");
    await assert.rejects(
      () => executeManifestLinuxCi(target, control, git("rev-parse", "HEAD~1"), git("rev-parse", "HEAD")),
      /documentation in an empty repository/
    );
  } finally {
    if (savedRepository === undefined) delete process.env.TARGET_REPOSITORY;
    else process.env.TARGET_REPOSITORY = savedRepository;
    if (savedPrivate === undefined) delete process.env.TARGET_PRIVATE;
    else process.env.TARGET_PRIVATE = savedPrivate;
    rmSync(root, { recursive: true, force: true });
  }
});

test("candidate-control manifest-only bootstrap verifies an empty public repository", async () => {
  const root = mkdtempSync(join(tmpdir(), "manifest-candidate-"));
  const target = join(root, "target");
  const control = join(root, "control");
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: target, encoding: "utf8" }).trim();
  const savedRepository = process.env.TARGET_REPOSITORY;
  const savedPrivate = process.env.TARGET_PRIVATE;
  try {
    mkdirSync(join(target, ".github", "workflows"), { recursive: true });
    mkdirSync(join(control, ".github"), { recursive: true });
    git("init", "-q");
    git("config", "user.email", "bridge-test");
    git("config", "user.name", "Bridge Test");
    writeFileSync(join(target, "README.md"), "base\n");
    copyFileSync(
      resolve(
        dirname(fileURLToPath(import.meta.url)),
        "..",
        "templates",
        "bridge",
        "notify-action-worker.yml"
      ),
      join(target, ".github", "workflows", "notify-action-worker.yml")
    );
    git("add", ".");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD");
    const manifestText = JSON.stringify(
      manifest(["node", "{target_root}/projects/baton/scripts/ci.mjs"]),
      null,
      2
    );
    writeFileSync(join(control, ".github", "execution-manifest.json"), manifestText);
    writeFileSync(join(target, ".github", "execution-manifest.json"), manifestText);
    git("add", ".");
    git("commit", "-q", "-m", "execution manifest bootstrap");
    const head = git("rev-parse", "HEAD");

    process.env.TARGET_REPOSITORY = "fongap-labs/app-source";
    process.env.TARGET_PRIVATE = "false";
    await assert.doesNotReject(() => executeManifestLinuxCi(target, control, base, head));

    writeFileSync(join(target, "src.js"), "export {};\n");
    git("add", ".");
    git("commit", "-q", "-m", "product foundation");
    const productBase = git("rev-parse", "HEAD");
    const editedManifest = JSON.stringify(
      manifest(["node", "{target_root}/projects/baton/scripts/ci.mjs"]),
      null,
      4
    );
    writeFileSync(join(control, ".github", "execution-manifest.json"), editedManifest);
    writeFileSync(join(target, ".github", "execution-manifest.json"), editedManifest);
    git("add", ".");
    git("commit", "-q", "-m", "manifest-only edit");
    const productHead = git("rev-parse", "HEAD");
    await assert.rejects(
      () => executeManifestLinuxCi(target, control, productBase, productHead),
      /manifest CI script is unavailable/
    );
  } finally {
    if (savedRepository === undefined) delete process.env.TARGET_REPOSITORY;
    else process.env.TARGET_REPOSITORY = savedRepository;
    if (savedPrivate === undefined) delete process.env.TARGET_PRIVATE;
    else process.env.TARGET_PRIVATE = savedPrivate;
    rmSync(root, { recursive: true, force: true });
  }
});

test("large unrelated public change executes the unchanged trusted manifest without collecting all paths", async () => {
  const root = mkdtempSync(join(tmpdir(), "manifest-large-diff-"));
  const target = join(root, "target");
  const control = join(root, "control");
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: target, encoding: "utf8" }).trim();
  const savedRepository = process.env.TARGET_REPOSITORY;
  const savedPrivate = process.env.TARGET_PRIVATE;
  const marker = join(target, "trusted-marker.txt");
  try {
    mkdirSync(join(target, ".github"), { recursive: true });
    mkdirSync(join(target, "scripts"));
    mkdirSync(join(target, "src"));
    mkdirSync(join(control, ".github"), { recursive: true });
    git("init", "-q");
    git("config", "user.email", "manifest-test");
    git("config", "user.name", "Manifest Test");
    const trusted = JSON.stringify(manifest(["node", "{target_root}/scripts/verify.mjs", "--ci"]));
    const targetManifest = join(target, ".github", "execution-manifest.json");
    writeFileSync(targetManifest, trusted);
    writeFileSync(join(control, ".github", "execution-manifest.json"), trusted);
    writeFileSync(
      join(target, "scripts", "verify.mjs"),
      'import { writeFileSync } from "node:fs"; writeFileSync("trusted-marker.txt", "ran");\n'
    );
    git("add", ".");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD");

    for (let index = 0; index < 1024; index += 1) {
      writeFileSync(join(target, "src", `long-candidate-path-${"x".repeat(80)}-${index}.ts`), "export {};\n");
    }
    git("add", ".");
    git("commit", "-q", "-m", "large unrelated source change");
    const head = git("rev-parse", "HEAD");
    assert.ok(Buffer.byteLength(git("diff", "--no-renames", "--name-only", base, head)) > 64 * 1024);
    process.env.TARGET_REPOSITORY = "fongap-labs/app-source";
    process.env.TARGET_PRIVATE = "false";

    await assert.doesNotReject(() => executeManifestLinuxCi(target, control, base, head));
    assert.ok(existsSync(marker), "the actual trusted command must execute");
    rmSync(marker);

    // A changed manifest still uses the original bounded bootstrap-path check.
    writeFileSync(targetManifest, trusted + "\n");
    git("add", ".github/execution-manifest.json");
    git("commit", "-q", "-m", "alter manifest");
    const changedHead = git("rev-parse", "HEAD");
    await assert.rejects(
      () => executeManifestLinuxCi(target, control, base, changedHead),
      /Trusted Linux CI manifest changed paths are unavailable/
    );
    assert.equal(existsSync(marker), false);

    for (const bad of ["not-a-sha", "0".repeat(40)]) {
      await assert.rejects(
        () => executeManifestLinuxCi(target, control, bad, head),
        /Trusted Linux CI manifest changed paths are unavailable/
      );
      assert.equal(existsSync(marker), false);
    }
  } finally {
    if (savedRepository === undefined) delete process.env.TARGET_REPOSITORY;
    else process.env.TARGET_REPOSITORY = savedRepository;
    if (savedPrivate === undefined) delete process.env.TARGET_PRIVATE;
    else process.env.TARGET_PRIVATE = savedPrivate;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Delta design token suite activates on introduction and refuses silent removal", () => {
  const root = mkdtempSync(join(tmpdir(), "delta-design-token-"));
  const target = join(root, "target");
  const control = join(root, "control");
  try {
    mkdirSync(join(target, "scripts"), { recursive: true });
    mkdirSync(join(control, "scripts"), { recursive: true });
    assert.equal(needsDeltaDesignTokenContract(target, control), false);
    writeFileSync(join(target, "scripts/design-token-contract.ts"), "");
    assert.equal(needsDeltaDesignTokenContract(target, control), true);
    rmSync(join(target, "scripts/design-token-contract.ts"));
    writeFileSync(join(control, "scripts/design-token-contract.ts"), "");
    assert.equal(needsDeltaDesignTokenContract(target, control), true);
    rmSync(join(control, "scripts/design-token-contract.ts"));
    writeFileSync(
      join(target, "package.json"),
      JSON.stringify({
        scripts: { "verify-design-token-contract": "tsx scripts/design-token-contract.ts" },
      })
    );
    assert.equal(needsDeltaDesignTokenContract(target, control), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("current executor runs the explicitly pinned historical project suite", async () => {
  const root = mkdtempSync(join(tmpdir(), "manifest-pinned-pack-"));
  const target = join(root, "target");
  const control = join(root, "control");
  const pack = join(root, "aw");
  const runtime = join(root, "aw-runtime");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const savedRepository = process.env.TARGET_REPOSITORY;
  const savedPrivate = process.env.TARGET_PRIVATE;
  try {
    for (const folder of [target, control]) mkdirSync(join(folder, ".github"), { recursive: true });
    mkdirSync(join(target, "scripts"));
    mkdirSync(join(pack, "tests/packs/delta"), { recursive: true });
    git(pack, "init", "-q");
    git(pack, "config", "user.email", "pack-fixture");
    git(pack, "config", "user.name", "Pack Fixture");
    const suitePath = "tests/packs/delta/design-token-contract-test.mjs";
    writeFileSync(join(pack, suitePath), 'import { writeFileSync } from "node:fs"; writeFileSync("pack-marker.txt", "pinned");\n');
    git(pack, "add", ".");
    git(pack, "commit", "-qm", "historical pack");
    const pinned = git(pack, "rev-parse", "HEAD");
    writeFileSync(join(pack, suitePath), 'throw new Error("current suite is not the pinned pack");\n');
    git(pack, "commit", "-qam", "current governance");
    const current = git(pack, "rev-parse", "HEAD");
    git(pack, "worktree", "add", "--detach", "--quiet", runtime, current);
    git(pack, "checkout", "--detach", "--quiet", pinned);
    assert.notEqual(pinned, current);
    assert.equal(git(runtime, "rev-parse", "HEAD"), current);
    const trusted = JSON.stringify(manifest(["node", "{target_root}/scripts/verify.mjs", "--ci"]));
    for (const folder of [target, control]) writeFileSync(join(folder, ".github/execution-manifest.json"), trusted);
    writeFileSync(join(target, "scripts/verify.mjs"), "console.log('current executor command')\n");
    writeFileSync(join(target, "scripts/design-token-contract.ts"), "");
    git(target, "init", "-q");
    git(target, "config", "user.email", "target-fixture");
    git(target, "config", "user.name", "Target Fixture");
    git(target, "add", ".");
    git(target, "commit", "-qm", "base");
    const base = git(target, "rev-parse", "HEAD");
    writeFileSync(join(target, "changed.txt"), "candidate");
    git(target, "add", ".");
    git(target, "commit", "-qm", "head");
    const head = git(target, "rev-parse", "HEAD");
    process.env.TARGET_REPOSITORY = "fongap-labs/delta";
    process.env.TARGET_PRIVATE = "false";
    await assert.doesNotReject(() => executeManifestLinuxCi(target, control, base, head, "all", pack));
    assert.equal(readFileSync(join(target, "pack-marker.txt"), "utf8"), "pinned");
    assert.equal(git(runtime, "rev-parse", "HEAD"), current);
    assert.equal(git(pack, "rev-parse", "HEAD"), pinned);
    await assert.rejects(() => executeManifestLinuxCi(target, control, base, head, "all", runtime), /Central Delta design token contract failed/);
  } finally {
    if (savedRepository === undefined) delete process.env.TARGET_REPOSITORY;
    else process.env.TARGET_REPOSITORY = savedRepository;
    if (savedPrivate === undefined) delete process.env.TARGET_PRIVATE;
    else process.env.TARGET_PRIVATE = savedPrivate;
    rmSync(root, { recursive: true, force: true });
  }
});
