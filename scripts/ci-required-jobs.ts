import { CliError, handleError, isMain } from "./runtime-command.ts";

export function requiredCiJobsPassed(
  linux: string,
  security: string,
  windows: string,
  hasWindows: string,
  fullCiRequired = "true"
): boolean {
  if (security !== "success" || !["true", "false"].includes(hasWindows)) return false;
  if (fullCiRequired === "false") {
    return linux === "skipped" && windows === "skipped";
  }
  if (fullCiRequired !== "true") return false;
  return (
    linux === "success" &&
    (hasWindows === "true"
      ? windows === "success"
      : windows === "skipped")
  );
}

function main(): void {
  const [linux = "", security = "", windows = "", hasWindows = "", fullCiRequired = ""] =
    process.argv.slice(2);
  if (process.argv.length !== 7) {
    throw new CliError(
      "Usage: ci-required-jobs.ts <linux> <security> <windows> <has-windows> <full-ci-required>",
      64
    );
  }
  if (!requiredCiJobsPassed(linux, security, windows, hasWindows, fullCiRequired)) {
    throw new CliError("::error::Required central CI jobs are missing or not successful.", 75);
  }
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    handleError(error);
  }
}
