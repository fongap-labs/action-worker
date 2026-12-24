import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import {
  parseRuntimeCatalog,
  readRuntimePlan,
  resolveRuntimeVersions,
  syncDerivedRuntimeFiles,
  verifyRuntimeVersions,
} from "../scripts/resolve-runtime-versions.mjs";

const policy = JSON.parse(readFileSync("policies/dependency-versions.json", "utf8"));

test("central runtime catalog supplies exact toolchain versions to every project", () => {
  const runtime = parseRuntimeCatalog(policy);
  assert.equal(runtime.node, "24.24.0");
  assert.equal(runtime.python, "3.14.11");
  assert.equal(runtime.pnpm, "11.29.1");
  assert.equal(runtime.rust, "1.100.1");
  assert.equal(runtime.actionlint, "1.17.1");
  assert.equal(runtime.wrangler, "4.158.0");
  assert.equal(parseRuntimeCatalog(policy, "linux").python, "3.14.11");
  assert.equal(parseRuntimeCatalog(policy, "win32").python, "3.14.11");
  assert.equal(parseRuntimeCatalog(policy, "darwin").python, "3.14.11");
  assert.deepEqual(resolveRuntimeVersions(policy, undefined), {
    ...runtime,
    requires_pnpm: false,
  });
  assert.deepEqual(resolveRuntimeVersions(policy, "pnpm@9.0.0"), {
    ...runtime,
    requires_pnpm: true,
  });
  for (const version of ["", "latest", "24", "24.24.0\nnode=22"]) {
    const invalid = {
      ...policy,
      catalog: {
        ...policy.catalog,
        "tool:node": { class: "toolchain", version },
      },
    };
    assert.throws(() => parseRuntimeCatalog(invalid));
  }
  const invalidVersions: Array<[string, string]> = [
    ["tool:python", "3.12"],
    ["tool:python", "3.14.x"],
    ["tool:rust", "latest"],
    ["tool:actionlint", "stable"],
    ["tool:wrangler", "4.158"],
  ];
  for (const [key, version] of invalidVersions) {
    const invalid = {
      ...policy,
      catalog: {
        ...policy.catalog,
        [key]: { class: "toolchain", version },
      },
    };
    assert.throws(() => parseRuntimeCatalog(invalid));
  }
  const invalidLinuxPython = {
    ...policy,
    catalog: {
      ...policy.catalog,
      "tool:python-linux": { class: "toolchain", version: "3.12" },
    },
  };
  assert.throws(() => parseRuntimeCatalog(invalidLinuxPython));
  assert.throws(() => parseRuntimeCatalog(policy, "freebsd"));
});

test("pnpm verification resolves platform launchers", () => {
  const bin = mkdtempSync(join(tmpdir(), "runtime-pnpm-"));
  const originalPath = process.env.PATH;
  const runtime = parseRuntimeCatalog(policy);
  const writeShim = (version: string) => {
    if (process.platform === "win32") {
      writeFileSync(join(bin, "pnpm.cmd"), `@echo off\r\necho ${version}\r\n`);
    } else {
      const shim = join(bin, "pnpm");
      writeFileSync(shim, `#!/bin/sh\necho ${version}\n`);
      chmodSync(shim, 0o755);
    }
  };
  try {
    process.env.PATH = `${bin}${delimiter}${originalPath ?? ""}`;
    writeShim(runtime.pnpm);
    assert.deepEqual(verifyRuntimeVersions("pnpm", runtime), { pnpm: runtime.pnpm });
    writeShim("0.0.1");
    assert.throws(() => verifyRuntimeVersions("pnpm", runtime), /does not match the central toolchain/);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    rmSync(bin, { recursive: true, force: true });
  }
});

