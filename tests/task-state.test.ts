import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  artifactKey,
  buildTaskStateManifest,
  openBytes,
  openStateFile,
  restoreTaskState,
  sealBytes,
  sealedStateFile,
  sealStateDirectory,
  taskLogView,
  taskStateArtifactName,
  taskStateManifestFile,
  taskStateManifestMatches,
  trustedStateRuns,
  verifyTaskStateDirectory,
  writeTaskStateManifest,
} from "../scripts/task-state.ts";

test("task state artifact names are distinct for every repository and project pair", () => {
  // Only governed repositories may carry task state, so distinctness is checked across them.
  const names = new Set([
    taskStateArtifactName("fongap-labs/action-worker", "p"),
    taskStateArtifactName("fongap-labs/ai-gateway", "p"),
    taskStateArtifactName("fongap-labs/delta", "p"),
  ]);
  assert.equal(names.size, 3);
  const own = taskStateArtifactName("fongap-labs/action-worker", "p");
  assert.match(own, /^task-state-[0-9a-f]{32}$/);
  assert.equal(own, taskStateArtifactName("fongap-labs/action-worker", "p"));
  assert.notEqual(own, taskStateArtifactName("fongap-labs/action-worker", "q"));
  assert.notEqual(own, taskStateArtifactName("fongap-labs/ai-gateway", "p"));
  // An ungoverned repository has no default branch and cannot carry task state.
  assert.throws(() => taskStateArtifactName("fongap-labs/a-b", "c"), /target branch/);
});

test("the artifact name is not derived from the readable names", () => {
  const name = taskStateArtifactName("fongap-labs/internal-vault", "MarketBrief");
  assert.equal(name.includes("internal"), false);
  assert.equal(name.includes("MarketBrief"), false);
});

test("empty values and NUL are refused", () => {
  assert.throws(() => taskStateArtifactName("", "p"));
  assert.throws(() => taskStateArtifactName("fongap-labs/action-worker", ""));
  assert.throws(() => taskStateArtifactName("fongap-labs/action-worker\0x", "p"));
  assert.throws(() =>
    buildTaskStateManifest("fongap-labs/action-worker", "p\0", "a".repeat(40))
  );
});

test("a manifest matches only its own repository and project", () => {
  const raw = JSON.stringify(
    buildTaskStateManifest("fongap-labs/action-worker", "p", "a".repeat(40))
  );
  assert.equal(taskStateManifestMatches(raw, "fongap-labs/action-worker", "p"), true);
  assert.equal(taskStateManifestMatches(raw, "fongap-labs/action-worker", "q"), false);
  assert.equal(taskStateManifestMatches(raw, "fongap-labs/ai-gateway", "p"), false);
  assert.equal(taskStateManifestMatches("not json", "fongap-labs/action-worker", "p"), false);
  assert.equal(taskStateManifestMatches("[]", "fongap-labs/action-worker", "p"), false);
  assert.equal(taskStateManifestMatches("{}", "fongap-labs/action-worker", "p"), false);
});

test("a state directory is accepted when its manifest matches and ignored otherwise", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "task-state-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  assert.equal(
    await verifyTaskStateDirectory(directory, "fongap-labs/action-worker", "p"),
    false,
    "no manifest yet"
  );
  await writeTaskStateManifest(directory, "fongap-labs/action-worker", "p", "b".repeat(40));
  assert.equal(await verifyTaskStateDirectory(directory, "fongap-labs/action-worker", "p"), true);
  assert.equal(
    await verifyTaskStateDirectory(directory, "fongap-labs/action-worker", "other"),
    false
  );
  const written = JSON.parse(await readFile(join(directory, taskStateManifestFile), "utf8"));
  assert.deepEqual(written, {
    repository: "fongap-labs/action-worker",
    project: "p",
    bootstrap_ref: "b".repeat(40),
  });
  await writeFile(join(directory, taskStateManifestFile), "{broken", "utf8");
  assert.equal(await verifyTaskStateDirectory(directory, "fongap-labs/action-worker", "p"), false);
});

