import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CliError, handleError, isMain, parseJson } from "./runtime-command.ts";

export type Artifact = {
  id: number;
  name: string;
  archive_download_url: string;
  workflow_run?: { id?: number; head_sha?: string };
};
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
  artifact_prefix: string;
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
    !isText(policy.artifact_prefix) ||
    !/^[a-z][a-z0-9-]*-$/.test(policy.artifact_prefix as string)
  ) {
    throw new CliError("Engine distribution policy is invalid.", 65);
  }
  return policy as unknown as EngineDistribution;
}

export function selectArtifact(
  artifacts: readonly Artifact[],
  target: string,
  prefix: string
): Artifact {
  const name = `${prefix}${target}`;
  const matches = artifacts.filter((artifact) => artifact.name === name);
  if (matches.length !== 1 || !Number.isSafeInteger(matches[0]?.id)) {
    throw new CliError(`Trusted engine artifact is missing or ambiguous: ${name}.`, 65);
  }
  return matches[0]!;
}

/** The artifact inventory carries the producing run identity, so the pinned
 * source SHA is verified without an additional API request. */
export function verifyArtifactSource(
  artifact: Artifact,
  runId: number,
  policy: EngineDistribution
): void {
  const run = artifact.workflow_run;
  if (
    typeof run !== "object" ||
    run === null ||
    run.id !== runId ||
    run.head_sha !== policy.source_sha
  ) {
    throw new CliError("Engine artifact does not originate from the pinned source run.", 65);
  }
}

export function selectEngineBinary(files: readonly string[], name: string): string | undefined {
  // Windows release artifacts carry the executable suffix, including when they are
  // downloaded on another platform for cross-platform packaging.
  return files.find((file) => file === name || file === `${name}.exe`);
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
  if (digest !== value.sha256) {
    throw new CliError("Engine artifact digest does not match the binary.", 65);
  }
}

const MAX_ENGINE_ARCHIVE_BYTES = 128 * 1024 * 1024;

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
  const [target = "", outputDir = "", runIdText = ""] = process.argv.slice(2);
  if (!target || !outputDir || (!/^\d+$/.test(runIdText) && runIdText !== "pinned")) {
    throw new CliError("Usage: fetch-engine-artifact.ts <target> <output-dir> <run-id|pinned>", 64);
  }

  const policyPath = join(
    dirname(fileURLToPath(import.meta.url)),
    "../policies/engine-distribution.json"
  );
  const policy = parseDistributionPolicy(
    parseJson(readFileSync(policyPath, "utf8"), "Engine distribution policy is not valid JSON.", 65)
  );
  const runId = runIdText === "pinned" ? policy.distribution_run_id : Number(runIdText);
  if (!Number.isSafeInteger(runId) || runId < 1) {
    throw new CliError("Artifact run id is invalid.", 64);
  }

  const artifacts: unknown = parseJson(
    runWithRetries(
      () => run("gh", ["api", `repos/${policy.source_repository}/actions/runs/${runId}/artifacts`]),
      { onRetry: (attempt) => console.error(`Artifact inventory retry ${attempt}.`) }
    ),
    "Artifact inventory is not valid JSON.",
    65
  );
  if (
    typeof artifacts !== "object" ||
    artifacts === null ||
    !("artifacts" in artifacts) ||
    !Array.isArray(artifacts.artifacts)
  ) {
    throw new CliError("Artifact inventory is malformed.", 65);
  }
  const artifact = selectArtifact(
    artifacts.artifacts as Artifact[],
    target,
    policy.artifact_prefix
  );
  verifyArtifactSource(artifact, runId, policy);
  if (typeof artifact.archive_download_url !== "string" || !artifact.archive_download_url) {
    throw new CliError("Artifact download source is invalid.", 65);
  }
  mkdirSync(outputDir, { recursive: true });
  const archive = join(outputDir, `${artifact.name}.zip`);
  const archiveBytes = runWithRetries(
    () =>
      execFileSync("gh", ["api", artifact.archive_download_url], {
        maxBuffer: MAX_ENGINE_ARCHIVE_BYTES,
        timeout: 180_000,
      }),
    { onRetry: (attempt) => console.error(`Artifact download retry ${attempt}.`) }
  );
  if (archiveBytes.length === 0) throw new CliError("Artifact download is empty.", 65);
  writeFileSync(archive, archiveBytes);
  const extracted = join(outputDir, artifact.name);
  mkdirSync(extracted, { recursive: true });
  let isArchiveExtracted = false;
  for (const command of ["python", "python3", "py"]) {
    const args =
      command === "py"
        ? ["-3", "-m", "zipfile", "-e", archive, extracted]
        : ["-m", "zipfile", "-e", archive, extracted];
    try {
      run(command, args);
      isArchiveExtracted = true;
      break;
    } catch {
      // Try the next available Python entry point.
    }
  }
  if (!isArchiveExtracted) throw new CliError("No Python zip extractor is available.", 65);

  const files = readdirSync(extracted);
  const manifestName = files.find((name) => name === "manifest.json");
  const binaryName = selectEngineBinary(files, policy.name);
  if (!manifestName || !binaryName) throw new CliError("Artifact contents are incomplete.", 65);
  const binary = join(extracted, binaryName);
  // Archive extraction does not preserve the executable bit on all platforms.
  chmodSync(binary, 0o755);
  verifyDigest(
    readFileSync(binary),
    parseJson(
      readFileSync(join(extracted, manifestName), "utf8"),
      "Manifest is not valid JSON.",
      65
    ),
    policy,
    { target, binary: binaryName }
  );
  console.log(binary);
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    handleError(error);
  }
}
