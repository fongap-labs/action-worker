import { readFileSync, writeFileSync } from "node:fs";
import { CliError, handleError, isMain, parseJson } from "./runtime-command.ts";

export function engineVersion(cargoToml: string): string {
  const version = /^version\s*=\s*"([^"]+)"/m.exec(cargoToml)?.[1] ?? "";
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new CliError("Rust engine version is invalid.", 65);
  }
  return version;
}

export function updatedEnginePolicy(text: string, runId: string, version: string): string {
  const value: unknown = parseJson(text, "Engine distribution policy is not valid JSON.", 65);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CliError("Engine distribution policy is invalid.", 65);
  }
  const parsed = value as Record<string, unknown>;
  if (!Number.isSafeInteger(parsed.distribution_run_id)) {
    throw new CliError("Engine distribution run id is invalid.", 65);
  }
  const id = Number(runId);
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new CliError("New engine run id is invalid.", 64);
  }
  const result = { ...parsed, distribution_run_id: id, version };
  return `${JSON.stringify(result, null, 2)}\n`;
}

function main(): void {
  const [policyPath = "", cargoPath = "", runId = ""] = process.argv.slice(2);
  if (!policyPath || !cargoPath || !runId) {
    throw new CliError("Usage: update-engine-pin.ts <policy> <cargo-toml> <run-id>", 64);
  }
  const policy = updatedEnginePolicy(
    readFileSync(policyPath, "utf8"),
    runId,
    engineVersion(readFileSync(cargoPath, "utf8"))
  );
  writeFileSync(policyPath, policy, "utf8");
  console.log(`distribution_run_id=${runId}`);
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    handleError(error);
  }
}
