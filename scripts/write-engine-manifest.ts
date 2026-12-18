import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliError, handleError, isMain } from "./runtime-command.ts";
import { parseToolchain } from "./engine-fingerprint.ts";
import {
  binaryDigest,
  engineAssetName,
  parseEngineManifest,
  renderEngineManifest,
  type EngineManifest,
} from "./engine-manifest.ts";

export type ManifestInput = {
  binary: string;
  target: string;
  fingerprint: string;
  sourceTree: string;
  buildCommit: string;
  sourceRepository: string;
  buildWorkflow: string;
  contractSchemaVersion: number;
  rustRoot: string;
};

/**
 * The single manifest writer for the publish workflow and the local fallback.
 * Every identity field is read from the locked checkout, never from a caller.
 */
export function buildEngineManifest(input: ManifestInput): EngineManifest {
  const bytes = readFileSync(input.binary);
  const cargo = readFileSync(join(input.rustRoot, "Cargo.toml"), "utf8");
  const name = /^name\s*=\s*"([^"]+)"/m.exec(cargo)?.[1] ?? "";
  const version = /^version\s*=\s*"([^"]+)"/m.exec(cargo)?.[1] ?? "";
  const toolchain = parseToolchain(
    readFileSync(join(input.rustRoot, "rust-toolchain.toml"), "utf8")
  );
  const manifest: EngineManifest = {
    schema_version: 1,
    name,
    version,
    fingerprint: input.fingerprint,
    source_repository: input.sourceRepository,
    source_tree: input.sourceTree,
    build_workflow: input.buildWorkflow,
    build_commit: input.buildCommit,
    toolchain: toolchain.channel,
    target: input.target,
    binary: engineAssetName(name, input.target),
    sha256: binaryDigest(bytes),
    bytes: bytes.length,
    contract_schema_version: input.contractSchemaVersion,
  };
  return parseEngineManifest(manifest);
}

function main(): void {
  const args = process.argv.slice(2);
  const options: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index] ?? "";
    if (!item.startsWith("--")) throw new CliError("Usage: write-engine-manifest.ts --key value ...", 64);
    const value = args[index + 1] ?? "";
    if (!value || value.startsWith("--")) throw new CliError(`Option ${item} requires a value.`, 64);
    options[item.slice(2)] = value;
    index += 1;
  }
  const required = [
    "binary",
    "target",
    "fingerprint",
    "source-tree",
    "build-commit",
    "source-repository",
    "build-workflow",
    "contract-schema",
    "rust-root",
    "output",
  ];
  for (const key of required) {
    if (!options[key]) throw new CliError(`Missing option: --${key}`, 64);
  }
  const manifest = buildEngineManifest({
    binary: options.binary ?? "",
    target: options.target ?? "",
    fingerprint: options.fingerprint ?? "",
    sourceTree: options["source-tree"] ?? "",
    buildCommit: options["build-commit"] ?? "",
    sourceRepository: options["source-repository"] ?? "",
    buildWorkflow: options["build-workflow"] ?? "",
    contractSchemaVersion: Number(options["contract-schema"]),
    rustRoot: options["rust-root"] ?? "",
  });
  writeFileSync(options.output ?? "", renderEngineManifest(manifest), "utf8");
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    handleError(error);
  }
}
