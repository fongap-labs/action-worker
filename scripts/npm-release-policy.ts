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

export function authorizedNpmRepository(): string | undefined {
  const repository = npmReleaseRepository();
  const policy = JSON.parse(
    readFileSync(new URL("../policies/repository-access.json", import.meta.url), "utf8")
  ) as { grants: Record<string, string[]> };
  const grants = policy.grants[repository];
  return grants?.includes("release-source") && grants.includes("release-target")
    ? repository
    : undefined;
}

if (isMain(import.meta.url)) {
  console.log(authorizedNpmRepository() ?? "");
}
