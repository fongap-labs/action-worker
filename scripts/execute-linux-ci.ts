import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyDeltaDocsBootstrap, verifyPrivateDocsBootstrap } from "./delta-docs-bootstrap.ts";
import { parseExecutionManifest } from "./execution-contract.ts";
import { declaresWindowsJob } from "./resolve-ci-capabilities.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";
import { verifyBridgeBootstrap } from "./verify-bridge-bootstrap.ts";
import { verifyDeltaMaintenanceCi } from "./delta-maintenance-ci.ts";
import {
  executionManifestPath,
  isPublicBootstrapBase,
  verifyPublicDocsBootstrap,
  verifyPublicExecutionManifestBootstrap,
} from "./verify-public-docs-bootstrap.ts";

const bootstrapCommand = ["bash", "{control_root}/.github/scripts/central-ci.sh", "{target_root}"];

export function isBridgeBootstrapChange(paths: readonly string[]): boolean {
  return paths.length === 1 && paths[0] === ".github/workflows/notify-action-worker.yml";
}

function gitChangedPaths(
  targetRoot: string,
  base: string,
  head: string,
  errorMessage: string
): string[] {
  const diff = spawnSync("git", ["diff", "--no-renames", "--name-only", base, head, "--"], {
    cwd: targetRoot,
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 64 * 1024,
  });
  if (diff.error || diff.status !== 0 || typeof diff.stdout !== "string") {
    throw new CliError(errorMessage, 65);
  }
  return diff.stdout.split("\n").filter(Boolean);
}

// Only manifest changes can be an execution-manifest bootstrap. Avoid collecting
// unrelated paths for an ordinary public PR with an unchanged trusted manifest.
function executionManifestChanged(targetRoot: string, base: string, head: string): boolean {
  const errorMessage = "Trusted Linux CI manifest changed paths are unavailable.";
  if (![base, head].every((sha) => /^[0-9a-f]{40}$/.test(sha))) {
    throw new CliError(errorMessage, 65);
  }
  const diff = spawnSync(
    "git",
    ["diff", "--quiet", "--no-ext-diff", "--no-renames", base, head, "--", executionManifestPath],
    { cwd: targetRoot, encoding: "utf8", timeout: 15_000, maxBuffer: 64 * 1024 }
  );
  if (diff.error || (diff.status !== 0 && diff.status !== 1)) {
    throw new CliError(errorMessage, 65);
  }
  return diff.status === 1;
}

export type LinuxManifestChoice =
  | { kind: "bootstrap" }
  | { kind: "node"; script: string; args: string[]; timeoutMs: number };