test("private task sources show only short hashes in the public log", () => {
  const values = {
    project: "MarketBrief",
    ref: "0123456789abcdef0123456789abcdef01234567",
    requestId: "task-schedule-marketbrief-2026-10-07",
  };
  const view = taskLogView(true, values);
  assert.match(view.project, /^sha256:[0-9a-f]{8}$/);
  assert.match(view.requestId, /^sha256:[0-9a-f]{8}$/);
  assert.equal(view.ref, "0123456");
  const text = JSON.stringify(view);
  assert.equal(text.includes("MarketBrief"), false);
  assert.equal(text.includes(values.ref), false);
  assert.equal(text.includes(values.requestId), false);
  assert.deepEqual(taskLogView(true, values), view, "stable, so runs can be correlated");
});

test("public task sources keep the readable values", () => {
  const values = { project: "Blog", ref: "c".repeat(40), requestId: "req-1" };
  assert.deepEqual(taskLogView(false, values), values);
});

test("the task workflow uses the hashed artifact name, the manifest and the log view", async () => {
  const workflow = await readFile(".github/workflows/handle-task-dispatch.yml", "utf8");
  assert.match(workflow, /node scripts\/task-state\.ts name /);
  assert.match(workflow, /node scripts\/task-state\.ts restore /);
  assert.match(workflow, /node scripts\/task-state\.ts seal-state /);
  assert.match(workflow, /node scripts\/task-state\.ts seal-log /);
  assert.doesNotMatch(workflow, /gh run list/);
  assert.match(workflow, /node scripts\/task-state\.ts write /);
  assert.match(workflow, /node scripts\/task-state\.ts log-view /);
  const echoed = workflow
    .split("\n")
    .filter((line) => /^\s*echo\s+"(?:Request ID|Project|Bootstrap Ref)\s*:/.test(line));
  assert.equal(echoed.length, 6, "three fields in each of the two log groups");
  for (const line of echoed) {
    assert.match(line, /\$\{log_(?:request_id|project|ref)\}/, line);
    assert.equal(/\$\{(?:REQUEST_ID|PROJECT|BOOTSTRAP_REF)\}/.test(line), false, line);
  }
});

const sealKey = Buffer.alloc(32, 7);

test("a sealed artifact opens only with its key, kind, repository and project", () => {
  const plain = Buffer.from("private task output", "utf8");
  const sealed = sealBytes(sealKey, "task-log", "fongap-labs/action-worker", "p", plain);
  assert.equal(sealed.includes(plain), false, "the plain text does not appear in the sealed file");
  assert.deepEqual(openBytes(sealKey, "task-log", "fongap-labs/action-worker", "p", sealed), plain);
  for (const [key, kind, repository, project] of [
    [Buffer.alloc(32, 8), "task-log", "fongap-labs/action-worker", "p"],
    [sealKey, "task-state", "fongap-labs/action-worker", "p"],
    [sealKey, "repair-ledger", "fongap-labs/action-worker", "p"],
    [sealKey, "task-log", "fongap-labs/ai-gateway", "p"],
    [sealKey, "task-log", "fongap-labs/action-worker", "q"],
  ] as const) {
    assert.throws(() => openBytes(key, kind, repository, project, sealed), /does not belong/);
  }
  assert.throws(() => artifactKey("c2hvcnQ="), /32 bytes/);
});

test("sealed task state round-trips through a directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "task-seal-"));
  try {
    const source = join(root, "source");
    await writeTaskStateManifest(source, "fongap-labs/action-worker", "p", "a".repeat(40));
    await writeFile(join(source, "cursor.txt"), "42\n", "utf8");
    const sealedFile = join(root, sealedStateFile);
    await sealStateDirectory(sealKey, source, "fongap-labs/action-worker", "p", sealedFile);
    const opened = join(root, "opened");
    await openStateFile(sealKey, sealedFile, "fongap-labs/action-worker", "p", opened);
    assert.equal(await readFile(join(opened, "cursor.txt"), "utf8"), "42\n");
    assert.equal(
      await verifyTaskStateDirectory(opened, "fongap-labs/action-worker", "p"),
      true
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function artifactReader(runs: Record<number, Record<string, unknown>>) {
  return {
    async get(path: string): Promise<unknown> {
      if (path.includes("/actions/artifacts?name=")) {
        return {
          artifacts: Object.keys(runs).map((id) => ({
            expired: false,
            workflow_run: { id: Number(id) },
          })),
        };
      }
      const id = Number(path.split("/").pop());
      return runs[id];
    },
  };
}

const taskRun = {
  path: ".github/workflows/handle-task-dispatch.yml",
  head_branch: "main",
  conclusion: "success",
};

test("task state is restored only from a successful run of the task workflow on main", async () => {
  const reader = artifactReader({
    1: { ...taskRun, path: ".github/workflows/validate-ci.yml" },
    2: { ...taskRun, head_branch: "feature" },
    3: { ...taskRun, conclusion: "failure" },
    4: taskRun,
  });
  assert.deepEqual(
    await trustedStateRuns(reader, "fongap-labs/action-worker", "task-state-x"),
    [4]
  );
});

test("a private task source restores only sealed state, and nothing without the key", async () => {
  const root = await mkdtemp(join(tmpdir(), "task-restore-"));
  try {
    const plainState = join(root, "plain");
    await writeTaskStateManifest(plainState, "fongap-labs/action-worker", "p", "a".repeat(40));
    const sealedState = join(root, "sealed");
    await mkdir(sealedState, { recursive: true });
    await sealStateDirectory(
      sealKey,
      plainState,
      "fongap-labs/action-worker",
      "p",
      join(sealedState, sealedStateFile)
    );
    const reader = artifactReader({ 5: taskRun });
    const restore = (source: string, key: Buffer | null) =>
      restoreTaskState({
        stateRoot: join(root, "state"),
        repository: "fongap-labs/action-worker",
        project: "p",
        isPrivate: true,
        key,
        reader,
        controlRepository: "fongap-labs/action-worker",
        download: async (_runId, _name, destination) => {
          await cp(source, destination, { recursive: true });
        },
      });

    assert.match(await restore(sealedState, null), /needs AW_ARTIFACT_KEY/);
    assert.equal(await restore(plainState, sealKey), "No previous task state found.");
    assert.equal(await restore(sealedState, sealKey), "Restored task state from run 5.");
    assert.equal(
      await verifyTaskStateDirectory(
        join(root, "state", "previous"),
        "fongap-labs/action-worker",
        "p"
      ),
      true
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("task state names and manifests are bound to the repository default branch", () => {
  const sha = "a".repeat(40);
  const repository = "fongap-labs/action-worker";
  assert.equal(taskStateArtifactName(repository, "p"), taskStateArtifactName(repository, "p", "main"));
  // next is a governed beta-only branch, but task state belongs to the default branch only.
  assert.throws(() => taskStateArtifactName(repository, "p", "next"), /target branch/);
  const main = JSON.stringify(buildTaskStateManifest(repository, "p", sha));
  assert.equal(taskStateManifestMatches(main, repository, "p", "main"), true);
  assert.throws(() => taskStateManifestMatches(main, repository, "p", "next"), /target branch/);
  assert.throws(() => buildTaskStateManifest(repository, "p", sha, "next"), /target branch/);
  assert.throws(() => taskStateArtifactName(repository, "p", "other"), /target branch/);
});

test("sealed state and logs authenticate the repository default branch", () => {
  const plain = Buffer.from("branch state", "utf8");
  const repository = "fongap-labs/action-worker";
  for (const kind of ["task-state", "task-log"] as const) {
    const main = sealBytes(sealKey, kind, repository, "p", plain);
    assert.deepEqual(openBytes(sealKey, kind, repository, "p", main, "main"), plain);
    assert.throws(() => sealBytes(sealKey, kind, repository, "p", plain, "next"), /target branch/);
    assert.throws(() => openBytes(sealKey, kind, repository, "p", main, "next"), /target branch/);
  }
});
