import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { CliError, handleError, isMain } from "./runtime-command.ts";

function field(source: string, key: string): string {
  return new RegExp(`^${key}\\s*=\\s*"([^"]+)"`, "m").exec(source)?.[1] ?? "";
}

export function artifactManifest(
  cargoToml: string,
  binary: string,
  target: string,
  bytes: Uint8Array
): Record<string, unknown> {
  const name = field(cargoToml, "name");
  const version = field(cargoToml, "version");
  if (!name || !/^\d+\.\d+\.\d+$/.test(version) || bytes.length === 0) {
    throw new CliError("Rust engine artifact identity is invalid.", 65);
  }
  return {
    schema_version: 1,
    name,
    version,
    target,
    binary,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  };
}

function main(): void {
  const [binaryPath = "", cargoPath = "", target = "", outputPath = ""] = process.argv.slice(2);
  if (!binaryPath || !cargoPath || !target || !outputPath) {
    throw new CliError(
      "Usage: engine-artifact-manifest.ts <binary> <cargo-toml> <target> <output>",
      64
    );
  }
  const size = statSync(binaryPath).size;
  if (size > 512 * 1024 * 1024) throw new CliError("Rust engine binary is too large.", 65);
  const manifest = artifactManifest(
    readFileSync(cargoPath, "utf8"),
    binaryPath.split(/[\\/]/).at(-1) ?? "",
    target,
    readFileSync(binaryPath)
  );
  writeFileSync(outputPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    handleError(error);
  }
}