export function chooseLinuxManifestCommand(
  manifestValue: unknown,
  targetRoot: string,
  shard = "all"
): LinuxManifestChoice {
  const manifest = parseExecutionManifest(manifestValue);
  const jobs = manifest.operations.ci?.jobs ?? [];
  const job = jobs.find((entry) => entry.id === "linux");
  const windows = jobs.find((entry) => entry.id === "windows");
  const isAllowedWindows =
    windows !== undefined &&
    declaresWindowsJob(manifestValue) &&
    windows.capability_requests.length === 1 &&
    windows.capability_requests[0] === "source.read" &&
    windows.working_directory === undefined &&
    (windows.depends_on?.length ?? 0) === 0 &&
    windows.matrix === undefined &&
    (windows.artifacts?.length ?? 0) === 0;
  if (
    !job ||
    jobs.length !== (windows === undefined ? 1 : 2) ||
    (windows !== undefined && !isAllowedWindows) ||
    jobs.some((entry) => entry.id !== "linux" && entry.id !== "windows")
  ) {
    throw new CliError(
      "The Linux fallback requires one Linux job and at most one safe Windows job.",
      65
    );
  }
  if (
    job.runner_profile !== "linux-standard" ||
    job.capability_requests.length !== 1 ||
    job.capability_requests[0] !== "source.read" ||
    (job.artifacts?.length ?? 0) !== 0
  ) {
    throw new CliError("Linux fallback cannot grant additional runner capabilities.", 65);
  }
  if (JSON.stringify(job.command) === JSON.stringify(bootstrapCommand)) {
    if (shard !== "all") {
      throw new CliError("The bridge bootstrap cannot declare Linux shards.", 65);
    }
    return { kind: "bootstrap" };
  }
  if (shard !== "all" && !job.matrix?.shard?.includes(shard)) {
    throw new CliError("The requested Linux shard was not declared.", 65);
  }
  if (
    job.command[0] !== "node" ||
    job.command.length < 2 ||
    !job.command[1]?.startsWith("{target_root}/") ||
    job.command.slice(2).some((argument) => /[{}]/.test(argument)) ||
    job.working_directory !== undefined
  ) {
    throw new CliError("Manifest CI requires a checked-out Node.js project script.", 65);
  }
  const relativeScript = job.command[1].slice("{target_root}/".length);
  if (
    relativeScript === "" ||
    relativeScript.split("/").some((piece) => piece === ".." || piece === "") ||
    !/\.m?js$/.test(relativeScript)
  ) {
    throw new CliError("The manifest CI script path is unsafe.", 65);
  }
  const target = realpathSync(targetRoot);
  let script: string;
  try {
    script = realpathSync(join(target, relativeScript));
  } catch {
    throw new CliError("The manifest CI script is unavailable.", 65);
  }
  const pathWithinTarget = relative(target, script);
  if (
    pathWithinTarget === "" ||
    pathWithinTarget === ".." ||
    pathWithinTarget.startsWith(".." + sep)
  ) {
    throw new CliError("The manifest CI script must remain in the target source.", 65);
  }
  return {
    kind: "node",
    script,
    args: [...job.command.slice(2), ...(shard === "all" ? [] : [shard])],
    timeoutMs: job.timeout_minutes * 60_000,
  };
}

// A pre-feature baseline may omit the contract. Once introduced, the candidate
// cannot remove it or its package entrypoint to avoid the centrally owned suite.
export function needsDeltaDesignTokenContract(targetRoot: string, controlRoot: string): boolean {
  const path = "scripts/design-token-contract.ts";
  const hasContract = (root: string): boolean =>
    existsSync(join(root, path)) ||
    (existsSync(join(root, "package.json")) &&
      Object.hasOwn(
        JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts ?? {},
        "verify-design-token-contract"
      ));
  return hasContract(targetRoot) || hasContract(controlRoot);
}

