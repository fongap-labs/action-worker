import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CliError, handleError, isMain, parseJson } from "./runtime-command.ts";

export const ENGINE_TARGETS = [
  "x86_64-unknown-linux-gnu",
  "x86_64-pc-windows-msvc",
  "aarch64-apple-darwin",
] as const;
export type EngineDistribution = {
  schema_version: 1;
  name: string;
  version: string;
  distribution_run_id: number;
  source_repository: string;
  source_workflow: string;
  source_sha: string;
  contract_schema_version: number;
  contract_sha256: string;
  binary_sha256: Record<string, string>;
};

export function parseDistributionPolicy(value: unknown): EngineDistribution {
  if (typeof value !== "object" || value === null) {
    throw new CliError("Engine distribution policy is invalid.", 65);
  }
  const policy = value as Record<string, unknown>;
  const isText = (item: unknown) =>
    typeof item === "string" && item.length > 0 && item.length <= 200;
  if (
    policy.schema_version !== 1 ||
    !isText(policy.name) ||
    !isText(policy.version) ||
    !/^\d+\.\d+\.\d+$/.test(policy.version as string) ||
    !Number.isSafeInteger(policy.distribution_run_id) ||
    (policy.distribution_run_id as number) < 1 ||
    !isText(policy.source_repository) ||
    !/^fongap-labs\/[A-Za-z0-9_.-]+$/.test(policy.source_repository as string) ||
    !isText(policy.source_workflow) ||
    !/^[a-z][a-z0-9-]*\.ya?ml$/.test(policy.source_workflow as string) ||
    !isText(policy.source_sha) ||
    !/^[0-9a-f]{40}$/.test(policy.source_sha as string) ||
    !Number.isSafeInteger(policy.contract_schema_version) ||
    (policy.contract_schema_version as number) < 1 ||
    !isText(policy.contract_sha256) ||
    !/^[0-9a-f]{64}$/.test(policy.contract_sha256 as string) ||
    typeof policy.binary_sha256 !== "object" ||
    policy.binary_sha256 === null ||
    Array.isArray(policy.binary_sha256) ||
    Object.keys(policy.binary_sha256).length !== ENGINE_TARGETS.length ||
    !ENGINE_TARGETS.every((target) => {
      const digest = (policy.binary_sha256 as Record<string, unknown>)[target];
      return typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest);
    })
  ) {
    throw new CliError("Engine distribution policy is invalid.", 65);
  }
  return policy as unknown as EngineDistribution;
}

export function engineBinaryName(policy: EngineDistribution, target: string): string {
  return policy.name + (target === "x86_64-pc-windows-msvc" ? ".exe" : "");
}

export function verifyDigest(
  bytes: Uint8Array,
  manifest: unknown,
  policy: EngineDistribution,
  expected: { target: string; binary: string } = { target: "", binary: "" }
): void {
  if (typeof manifest !== "object" || manifest === null) {
    throw new CliError("Engine artifact manifest is invalid.", 65);
  }
  const value = manifest as Record<string, unknown>;
  if (
    value.name !== policy.name ||
    value.version !== policy.version ||
    (expected.target !== "" && value.target !== expected.target) ||
    (expected.binary !== "" && value.binary !== expected.binary) ||
    typeof value.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(value.sha256) ||
    value.bytes !== bytes.length
  ) {
    throw new CliError("Engine artifact manifest is invalid.", 65);
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== value.sha256 || typeof value.target !== "string" || digest !== policy.binary_sha256[value.target]) {
    throw new CliError("Engine artifact digest does not match the binary.", 65);
  }
}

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

function run(command: string, args: readonly string[]): string {
  return execFileSync(command, [...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 8 * 1024 * 1024,
  });
}

function main(): void {
  const [target = "", outputDir = ""] = process.argv.slice(2);
  if (!target || !outputDir) {
    throw new CliError("Usage: fetch-engine-artifact.ts <target> <output-dir>", 64);
  }

  const policyPath = join(
    dirname(fileURLToPath(import.meta.url)),
    "../policies/engine-distribution.json"
  );
  const policy = parseDistributionPolicy(
    parseJson(readFileSync(policyPath, "utf8"), "Engine distribution policy is not valid JSON.", 65)
  );
  if (!ENGINE_TARGETS.some((supported) => supported === target)) {
    throw new CliError("Unsupported engine target.", 65);
  }
  const binaryName = engineBinaryName(policy, target);
  const assetName = policy.name + "-" + target + (binaryName.endsWith(".exe") ? ".exe" : "");
  const base = "https://github.com/" + policy.source_repository +
    "/releases/download/engine-" + policy.source_sha + "/";
  const directory = join(outputDir, target);
  mkdirSync(directory, { recursive: true });
  const binary = join(directory, binaryName);
  const manifestPath = join(directory, "manifest.json");
  const download = (name: string, destination: string): void => {
    runWithRetries(
      () => run("curl", [
        "--fail", "--location", "--silent", "--show-error",
        "--proto", "=https", "--proto-redir", "=https",
        "--max-filesize", "134217728", "--max-time", "180",
        "--output", destination, base + name,
      ]),
      { onRetry: (attempt) => console.error("Engine download retry " + attempt + ".") }
    );
  };
  download(assetName, binary);
  download("manifest-" + target + ".json", manifestPath);
  verifyDigest(
    readFileSync(binary),
    parseJson(readFileSync(manifestPath, "utf8"), "Manifest is not valid JSON.", 65),
    policy,
    { target, binary: binaryName }
  );
  chmodSync(binary, 0o755);
  console.log(binary);
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    handleError(error);
  }
}
