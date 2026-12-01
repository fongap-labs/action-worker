import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkChangedNpmLocks, inspectNpmLock } from "../scripts/dependency-lock-integrity.ts";

const integrity = `sha512-${"a".repeat(64)}`;
const make = (entries: Record<string, unknown>) => ({
  lockfileVersion: 3,
  packages: { "": { name: "fixture" }, ...entries },
});

test("offline npm integrity gate accepts safe locked packages and workspace links", () => {
  assert.deepEqual(
    inspectNpmLock(
      make({
        "node_modules/fixture": {
          resolved: "https://registry.npmjs.org/fixture/-/fixture-1.0.0.tgz",
          integrity,
        },
        "node_modules/local": { resolved: "file:../shared" },
        "node_modules/link": { resolved: "file:packages/a", link: true },
      })
    ),
    []
  );
});

test("offline integrity gate blocks credentials, insecure transport and missing digests", () => {
  const findings = inspectNpmLock(
    make({
      "node_modules/a": { resolved: "http://registry.invalid/a.tgz", integrity },
      "node_modules/b": {
        resolved: ["https://user:password", "registry.invalid/b.tgz"].join("@"),
      },
    })
  );
  assert.ok(findings.includes("insecure-registry-transport"));
  assert.ok(findings.includes("embedded-registry-credentials"));
  assert.ok(findings.includes("missing-lockfile-integrity"));
  assert.equal(JSON.stringify(findings).includes("password"), false);
});

test("offline integrity gate rejects mutable git revisions and malformed lockfiles", () => {
  assert.ok(
    inspectNpmLock(
      make({
        "node_modules/git": { resolved: "git+https://github.com/example/example.git#main" },
      })
    ).includes("unlocked-git-revision")
  );
  assert.throws(() => inspectNpmLock({ lockfileVersion: 1, packages: {} }));
  assert.throws(() => inspectNpmLock({ lockfileVersion: 3 }));
});

test("lock integrity uses committed blobs and checks the fallback after a deletion", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "lock-integrity-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  const dir = "nested[1]";
  mkdirSync(join(root, dir));
  const safe = JSON.stringify(make({}));
  const unsafe = JSON.stringify(
    make({ "node_modules/a": { resolved: "http://registry.invalid/a.tgz", integrity } })
  );
  const lock = join(root, dir, "package-lock.json");
  const shrinkwrap = join(root, dir, "npm-shrinkwrap.json");
  writeFileSync(lock, unsafe);
  writeFileSync(shrinkwrap, safe);
  const base = commit();
  rmSync(shrinkwrap);
  const head = commit();
  writeFileSync(lock, safe);
  assert.deepEqual(await checkChangedNpmLocks(root, base, head), [
    "insecure-registry-transport",
    "unsupported-remote-transport",
  ]);
  assert.deepEqual(await checkChangedNpmLocks(root, head, head), []);
  rmSync(lock);
  if (process.platform !== "win32") {
    symlinkSync("untracked.json", lock);
    const linked = commit();
    await assert.rejects(checkChangedNpmLocks(root, head, linked), /not a regular Git blob/);
  }
  await assert.rejects(checkChangedNpmLocks(root, "f".repeat(40), head));
});

test("the dependency integrity gate makes no network requests or npm install", async () => {
  const source = await import("node:fs/promises").then((fs) =>
    fs.readFile("scripts/dependency-lock-integrity.ts", "utf8")
  );
  assert.doesNotMatch(source, /spawnSync\s*\(|\bfetch\s*\(|npm\s+(?:ci|install|audit)/);
});

test("central CI fails closed on dependency integrity findings", async () => {
  const workflow = await import("node:fs/promises").then((fs) =>
    fs.readFile(".github/workflows/central-ci-dispatch.yml", "utf8")
  );
  assert.match(workflow, /- name: Check dependency lockfile integrity/);
  assert.match(workflow, /node scripts\/dependency-lock-integrity\.ts/);
});
