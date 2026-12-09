import { resolvePackagingNames } from "./release-packaging-target.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";

export function packagingNameEnvironment(target: unknown): string {
  const names = resolvePackagingNames(target);
  return Object.entries(names)
    .map(([key, value]) => `AW_PACKAGE_${key.toUpperCase()}=${value}`)
    .join("\n");
}

async function main(): Promise<void> {
  const target = process.argv[2];
  if (!target) {
    throw new CliError("A packaging target is required.", 64);
  }
  process.stdout.write(`${packagingNameEnvironment(JSON.parse(target))}\n`);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
