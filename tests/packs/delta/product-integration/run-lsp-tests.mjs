import { spawnSync } from "node:child_process";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, rmSync, rmdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [target, base] = process.argv.slice(2);
if (!target || !/^[0-9a-f]{40}$/.test(base ?? "")) {
  throw new Error("Expected a verified Delta checkout and base commit.");
}
const root = realpathSync(target);
const cases = [
  ["lsp-stdio", "protocol"],
  ["lsp", "service"],
  ["tool-lsp", "render"],
];
const packagePaths = cases.map(([name]) => `packages/lsp/${name}/package.json`);
const baseline = spawnSync("git", ["ls-tree", "-r", "--name-only", base, "--", ...packagePaths], {
  cwd: root,
  encoding: "utf8",
  timeout: 15000,
});
if (baseline.error || baseline.status !== 0) {
  throw new Error("Could not verify LSP baseline package presence.");
}
const present = packagePaths.filter((path) => existsSync(join(root, path)));
if (present.length === 0 && baseline.stdout.trim() === "") {
  console.log("LSP is not present in this baseline or candidate.");
  process.exit(0);
}
if (present.length !== packagePaths.length) {
  throw new Error("The LSP package set is incomplete.");
}

const fixtureRoot = fileURLToPath(new URL("./lsp/", import.meta.url));
const createdFiles = [];
const createdDirectories = [];
const runPaths = [];

function ensureDirectory(path) {
  if (!existsSync(path)) {
    mkdirSync(path);
    createdDirectories.push(path);
  }
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== resolve(path)) {
    throw new Error("LSP test staging requires a real directory.");
  }
}

try {
  for (const [pkg, name] of cases) {
    const packages = join(root, "packages");
    const lsp = join(packages, "lsp");
    const packageRoot = join(lsp, pkg);
    for (const directory of [packages, lsp, packageRoot]) {
      if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== resolve(directory)) {
        throw new Error("LSP package directory is not a real directory.");
      }
    }
    const tests = join(packageRoot, "tests");
    ensureDirectory(tests);
    const relative = `packages/lsp/${pkg}/tests/central-lsp-${name}.spec.ts`;
    const destination = join(root, relative);
    copyFileSync(join(fixtureRoot, `${pkg}-${name}.spec.ts.txt`), destination, constants.COPYFILE_EXCL);
    createdFiles.push(destination);
    runPaths.push(relative);
  }
  const vitest = join(root, "node_modules", "vitest", "vitest.mjs");
  if (!existsSync(vitest)) throw new Error("Delta's frozen Vitest installation is missing.");
  const run = spawnSync(process.execPath, [vitest, "run", ...runPaths], {
    cwd: root,
    stdio: "inherit",
    timeout: 180000,
  });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`Central LSP tests failed with exit code ${run.status}.`);
} finally {
  for (const path of createdFiles) rmSync(path);
  for (const path of createdDirectories.reverse()) rmdirSync(path);
}
