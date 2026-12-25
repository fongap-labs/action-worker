import { readFileSync } from "node:fs";
import { CliError, isMain, parseJson } from "./runtime-command.ts";

export function npmReleaseRepository(): string {
  const policy = parseJson(
    readFileSync(new URL("../policies/release.json", import.meta.url), "utf8"),
    "Release policy must be valid JSON."
  ) as { npm_source_repository?: unknown };
  const repository = policy.npm_source_repository;
  if (typeof repository !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new CliError("Release policy npm_source_repository is invalid.", 77);
  }
  return repository;
}

if (isMain(import.meta.url)) {
  console.log(npmReleaseRepository());
}
