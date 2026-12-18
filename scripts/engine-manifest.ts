import { createHash } from "node:crypto";
import { CliError } from "./runtime-command.ts";

/**
 * One engine binary manifest. It binds a binary to its exact build inputs and to
 * the source identity that produced it, so a consumer can verify a download
 * without trusting the release description, its title or a mutable "latest" tag.
 */
export type EngineManifest = {
  schema_version: 1;
  name: string;
  version: string;
  fingerprint: string;
  source_repository: string;
  source_tree: string;
  build_workflow: string;
  build_commit: string;
  toolchain: string;
  target: string;
  binary: string;
  sha256: string;
  bytes: number;
  contract_schema_version: number;
};

const SHA256 = /^[0-9a-f]{64}$/;
const SHA1 = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW = /^[a-z][a-z0-9-]*\.ya?ml$/;
const TARGET = /^[a-z0-9_]+-[a-z0-9_-]+-[a-z0-9]+$/;

const KEYS = [
  "binary",
  "build_commit",
  "build_workflow",
  "bytes",
  "contract_schema_version",
  "fingerprint",
  "name",
  "schema_version",
  "sha256",
  "source_repository",
  "source_tree",
  "target",
  "toolchain",
  "version",
] as const;

export function manifestAssetName(target: string): string {
  return `manifest-${target}.json`;
}

export function engineAssetName(name: string, target: string): string {
  return `${name}-${target}${target === "x86_64-pc-windows-msvc" ? ".exe" : ""}`;
}

export function releaseTag(fingerprint: string): string {
  if (!SHA256.test(fingerprint)) {
    throw new CliError("Engine fingerprint is invalid.", 65);
  }
  return `engine-${fingerprint}`;
}

export function parseEngineManifest(value: unknown): EngineManifest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CliError("Engine artifact manifest is invalid.", 65);
  }
  const manifest = value as Record<string, unknown>;
  const keys = Object.keys(manifest).sort();
  if (
    keys.length !== KEYS.length ||
    !KEYS.every((key, index) => key === keys[index]) ||
    manifest.schema_version !== 1 ||
    typeof manifest.name !== "string" ||
    !/^[a-z][a-z0-9-]*$/.test(manifest.name) ||
    typeof manifest.version !== "string" ||
    !/^\d+\.\d+\.\d+$/.test(manifest.version) ||
    typeof manifest.fingerprint !== "string" ||
    !SHA256.test(manifest.fingerprint) ||
    typeof manifest.source_repository !== "string" ||
    !REPOSITORY.test(manifest.source_repository) ||
    typeof manifest.source_tree !== "string" ||
    !SHA1.test(manifest.source_tree) ||
    typeof manifest.build_workflow !== "string" ||
    !WORKFLOW.test(manifest.build_workflow) ||
    typeof manifest.build_commit !== "string" ||
    !SHA1.test(manifest.build_commit) ||
    typeof manifest.toolchain !== "string" ||
    !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(manifest.toolchain) ||
    typeof manifest.target !== "string" ||
    !TARGET.test(manifest.target) ||
    typeof manifest.binary !== "string" ||
    !/^[a-z0-9][a-z0-9._-]*$/.test(manifest.binary) ||
    typeof manifest.sha256 !== "string" ||
    !SHA256.test(manifest.sha256) ||
    !Number.isSafeInteger(manifest.bytes) ||
    (manifest.bytes as number) < 1 ||
    !Number.isSafeInteger(manifest.contract_schema_version) ||
    (manifest.contract_schema_version as number) < 1
  ) {
    throw new CliError("Engine artifact manifest is invalid.", 65);
  }
  if (
    manifest.binary !==
    engineAssetName(manifest.name as string, manifest.target as string)
  ) {
    throw new CliError("Engine artifact manifest is invalid.", 65);
  }
  return manifest as unknown as EngineManifest;
}

export function renderEngineManifest(manifest: EngineManifest): string {
  // Fixed key order so identical inputs produce identical bytes.
  const ordered: Record<string, unknown> = {};
  for (const key of KEYS) ordered[key] = manifest[key];
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

export function binaryDigest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * A download is accepted only when every identity field matches what this run
 * resolved locally. Nothing here is taken from the release itself.
 */
export function verifyEngineManifest(
  manifest: EngineManifest,
  expected: {
    fingerprint: string;
    sourceRepository: string;
    sourceTree: string;
    target: string;
    binary: string;
    version: string;
  }
): void {
  if (
    manifest.fingerprint !== expected.fingerprint ||
    manifest.source_repository !== expected.sourceRepository ||
    manifest.source_tree !== expected.sourceTree ||
    manifest.target !== expected.target ||
    manifest.binary !== expected.binary ||
    manifest.version !== expected.version
  ) {
    throw new CliError("Engine artifact manifest does not match the resolved build inputs.", 65);
  }
}
