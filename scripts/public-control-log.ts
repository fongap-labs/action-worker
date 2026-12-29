import { GithubHttpError, isJsonRecord } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";

/** A missing or inconsistent visibility response never authorizes public output. */
export function isVerifiedPublicRepository(metadata: unknown, repository: string): boolean {
  return (
    isJsonRecord(metadata) &&
    typeof metadata.full_name === "string" &&
    metadata.full_name.toLowerCase() === repository.toLowerCase() &&
    metadata.private === false &&
    metadata.visibility === "public"
  );
}

/** Public control logs cannot safely include raw API/CLI error bodies or paths. */
export function publicControlFailure(error: unknown): string {
  if (error instanceof GithubHttpError) {
    return `HTTP ${error.status} (${error.kind})`;
  }
  if (error instanceof CliError) {
    return `exit ${error.exitCode}`;
  }
  return "unexpected error";
}

/** Retain the original exit status and omit private data even before metadata is available. */
export function handlePublicControlError(error: unknown, operation: string): never {
  console.error(`::error::${operation} did not complete (${publicControlFailure(error)}).`);
  process.exit(error instanceof CliError ? error.exitCode : 1);
}
