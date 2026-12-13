import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { detectContext, listChangeSet } from "../scripts/detect-pr-context.ts";
import { readSharedChangeSet, sharedChangeSetFromEntries } from "../scripts/shared-change-set.ts";
import { validateEngineeringDiff } from "../scripts/validate-engineering-language.ts";

const centralPlan = resolve("scripts/central-ci-plan.ts");

async function fixture(): Promise<{ root: string; base: string; head: string }> {
  const root = await mkdtemp(join(tmpdir(), "aw-shared-consumer-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "CI Test");
  git("config", "user.email", "ci-test");
  await writeFile(join(root, "README.md"), "# Fixture\n", "utf8");
  await writeFile(join(root, "obsolete.json"), "{}\n", "utf8");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  await writeFile(join(root, "README.md"), "# Fixture\n\nMore text.\n", "utf8");
  await writeFile(join(root, "notes.txt"), "value\n", "utf8");
  await rm(join(root, "obsolete.json"));
  git("add", ".");
  git("commit", "-qm", "change");
  return { root, base, head: git("rev-parse", "HEAD") };
}

test("prepared change set is valid and reuses the authority result", async () => {
  const { root, base, head } = await fixture();
  try {
    const outputPath = join(root, "shared.json");
    const changeSet = sharedChangeSetFromEntries(await listChangeSet(base, head, root));
    const inline = (paths: readonly string[]) =>
      `[${paths.map((path) => JSON.stringify(path)).join(", ")}]`;
    writeFileSync(
      outputPath,
      [
        "{",
        `  "changed_files": ${inline(changeSet.changed_files)},`,
        `  "acmr_paths": ${inline(changeSet.acmr_paths)},`,
        `  "acmrt_paths": ${inline(changeSet.acmrt_paths)},`,
        `  "acr_paths": ${inline(changeSet.acr_paths)},`,
        `  "acmrd_paths": ${inline(changeSet.acmrd_paths)}`,
        "}",
        "",
      ].join("\n")
    );
    const shared = await readSharedChangeSet(outputPath);
    const expected = changeSet.changed_files;
    assert.deepEqual(shared.changed_files, expected);
    assert.deepEqual(shared.acmrd_paths, expected);
    assert.deepEqual(shared.acmrt_paths, ["README.md", "notes.txt"]);
    assert.deepEqual(shared.acmr_paths, ["README.md", "notes.txt"]);
    const policyDir = resolve("policies");
    const planOutputPath = join(root, "plan-change-set.json");
    const planRun = spawnSync(
      process.execPath,
      [centralPlan, base, head, root, policyDir, "true", "false"],
      {
        cwd: resolve("."),
        encoding: "utf8",
        env: { ...process.env, AW_SHARED_CHANGE_SET_OUTPUT: planOutputPath },
      }
    );
    assert.equal(planRun.status, 0, planRun.stderr);
    assert.deepEqual(await readSharedChangeSet(planOutputPath), shared);
    const directContext = await detectContext(base, head, root, policyDir);
    const reusedContext = await detectContext(base, head, root, policyDir, shared);
    assert.deepEqual(reusedContext, directContext);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("engineering diff result is identical with and without the shared change set", async () => {
  const { root, base, head } = await fixture();
  try {
    const shared = {
      changed_files: (await listChangeSet(base, head, root)).map((entry) => entry.path),
      acmr_paths: ["README.md", "notes.txt"],
      acmrt_paths: ["README.md", "notes.txt"],
      acr_paths: ["notes.txt"],
      acmrd_paths: ["README.md", "notes.txt"],
    };
    const direct = await validateEngineeringDiff(base, head, root);
    const reused = await validateEngineeringDiff(base, head, root, undefined, shared.changed_files);
    assert.deepEqual(reused, direct);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("shared change set input rejects escaping paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "aw-shared-input-"));
  try {
    const path = join(root, "shared.json");
    writeFileSync(
      path,
      JSON.stringify({
        changed_files: ["../escape"],
        acmr_paths: [],
        acmrt_paths: [],
        acr_paths: [],
        acmrd_paths: [],
      })
    );
    await assert.rejects(readSharedChangeSet(path), /Invalid trusted change set field/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
