import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliError, handleError, isMain, parseJson } from "./runtime-command.ts";

type Artifact = { id: number; name: string; archive_download_url: string };

export function selectArtifact(artifacts: readonly Artifact[], target: string): Artifact {
  const name = `rust-engine-${target}`;
  const matches = artifacts.filter((artifact) => artifact.name === name);
  if (matches.length !== 1 || !Number.isSafeInteger(matches[0]?.id)) {
    throw new CliError(`Trusted engine artifact is missing or ambiguous: ${name}.`, 65);
  }
  return matches[0]!;
}

export function verifyDigest(bytes: Uint8Array, manifest: unknown): void {
  if (typeof manifest !== "object" || manifest === null) {
    throw new CliError("Engine artifact manifest is invalid.", 65);
  }
  const value = manifest as Record<string, unknown>;
  if (
    value.name !== "aw-engine" ||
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

function run(command: string, args: readonly string[]): string {
  return execFileSync(command, [...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function main(): void {
  const [target = "", outputDir = "", runIdText = ""] = process.argv.slice(2);
  if (!target || !outputDir) {
    throw new CliError("Usage: fetch-engine-artifact.ts <target> <output-dir> [run-id]", 64);
  }
  const repository = process.env.AW_VALIDATED_REPOSITORY ?? "fongap-labs/action-worker";
  const workflow = "packaging-native-integration.yml";
  const runId =
    runIdText ||
    JSON.parse(
      run("gh", [
        "api",
        `repos/${repository}/actions/workflows/${workflow}/runs`,
        "-f",
        "status=success",
        "-f",
        "branch=main",
        "-f",
        "per_page=1",
        "--jq",
        ".workflow_runs[0].id",
      ])
    );
  const artifacts: unknown = parseJson(
    run("gh", ["api", `repos/${repository}/actions/runs/${runId}/artifacts`]),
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
  const artifact = selectArtifact(artifacts.artifacts as Artifact[], target);
  mkdirSync(outputDir, { recursive: true });
  const archive = join(outputDir, `${artifact.name}.zip`);
  execFileSync("gh", [
    "api",
    artifact.archive_download_url,
    "-H",
    "Accept: application/zip",
    "-o",
    archive,
  ]);
  const extracted = join(outputDir, artifact.name);
  mkdirSync(extracted, { recursive: true });
  run("python", ["-m", "zipfile", "-e", archive, extracted]);

  const files = readdirSync(extracted);
  const manifestName = files.find((name) => name === "manifest.json");
  const binaryName = files.find((name) => name.startsWith("aw-engine"));
  if (!manifestName || !binaryName) throw new CliError("Artifact contents are incomplete.", 65);
  const binary = join(extracted, binaryName);
  verifyDigest(
    readFileSync(binary),
    parseJson(
      readFileSync(join(extracted, manifestName), "utf8"),
      "Manifest is not valid JSON.",
      65
    )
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
