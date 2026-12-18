import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliError, handleError, isMain } from "./runtime-command.ts";

const MANIFEST_PATH = "rust-engine/dist/manifest.json";
const CARGO_PATH = "rust-engine/Cargo.toml";

type RustBuildManifest = {
  name: string;
  version: string;
  sourceSha: string;
  isSourceDirty: boolean;
  target: string;
  toolchain: string;
  binary: string;
  sha256: string;
  bytes: number;
};

export function renderBuildManifest(value: RustBuildManifest): string {
  return [
    "{",
    `  "schema_version": 1,`,
    `  "source_sha": "${value.sourceSha}",`,
    `  "source_dirty": ${value.isSourceDirty},`,
    `  "name": "${value.name}",`,
    `  "version": "${value.version}",`,
    `  "target": "${value.target}",`,
    `  "toolchain": "${value.toolchain}",`,
    `  "binary": "${value.binary}",`,
    `  "sha256": "${value.sha256}",`,
    `  "bytes": ${value.bytes}`,
    "}",
    "",
  ].join("\n");
}

function run(command: string, args: readonly string[], cwd?: string): string {
  const result = spawnSync(command, [...args], { encoding: "utf8", cwd });
  if (result.error || result.status !== 0) {
    throw new CliError(
      `${command} failed: ${(result.stderr ?? result.error?.message ?? "").trim()}`,
      65
    );
  }
  return result.stdout.trim();
}

function packageName(source: string): string {
  return /^name\s*=\s*"([^"]+)"/m.exec(source)?.[1] ?? "";
}

function packageVersion(source: string): string {
  return /^version\s*=\s*"([^"]+)"/m.exec(source)?.[1] ?? "";
}

function main(): void {
  const target = process.argv[2] ?? "";
  const source = readFileSync(CARGO_PATH, "utf8");
  const name = packageName(source);
  const version = packageVersion(source);
  if (!name || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new CliError("Rust package identity is invalid.", 65);
  }

  const buildArgs = ["build", "--locked", "--release"];
  if (target) buildArgs.push("--target", target);
  // Run inside rust-engine so rustup selects the pinned rust-toolchain.toml.
  run("cargo", buildArgs, "rust-engine");

  const sourceSha = run("git", ["rev-parse", "HEAD"]);
  if (!/^[0-9a-f]{40}$/.test(sourceSha)) {
    throw new CliError("Rust build source SHA is invalid.", 65);
  }
  const isSourceDirty = run("git", ["status", "--porcelain", "--untracked-files=all"]) !== "";
  const binaryName = process.platform === "win32" ? `${name}.exe` : name;
  const binaryPath = join("rust-engine", "target", target, "release", binaryName);
  const bytes = statSync(binaryPath).size;
  const sha256 = createHash("sha256").update(readFileSync(binaryPath)).digest("hex");
  const toolchain = run("rustc", ["--version"]);
  const resolvedTarget = target || /^host:\s*(.+)$/m.exec(run("rustc", ["-vV"]))?.[1] || "unknown";

  const manifest = renderBuildManifest({
    name,
    version,
    sourceSha,
    isSourceDirty,
    target: resolvedTarget,
    toolchain,
    binary: binaryName,
    sha256,
    bytes,
  });
  mkdirSync("rust-engine/dist", { recursive: true });
  writeFileSync(MANIFEST_PATH, manifest, "utf8");
  console.log(`${name} ${version} ${resolvedTarget} sha256=${sha256}`);
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    handleError(error);
  }
}
