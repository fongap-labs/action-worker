import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CliError, handleError, isMain, parseJson, runCommand } from "./runtime-command.ts";
import { engineFingerprint, readCentralInputs } from "./engine-fingerprint.ts";
import {
  binaryDigest,
  engineAssetName,
  manifestAssetName,
  parseEngineManifest,
  releaseTag,
  verifyEngineManifest,
} from "./engine-manifest.ts";

export const SOURCE_REPOSITORY = "fongap-labs/action-worker";
export const DISTRIBUTION_WORKFLOW = "engine-distribution.yml";

export type RetryOptions = {
  attempts?: number;
  delaysMs?: readonly number[];
  sleep?: (milliseconds: number) => void;
  onRetry?: (attempt: number, error: unknown) => void;
};

/**
 * Retry one transient operation with bounded attempts and backoff.
 *
 * Only network-shaped operations (artifact inventory and download) use this; a
 * deterministic rejection such as a digest mismatch is never retried.
 */
export function runWithRetries<T>(operation: () => T, options: RetryOptions = {}): T {
  const attempts = options.attempts ?? 3;
  const delays = options.delaysMs ?? [1000, 3000];
  const sleep =
    options.sleep ??
    ((milliseconds: number): void => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
    });
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return operation();
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      options.onRetry?.(attempt, error);
      sleep(delays[Math.min(attempt - 1, delays.length - 1)] ?? 1000);
    }
  }
  throw lastError;
}

export function engineTarget(platform = process.platform, arch = process.arch): string {
  switch (`${platform}:${arch}`) {
    case "linux:x64":
      return "x86_64-unknown-linux-gnu";
    case "linux:arm64":
      return "aarch64-unknown-linux-gnu";
    case "darwin:arm64":
      return "aarch64-apple-darwin";
    case "darwin:x64":
      return "x86_64-apple-darwin";
    case "win32:x64":
      return "x86_64-pc-windows-msvc";
    default:
      throw new CliError(`Unsupported runner platform for the trusted engine: ${platform}:${arch}.`, 65);
  }
}

export type FetchArgs = {
  target: string;
  outputDir: string;
  root: string;
  sourceRepository: string;
  sourceSha: string;
  cachedDir: string;
};

export function parseFetchArgs(argv: readonly string[]): FetchArgs {
  const positional: string[] = [];
  const options: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index] ?? "";
    if (item.startsWith("--")) {
      const value = argv[index + 1] ?? "";
      if (!value || value.startsWith("--")) {
        throw new CliError(`Option ${item} requires a value.`, 64);
      }
      options[item.slice(2)] = value;
      index += 1;
    } else {
      positional.push(item);
    }
  }
  const [target = "", outputDir = ""] = positional;
  const root = options.root ?? process.cwd();
  const sourceRepository = options["source-repository"] ?? "";
  const sourceSha = options["source-sha"] ?? "";
  const cachedDir = options["cached-dir"] ?? "";
  if (
    !target ||
    !outputDir ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(sourceRepository) ||
    !/^[0-9a-f]{40}$/.test(sourceSha) ||
    positional.length !== 2
  ) {
    throw new CliError(
      "Usage: fetch-engine-artifact.ts <target> <output-dir> --source-repository <owner/name> --source-sha <sha> [--root <repo>] [--cached-dir <dir>]",
      64
    );
  }
  return { target, outputDir, root, sourceRepository, sourceSha, cachedDir };
}

export type DownloadVerdict = "ok" | "missing" | "transient" | "fatal";

/**
 * A single 404 never proves a release is absent: it can race a publish, a
 * redirect or a secondary rate limit. Only 404 is treated as "missing", and the
 * caller re-checks it with bounded backoff before building locally.
 */
export function classifyHttpStatus(status: number): DownloadVerdict {
  if (status === 200) return "ok";
  if (status === 404) return "missing";
  if (status === 0 || status === 408 || status === 429 || status >= 500) return "transient";
  return "fatal";
}

