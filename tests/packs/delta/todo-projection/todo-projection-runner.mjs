import { spawnSync } from "node:child_process";
import { constants, copyFileSync, existsSync, lstatSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [target] = process.argv.slice(2);
if (!target) throw new Error("Expected a Delta checkout.");
const root = realpathSync(target);
if (root !== resolve(target)) throw new Error("Delta test target must be a canonical path.");
const todoPackage = join(root, "packages", "todo", "tool-todo");
const tests = join(todoPackage, "tests");
for (const path of [join(root, "packages"), todoPackage, tests]) {
  if (!existsSync(path) || !lstatSync(path).isDirectory() || realpathSync(path) !== resolve(path)) {
    throw new Error("Todo persistence test staging requires real target directories.");
  }
}

const fixture = join(fileURLToPath(new URL("./", import.meta.url)), "todo-projection.client.spec.ts.txt");
const relative = "packages/todo/tool-todo/tests/central-todo-projection.spec.ts";
const destination = join(root, relative);
const vitest = join(root, "node_modules", "vitest", "vitest.mjs");
let didCreateFixture = false;

try {
  copyFileSync(fixture, destination, constants.COPYFILE_EXCL);
  didCreateFixture = true;
  if (!existsSync(vitest)) throw new Error("Delta's frozen Vitest installation is missing.");
  const run = spawnSync(process.execPath, [vitest, "run", relative], {
    cwd: root,
    stdio: "inherit",
    timeout: 180000,
  });
  if (run.error) throw run.error;
  if (run.status !== 0) {
    throw new Error("Central todo persistence regression failed with exit code " + String(run.status) + ".");
  }
} finally {
  if (didCreateFixture) rmSync(destination);
}