import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliError, handleError, isMain } from "./runtime-command.ts";

const MANIFEST_PATH = "rust-engine/dist/manifest.json";
const CARGO_PATH = "rust-engine/Cargo.toml";

function run(command: string, args: readonly string[]): string {
  const result = spawnSync(command, [...args], { encoding: "utf8" });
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

  const buildArgs = ["build", "--release", "--manifest-path", CARGO_PATH];
  if (target) buildArgs.push("--target", target);
  run("cargo", buildArgs);

  const binaryName = process.platform === "win32" ? `${name}.exe` : name;
  const binaryPath = join("rust-engine", "target", target, "release", binaryName);
  const bytes = statSync(binaryPath).size;
  const sha256 = createHash("sha256").update(readFileSync(binaryPath)).digest("hex");
  const toolchain = run("rustc", ["--version"]);
  const resolvedTarget = target || /^host:\s*(.+)$/m.exec(run("rustc", ["-vV"]))?.[1] || "unknown";

  const manifest = [
    "{",
    `  "schema_version": 1,`,
    `  "name": "${name}",`,
    `  "version": "${version}",`,
    `  "target": "${resolvedTarget}",`,
    `  "toolchain": "${toolchain}",`,
    `  "binary": "${binaryName}",`,
    `  "sha256": "${sha256}",`,
    `  "bytes": ${bytes}`,
    "}",
    "",
  ].join("\n");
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