export function attestationVerifyArgs(
  binary: string,
  repository: string,
  workflow = DISTRIBUTION_WORKFLOW
): string[] {
  return [
    "attestation",
    "verify",
    binary,
    "--repo",
    repository,
    "--signer-workflow",
    `${repository}/.github/workflows/${workflow}`,
  ];
}

export type LocalBuildPlan = { cwd: string; args: string[]; binary: string };

/** The one locked release build shared by publishing, verification and fallback. */
export function localBuildPlan(root: string, target: string, hostTarget: string): LocalBuildPlan {
  const rustRoot = join(root, "rust-engine");
  const args = ["build", "--locked", "--release"];
  const crossTarget = target !== hostTarget;
  if (crossTarget) args.push("--target", target);
  const binary = join(
    rustRoot,
    "target",
    ...(crossTarget ? [target] : []),
    "release",
    target === "x86_64-pc-windows-msvc" ? "aw-engine.exe" : "aw-engine"
  );
  return { cwd: rustRoot, args, binary };
}

function cargoVersion(root: string, sha: string): string {
  const source = execFileSync("git", ["show", `${sha}:rust-engine/Cargo.toml`], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const version = /^version\s*=\s*"([^"]+)"/m.exec(source)?.[1] ?? "";
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new CliError("Rust package identity is invalid.", 65);
  }
  return version;
}

