import { lstat, mkdir, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256File } from "./lib/stream-file-hash.ts";
import { parsePackagingTarget, resolvePackagingNames } from "./release-packaging-target.ts";
import { CliError, handleError, isMain, parseJson, runCommand } from "./runtime-command.ts";

type VerificationOptions = {
  mode?: "native" | "structural";
  reportPath?: string;
  buildId?: string;
};

export async function verifyPackagingAsset(
  target: unknown,
  path: string,
  options: VerificationOptions = {}
): Promise<void> {
  const packaging = parsePackagingTarget(target);
  const { format } = packaging;
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size === 0) {
    throw new CliError("Expected a nonempty regular release asset.", 66);
  }
  if (!path.toLowerCase().endsWith(`.${format.toLowerCase()}`)) {
    throw new CliError("Release asset extension does not match its packaging target.", 66);
  }
  const names = packaging.product ? resolvePackagingNames(packaging) : {};
  const python = process.platform === "win32" ? "py" : "python3";
  const verifier = fileURLToPath(new URL("./verify-packaging-asset.py", import.meta.url));
  const pythonArgs = process.platform === "win32" ? ["-3"] : [];
  const output = await runCommand(
    python,
    [
      ...pythonArgs,
      verifier,
      JSON.stringify(packaging),
      JSON.stringify(names),
      path,
      options.mode ?? "native",
    ],
    { timeoutMs: 300_000, maxBuffer: 1024 * 1024 }
  );
  const result = parseJson(
    output.toString("utf8"),
    "Packaging verifier returned invalid output.",
    66
  );
  const verification = result as Record<string, unknown>;
  if (
    !result ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    verification.format !== format ||
    typeof verification.signature !== "string"
  ) {
    throw new CliError("Packaging verifier returned a mismatched result.", 66);
  }
  if (options.reportPath) {
    if (!options.buildId || options.mode !== "native") {
      throw new CliError("Native verification reports require a build identity.", 65);
    }
    await mkdir(dirname(options.reportPath), { recursive: true });
    await writeFile(
      options.reportPath,
      `${JSON.stringify(
        {
          schema_version: 1,
          build_id: options.buildId,
          target: packaging,
          asset_name: basename(path),
          sha256: await sha256File(path),
          status: "verified",
          mode: "native",
          signature: verification.signature,
        },
        null,
        2
      )}\n`,
      "utf8"
    );
  }
}

async function main(): Promise<void> {
  const [targetText, path, mode = "native", reportPath, buildId] = process.argv.slice(2);
  if (!targetText || !path || !["native", "structural"].includes(mode)) {
    throw new CliError(
      "Usage: verify-packaging-asset.ts <target-json> <asset> [native|structural] [report] [build-id]",
      64
    );
  }
  await verifyPackagingAsset(
    parseJson(targetText, "Packaging target must be valid JSON.", 65),
    path,
    {
      mode: mode as "native" | "structural",
      ...(reportPath ? { reportPath } : {}),
      ...(buildId ? { buildId } : {}),
    }
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
