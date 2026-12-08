import { spawnSync } from "node:child_process";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, rmSync, rmdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [target] = process.argv.slice(2);
if (!target) throw new Error("Expected a Delta checkout.");
const root = realpathSync(target);
const packages = join(root, "packages");
const cases = [
  ["packages/client/ui-chat", "side-chat-failure.client.spec.ts.txt", "central-side-chat-failure.client.spec.ts"],
  ["packages/client/ui-conversation", "embedded-presentation.client.spec.ts.txt", "central-embedded-presentation.client.spec.ts"],
  ["packages/client/ui-subagent", "sidebar-chat-composition.client.spec.tsx.txt", "central-sidebar-chat-composition.client.spec.tsx"],
  ["packages/api/session-controller", "side-chat-context.host.spec.ts.txt", "central-side-chat-context.host.spec.ts"],
  ["packages/api/session-controller", "side-chat-context-input.host.spec.ts.txt", "central-side-chat-context-input.host.spec.ts"],
  ["packages/api/session-controller", "side-chat-return.host.spec.ts.txt", "central-side-chat-return.host.spec.ts"],
  ["packages/api/session-controller", "side-chat-manager.client.spec.ts.txt", "central-side-chat-manager.client.spec.ts"],
  ["packages/client/ui-chat", "side-chat-launcher.client.spec.tsx.txt", "central-side-chat-launcher.client.spec.tsx"],
  ["packages/client/ui-chat", "side-chat-return-status.client.spec.ts.txt", "central-side-chat-return-status.client.spec.ts"],
];
const fixtureRoot = fileURLToPath(new URL("./", import.meta.url));
const createdFiles = [];
const createdDirectories = [];
const runPaths = [];

function requireDirectory(path) {
  if (!existsSync(path) || !lstatSync(path).isDirectory() || realpathSync(path) !== resolve(path)) {
    throw new Error("Side Chat test staging requires a real package directory.");
  }
}

function ensureTestDirectory(path) {
  if (!existsSync(path)) {
    mkdirSync(path);
    createdDirectories.push(path);
  }
  requireDirectory(path);
}

try {
  requireDirectory(packages);
  requireDirectory(join(packages, "client"));
  for (const [packagePath, fixtureName, testName] of cases) {
    const packageRoot = join(root, packagePath);
    requireDirectory(packageRoot);
    const tests = join(packageRoot, "tests");
    ensureTestDirectory(tests);
    const relative = packagePath + "/tests/" + testName;
    const destination = join(root, relative);
    copyFileSync(join(fixtureRoot, fixtureName), destination, constants.COPYFILE_EXCL);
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
  if (run.status !== 0) throw new Error("Central Side Chat tests failed with exit code " + run.status + ".");
} finally {
  for (const path of createdFiles) rmSync(path);
  for (const path of createdDirectories.reverse()) rmdirSync(path);
}