function download(url: string, destination: string): DownloadVerdict {
  let result = "";
  try {
    result = execFileSync(
      "curl",
      [
        "--silent",
        "--show-error",
        "--location",
        "--proto", "=https",
        "--proto-redir", "=https",
        "--max-filesize", "134217728",
        "--max-time", "180",
        "--output", destination,
        "--write-out", "%{http_code}",
        url,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
  } catch {
    // Transport failures (DNS, reset, timeout) are transient, never "missing".
    return "transient";
  }
  const status = Number.parseInt(result.trim(), 10);
  return classifyHttpStatus(Number.isFinite(status) ? status : 0);
}

function recheckMissing(url: string, destination: string, sleep: (ms: number) => void): DownloadVerdict {
  let verdict = download(url, destination);
  for (const delay of [2000, 5000]) {
    if (verdict !== "missing") return verdict;
    sleep(delay);
    verdict = download(url, destination);
  }
  return verdict;
}

export function releaseDownloadBase(repository: string, fingerprint: string): string {
  return `https://github.com/${repository}/releases/download/${releaseTag(fingerprint)}`;
}

function verifyAttestation(binary: string, repository: string): void {
  try {
    execFileSync("gh", attestationVerifyArgs(binary, repository), {
      stdio: ["ignore", "ignore", "pipe"],
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (error) {
    const detail = error instanceof Error && "stderr" in error
      ? String((error as { stderr?: Buffer }).stderr ?? "").trim()
      : "";
    throw new CliError(
      `Engine build attestation could not be verified${detail ? `: ${detail}` : "."}`,
      65
    );
  }
}

async function localFallback(args: FetchArgs, fingerprint: string, target: string): Promise<string> {
  const plan = localBuildPlan(args.root, target, engineTarget());
  console.error(
    `No published engine for fingerprint ${fingerprint}; running the controlled local build.`
  );
  await runCommand("cargo", plan.args, { cwd: plan.cwd });
  if (!existsSync(plan.binary)) {
    throw new CliError("Controlled engine build produced no binary.", 65);
  }
  const bytes = readFileSync(plan.binary);
  if (bytes.length === 0) {
    throw new CliError("Controlled engine build produced an empty binary.", 65);
  }
  const output = join(mkdtempSync(join(tmpdir(), "aw-engine-contract-")), "branch-policy.txt");
  try {
    await runCommand(plan.binary, ["resolve-branch-policy", join(args.root, "policies")], {
      cwd: args.root,
      env: { ...process.env, GITHUB_OUTPUT: output },
    });
  } finally {
    rmSync(dirname(output), { recursive: true, force: true });
  }
  return plan.binary;
}

/**
 * A cache hit is useful only if it is still the exact engine for these inputs.
 * The entry stores the verified manifest next to the binary, and both are
 * re-checked here; a hit can never silently fall back to an older engine.
 */
export function readCachedEngine(
  args: FetchArgs,
  expected: {
    fingerprint: string;
    sourceTree: string;
    version: string;
  }
): string | undefined {
  if (!args.cachedDir) return undefined;
  const manifestPath = join(args.cachedDir, manifestAssetName(args.target));
  const binaryPath = join(args.cachedDir, engineAssetName("aw-engine", args.target));
  if (!existsSync(manifestPath) || !existsSync(binaryPath)) return undefined;
  const manifest = parseEngineManifest(
    parseJson(readFileSync(manifestPath, "utf8"), "Cached engine manifest is invalid JSON.", 65)
  );
  verifyEngineManifest(manifest, {
    fingerprint: expected.fingerprint,
    sourceRepository: args.sourceRepository,
    sourceTree: expected.sourceTree,
    target: args.target,
    binary: engineAssetName("aw-engine", args.target),
    version: expected.version,
  });
  const bytes = readFileSync(binaryPath);
  if (bytes.length !== manifest.bytes || binaryDigest(bytes) !== manifest.sha256) {
    throw new CliError("Cached engine artifact does not match its manifest.", 65);
  }
  chmodSync(binaryPath, 0o755);
  return binaryPath;
}

export async function fetchEngine(args: FetchArgs): Promise<string> {
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: args.root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  if (head !== args.sourceSha) {
    throw new CliError("Engine source checkout does not match the resolved central commit.", 65);
  }
  const inputs = readCentralInputs(args.root, args.sourceSha);
  const fingerprint = engineFingerprint(args.root, args.sourceSha);
  const version = cargoVersion(args.root, args.sourceSha);
  const cached = readCachedEngine(args, {
    fingerprint,
    sourceTree: inputs.rustTree,
    version,
  });
  if (cached) {
    console.error("Engine cache hit: verified manifest, digest and build inputs.");
    return cached;
  }
  const asset = engineAssetName("aw-engine", args.target);
  const manifestAsset = manifestAssetName(args.target);
  const base = releaseDownloadBase(args.sourceRepository, fingerprint);
  const directory = join(args.outputDir, args.target);
  mkdirSync(directory, { recursive: true });
  const binaryPath = join(directory, asset);
  const manifestPath = join(directory, manifestAsset);

  const sleep = (milliseconds: number): void => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
  };
  const binaryVerdict = recheckMissing(`${base}/${asset}`, binaryPath, sleep);
  if (binaryVerdict === "transient") {
    throw new CliError("Engine binary download failed transiently; retry the job.", 75);
  }
  if (binaryVerdict === "fatal") {
    throw new CliError("Engine binary download was rejected.", 65);
  }
  if (binaryVerdict === "missing") {
    return localFallback(args, fingerprint, args.target);
  }
  const manifestVerdict = recheckMissing(`${base}/${manifestAsset}`, manifestPath, sleep);
  if (manifestVerdict !== "ok") {
    throw new CliError("Engine manifest is unavailable for a published engine binary.", 65);
  }
  const manifest = parseEngineManifest(
    parseJson(readFileSync(manifestPath, "utf8"), "Engine artifact manifest is invalid JSON.", 65)
  );
  verifyEngineManifest(manifest, {
    fingerprint,
    sourceRepository: args.sourceRepository,
    sourceTree: inputs.rustTree,
    target: args.target,
    binary: asset,
    version,
  });
  const bytes = readFileSync(binaryPath);
  if (bytes.length !== manifest.bytes || binaryDigest(bytes) !== manifest.sha256) {
    throw new CliError("Engine artifact digest does not match its manifest.", 65);
  }
  verifyAttestation(binaryPath, args.sourceRepository);
  chmodSync(binaryPath, 0o755);
  if (args.cachedDir) {
    // Only fully verified downloads enter the cache; local builds never do.
    mkdirSync(args.cachedDir, { recursive: true });
    copyFileSync(binaryPath, join(args.cachedDir, asset));
    copyFileSync(manifestPath, join(args.cachedDir, manifestAsset));
  }
  return binaryPath;
}

async function main(): Promise<void> {
  const binary = await fetchEngine(parseFetchArgs(process.argv.slice(2)));
  console.log(binary);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