test("derived central toolchain files synchronize idempotently", () => {
  const root = mkdtempSync(join(tmpdir(), "runtime-derived-"));
  try {
    mkdirSync(join(root, "rust-engine"));
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ engines: { node: "22.0.0" }, name: "fixture" }, null, 2) + "\n"
    );
    writeFileSync(
      join(root, "package-lock.json"),
      JSON.stringify(
        { lockfileVersion: 3, packages: { "": { engines: { node: "22.0.0" } } } },
        null,
        2
      ) + "\n"
    );
    writeFileSync(
      join(root, "rust-engine/rust-toolchain.toml"),
      '[toolchain]\nchannel = "1.99.0"\ncomponents = ["rustfmt", "clippy"]\nprofile = "minimal"\n'
    );

    const runtime = parseRuntimeCatalog(policy);
    assert.deepEqual(syncDerivedRuntimeFiles(root, runtime), [
      "package-lock.json",
      "package.json",
      "rust-engine/rust-toolchain.toml",
    ]);
    assert.deepEqual(syncDerivedRuntimeFiles(root, runtime), []);
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ engines: { node: "22.0.0" }, name: "fixture" }, null, 2) + "\n"
    );
    assert.deepEqual(syncDerivedRuntimeFiles(root, runtime, { write: false }), ["package.json"]);
    assert.equal(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).engines.node, "22.0.0");
    assert.deepEqual(syncDerivedRuntimeFiles(root, runtime), ["package.json"]);
    assert.equal(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).engines.node, runtime.node);
    assert.equal(
      JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")).packages[""].engines.node,
      runtime.node
    );
    assert.match(
      readFileSync(join(root, "rust-engine/rust-toolchain.toml"), "utf8"),
      new RegExp(`channel = "${runtime.rust}"`)
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("derived central Node files synchronize without a Rust project", () => {
  const root = mkdtempSync(join(tmpdir(), "runtime-derived-node-only-"));
  try {
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ engines: { node: "26.13.1" }, name: "fixture" }, null, 2) + "\n"
    );
    writeFileSync(
      join(root, "package-lock.json"),
      JSON.stringify(
        { lockfileVersion: 3, packages: { "": { engines: { node: "26.13.1" } } } },
        null,
        2
      ) + "\n"
    );

    const runtime = parseRuntimeCatalog(policy);
    assert.deepEqual(syncDerivedRuntimeFiles(root, runtime), ["package-lock.json", "package.json"]);
    assert.deepEqual(syncDerivedRuntimeFiles(root, runtime), []);
    assert.equal(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).engines.node, runtime.node);
    assert.equal(
      JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")).packages[""].engines.node,
      runtime.node
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("GitHub runtime output binds installed versions to a central policy snapshot", () => {
  const root = mkdtempSync(join(tmpdir(), "runtime-output-"));
  try {
    const output = join(root, "output.txt");
    const environment = join(root, "environment.txt");
    const summary = join(root, "summary.md");
    writeFileSync(output, "");
    writeFileSync(environment, "");
    writeFileSync(summary, "");
    execFileSync(
      process.execPath,
      ["scripts/resolve-runtime-versions.mjs", "--github-output", "."],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_ACTIONS: "true",
          GITHUB_REPOSITORY: "fongap-labs/action-worker",
          GITHUB_SHA: "a".repeat(40),
          GITHUB_OUTPUT: output,
          GITHUB_ENV: environment,
          GITHUB_STEP_SUMMARY: summary,
        },
      }
    );
    const lines = readFileSync(output, "utf8").trim().split("\n");
    const values = Object.fromEntries(lines.map((line) => {
      const separator = line.indexOf("=");
      return [line.slice(0, separator), line.slice(separator + 1)];
    }));
    const policyBytes = readFileSync("policies/dependency-versions.json", "utf8");
    const expectedPolicyHash = createHash("sha256").update(policyBytes, "utf8").digest("hex");
    const snapshot = JSON.parse(values.snapshot_json!);
    assert.equal(values.central_sha, "a".repeat(40));
    assert.equal(values.repository, "fongap-labs/action-worker");
    assert.equal(values.policy_sha256, expectedPolicyHash);
    assert.equal(snapshot.central_sha, values.central_sha);
    assert.equal(snapshot.repository, values.repository);
    assert.equal(snapshot.policy_sha256, expectedPolicyHash);
    assert.equal(snapshot.toolchain.node, "24.24.0");
    assert.equal(snapshot.toolchain.rust, "1.100.1");
    assert.equal(values.snapshot_sha256, createHash("sha256").update(values.snapshot_json!, "utf8").digest("hex"));
    const envText = readFileSync(environment, "utf8");
    for (const expected of [
      "AW_NODE_VERSION=24.24.0",
      "AW_PNPM_VERSION=11.29.1",
      "AW_PYTHON_VERSION=3.14.11",
      "AW_RUST_VERSION=1.100.1",
      "AW_ACTIONLINT_VERSION=1.17.1",
      "AW_WRANGLER_VERSION=4.158.0",
      `AW_TOOLCHAIN_POLICY_SHA256=${expectedPolicyHash}`,
      `AW_TOOLCHAIN_CENTRAL_SHA=${"a".repeat(40)}`,
    ]) {
      assert.ok(envText.includes(expected), `missing ${expected}`);
    }
    assert.match(readFileSync(summary, "utf8"), /Central toolchain snapshot/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("local runtime plan ignores project version overrides and never executes commands", () => {
  const root = mkdtempSync(join(tmpdir(), "runtime-plan-"));
  try {
    writeFileSync(join(root, ".node-version"), "22.0.0\n");
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ packageManager: "pnpm@9.0.0", scripts: { install: "exit 1" } })
    );
    assert.deepEqual(readRuntimePlan(root), resolveRuntimeVersions(policy, "pnpm@9.0.0"));
    assert.equal(readRuntimePlan(undefined).node, parseRuntimeCatalog(policy).node);
    assert.equal(readRuntimePlan(root).node, readRuntimePlan(undefined).node);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("both sandbox jobs resolve versions after the trusted checkout and before setup", () => {
  const workflow = parse(readFileSync(".github/workflows/central-ci-sandbox.yml", "utf8")) as {
    jobs: Record<
      string,
      {
        steps: Array<{
          id?: string;
          name?: string;
          run?: string;
          "working-directory"?: string;
          with?: Record<string, string | number | boolean>;
        }>;
      }
    >;
  };
  for (const job of ["linux", "windows"]) {
    const steps = workflow.jobs[job]!.steps;
    const pack = steps.findIndex((step) => step.with?.path === "aw");
    const runtimeDirectory = job === "linux" ? "aw-runtime" : "aw-security";
    const checkoutName =
      job === "linux"
        ? "Materialize current central runtime worktree"
        : "Materialize current central security worktree";
    const checkout = steps.findIndex((step) => step.name === checkoutName);
    const pin = steps.findIndex((step) => step.name === "Pin central test pack");
    const control = steps.findIndex((step) => step.name === "Materialize pinned target CI control");
    const runtime = steps.findIndex((step) => step.id === "runtime");
    const node = steps.findIndex((step) => step.name === "Setup Node");
    assert.ok(control >= 0 && pack > control && checkout > pack && runtime > checkout);
    assert.equal(steps[control]?.["working-directory"], "target");
    assert.ok(
      steps[control]?.run?.includes(
        '[[ "$CONTROL_SHA" == "$BASE_SHA" || "$CONTROL_SHA" == "$HEAD_SHA" ]]'
      )
    );
    assert.ok(
      steps[control]?.run?.includes(
        'git worktree add --detach --quiet ../ci-control "$CONTROL_SHA"'
      )
    );
    assert.ok(
      steps[control]?.run?.includes(
        '[[ "$(git -C ../ci-control rev-parse HEAD)" == "$CONTROL_SHA" ]]'
      )
    );
    assert.equal(
      steps.some((step) => step.with?.path === "ci-control"),
      false
    );
    assert.ok(node > runtime && pin > node);
    assert.equal(steps[pack]?.with?.ref, "${{ github.sha }}");
    assert.equal(steps[pack]?.with?.["fetch-depth"], 0);
    assert.equal(steps[pack]?.with?.["persist-credentials"], false);
    assert.equal(steps.filter((step) => step.with?.path === "aw").length, 1);
    assert.equal(
      steps.some((step) => step.with?.path === "aw-security"),
      false
    );
    assert.equal(steps[checkout]?.["working-directory"], "aw");
    assert.ok(
      steps[checkout]?.run?.includes(
        `git worktree add --detach --quiet ../${runtimeDirectory} "$GITHUB_SHA"`
      )
    );
    assert.ok(
      steps[checkout]?.run?.includes(
        `[[ "$(git -C ../${runtimeDirectory} rev-parse HEAD)" == "$GITHUB_SHA" ]]`
      )
    );
    assert.equal(
      steps[runtime]?.run,
      `node ${runtimeDirectory}/scripts/resolve-runtime-versions.mjs --github-output ci-control`
    );
    assert.equal(steps[node]?.with?.["node-version"], "${{ steps.runtime.outputs.node }}");
  }
});

test("all central setup-node steps consume the central version and never source version files", () => {
  let setupCount = 0;
  for (const file of readdirSync(".github/workflows").filter((name) => name.endsWith(".yml"))) {
    const workflow = parse(readFileSync(join(".github/workflows", file), "utf8")) as {
      jobs: Record<
        string,
        {
          steps?: Array<{
            id?: string;
            uses?: string;
            run?: string;
            with?: Record<string, string>;
          }>;
        }
      >;
    };
    for (const [job, value] of Object.entries(workflow.jobs)) {
      const steps = value.steps ?? [];
      for (const [index, step] of steps.entries()) {
        if (!step.uses?.startsWith("actions/setup-node@")) continue;
        setupCount++;
        assert.equal(step.with?.["node-version-file"], undefined, file + ":" + job);
        if (file === "release-app.yml" && (job === "build" || job === "verify")) {
          assert.equal(step.with?.["node-version"], "${{ needs.prepare.outputs.node_version }}");
        } else {
          assert.equal(step.with?.["node-version"], "${{ steps.runtime.outputs.node }}");
          const resolver = steps.slice(0, index).find((item) => item.id === "runtime");
          assert.match(resolver?.run ?? "", /resolve-runtime-versions[^\n]*--github-output/);
        }
      }
    }
  }
  assert.ok(setupCount > 50);
});

test("control package and lock metadata match the sole central Node version", () => {
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  const runtime = parseRuntimeCatalog(policy);
  assert.equal(manifest.engines.node, runtime.node);
  assert.equal(lock.packages[""].engines.node, runtime.node);
});
