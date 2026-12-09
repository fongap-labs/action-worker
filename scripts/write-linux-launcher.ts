import { writeFile } from "node:fs/promises";
import { CliError, handleError, isMain } from "./runtime-command.ts";

export async function writeLinuxLauncher(
  output: string,
  entry: string,
  dataVariable: string
): Promise<void> {
  if (
    !entry ||
    !entry.split("/").every((part) => /^[A-Za-z0-9_][A-Za-z0-9_. -]*$/.test(part)) ||
    !/^[A-Z_][A-Z0-9_]*$/.test(dataVariable)
  ) {
    throw new CliError("Invalid portable launcher entry or data environment variable.", 65);
  }
  const script = [
    "#!/bin/sh",
    "set -eu",
    'root=$(dirname -- "$(realpath -- "$0")")',
    'app="$root/App"',
    'data="$root/Data"',
    'other="$root/Other"',
    'for dir in "$app" "$data" "$other"; do',
    '  [ -d "$dir" ] && [ ! -L "$dir" ] || exit 65',
    "done",
    `entry=$(realpath -- "$app/${entry}")`,
    'case "$entry" in "$app/"*) ;; *) exit 65 ;; esac',
    '[ -f "$entry" ] && [ -x "$entry" ] || exit 65',
    `export ${dataVariable}="$data"`,
    'cd -- "$app"',
    'exec "$entry" "$@"',
    "",
  ].join("\n");
  await writeFile(output, script, { flag: "wx", mode: 0o755 });
}

async function main(): Promise<void> {
  const [output, entry, dataVariable] = process.argv.slice(2);
  if (!output || !entry || !dataVariable) {
    throw new CliError(
      "Usage: write-linux-launcher.ts <output> <relative-entry> <data-variable>",
      64
    );
  }
  await writeLinuxLauncher(output, entry, dataVariable);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
