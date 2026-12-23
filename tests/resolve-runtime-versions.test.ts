import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import {
  parseRuntimeCatalog,
  readRuntimePlan,
  resolveRuntimeVersions,
} from "../scripts/resolve-runtime-versions.mjs";

const policy = JSON.parse(readFileSync("policies/dependency-versions.json", "utf8"));

test("central runtime catalog supplies exact toolchain versions to every project", () => {
  const runtime = parseRuntimeCatalog(policy);
  assert.equal(runtime.node, "26.13.1");
  assert.equal(runtime.python, process.platform === "linux" ? "3.12.16" : "3.12.10");
  assert.equal(runtime.pnpm, "11.28.5");
  assert.equal(runtime.rust, "1.100.1");
  assert.equal(parseRuntimeCatalog(policy, "linux").python, "3.12.16");
  assert.equal(parseRuntimeCatalog(policy, "win32").python, "3.12.10");
  assert.equal(parseRuntimeCatalog(policy, "darwin").python, "3.12.10");
  assert.deepEqual(resolveRuntimeVersions(policy, undefined), {
    ...runtime,
    requires_pnpm: false,
  });
  assert.deepEqual(resolveRuntimeVersions(policy, "pnpm@9.0.0"), {
    ...runtime,
    requires_pnpm: true,
  });
  for (const version of ["", "latest", "26", "26.13.1\nnode=22"]) {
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