export async function executeManifestLinuxCi(
  targetRoot: string,
  controlRoot: string,
  base: string,
  head: string,
  shard = "all",
  packRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
): Promise<void> {
  const manifestPath = join(controlRoot, ".github/execution-manifest.json");
  const workerRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
  } catch {
    if (!existsSync(manifestPath)) {
      if (process.env.TARGET_REPOSITORY === "fongap-labs/delta") {
        const changedPaths = gitChangedPaths(
          targetRoot,
          base,
          head,
          "Delta bootstrap could not verify immutable changed paths."
        );
        if (isBridgeBootstrapChange(changedPaths)) {
          if (shard !== "all" || process.env.TARGET_PRIVATE !== "false") {
            throw new CliError(
              "Trusted Delta bridge onboarding requires an unsharded public target.",
              65
            );
          }
          await verifyBridgeBootstrap(targetRoot, base, head, workerRoot);
          console.log("Trusted Delta notification bridge bootstrap verified.");
        } else {
          verifyDeltaDocsBootstrap(targetRoot, controlRoot, base, head, shard);
        }
        return;
      }
      if (process.env.TARGET_PRIVATE === "false") {
        const changedPaths = gitChangedPaths(
          targetRoot,
          base,
          head,
          "Trusted Linux CI manifest is missing or invalid."
        );
        if (!isBridgeBootstrapChange(changedPaths)) {
          if (shard !== "all") {
            throw new CliError("An empty-repository bootstrap cannot declare Linux shards.", 65);
          }
          if (changedPaths.length === 1 && changedPaths[0] === executionManifestPath) {
            await verifyPublicExecutionManifestBootstrap(targetRoot, base, head, workerRoot);
            console.log("Trusted execution-manifest-only bootstrap verified.");
            return;
          }
          await verifyPublicDocsBootstrap(targetRoot, base, head, workerRoot);
          console.log("Trusted documentation-only bootstrap verified.");
          return;
        }
        if (shard !== "all") {
          throw new CliError("The bridge bootstrap cannot declare Linux shards.", 65);
        }
        await verifyBridgeBootstrap(targetRoot, base, head, workerRoot);
        console.log("Trusted notification bridge bootstrap verified.");
        return;
      }
      if (process.env.TARGET_PRIVATE === "true") {
        verifyPrivateDocsBootstrap(targetRoot, controlRoot, base, head, shard);
        return;
      }
    }
    throw new CliError("Trusted Linux CI manifest is missing or invalid.", 65);
  }
  if (
    await verifyDeltaMaintenanceCi(targetRoot, controlRoot, {
      repository: process.env.TARGET_REPOSITORY ?? "",
      isPrivate: process.env.TARGET_PRIVATE ?? "",
      prNumber: process.env.CENTRAL_CI_PR_NUMBER ?? "",
      base,
      head,
      shard,
    })
  ) {
    return;
  }
  // A candidate-control checkout already carries the PR manifest, so the missing-manifest
  // bootstrap branch is unreachable. Accept only the verified empty-repository manifest bootstrap.
  if (
    process.env.TARGET_PRIVATE === "false" &&
    shard === "all" &&
    executionManifestChanged(targetRoot, base, head)
  ) {
    const changedPaths = gitChangedPaths(
      targetRoot,
      base,
      head,
      "Trusted Linux CI manifest changed paths are unavailable."
    );
    if (
      changedPaths.length === 1 &&
      changedPaths[0] === executionManifestPath &&
      (await isPublicBootstrapBase(targetRoot, base))
    ) {
      await verifyPublicExecutionManifestBootstrap(targetRoot, base, head, workerRoot);
      console.log("Trusted execution-manifest-only bootstrap verified.");
      return;
    }
  }
  const selected = chooseLinuxManifestCommand(manifest, targetRoot, shard);
  if (selected.kind === "bootstrap") {
    await verifyBridgeBootstrap(targetRoot, base, head, workerRoot);
    console.log("Trusted notification bridge bootstrap verified.");
    return;
  }
  if (process.env.TARGET_PRIVATE !== "false") {
    throw new CliError("Manifest CI is only available for verified public targets.", 65);
  }
  // The checkout and immutable SHA are verified by the preceding central sandbox steps.
  // Direct process execution (no shell) prevents manifest argument shell injection.
  const ran = spawnSync(process.execPath, [selected.script, ...selected.args], {
    cwd: targetRoot,
    stdio: "inherit",
    timeout: selected.timeoutMs,
  });
  if (ran.error || ran.status !== 0) {
    throw new CliError("Trusted manifest CI execution failed.", ran.status || 65);
  }
  if (
    process.env.TARGET_REPOSITORY === "fongap-labs/delta" &&
    needsDeltaDesignTokenContract(targetRoot, controlRoot)
  ) {
    const suite = resolve(
      packRoot,
      "tests/packs/delta/design-token-contract-test.mjs"
    );
    const result = spawnSync(process.execPath, ["--experimental-strip-types", suite, targetRoot], {
      cwd: targetRoot,
      stdio: "inherit",
      timeout: 120_000,
    });
    if (result.error || result.status !== 0) {
      throw new CliError("Central Delta design token contract failed.", result.status || 65);
    }
  }
}

if (isMain(import.meta.url)) {
  const [target = "", control = "", base = "", head = "", shard = "all", packRoot] = process.argv.slice(2);
  if (!target || !control || !/^[0-9a-f]{40}$/.test(base) || !/^[0-9a-f]{40}$/.test(head)) {
    throw new CliError("Usage: execute-linux-ci.ts <target> <control> <base> <head> [shard] [pack-root]", 64);
  }
  executeManifestLinuxCi(target, control, base, head, shard, packRoot).catch(handleError);
}
