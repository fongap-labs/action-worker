import { GithubHttpError, type GithubReader, isJsonRecord } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";

// Shared metadata-only credential Environment preflight. The executable entry
// point is aw-engine verify-deploy-credential-environment; this module remains
// for callers that are not yet in the Rust engine.

type Reader = Pick<GithubReader, "get">;
const environmentPattern = /^[a-z][a-z0-9-]{0,63}$/;

/**
 * A GitHub Actions job may implicitly create a missing Environment. Fail
 * closed before any credential-bearing job starts. This preflight checks
 * metadata only and never reads Secret names or values.
 */
export async function assertExistingCredentialEnvironment(
  reader: Reader,
  repository: string,
  environment: string
): Promise<void> {
  if (repository !== "fongap-labs/action-worker" || !environmentPattern.test(environment)) {
    throw new CliError("Credential Environment preflight arguments are invalid.", 77);
  }
  let value: unknown;
  try {
    value = await reader.get(`repos/${repository}/environments/${encodeURIComponent(environment)}`);
  } catch (error) {
    throw new CliError(
      error instanceof GithubHttpError && error.status === 404
        ? `Credential Environment ${environment} does not exist; refusing implicit creation.`
        : `Credential Environment ${environment} cannot be verified; refusing deploy.`,
      77
    );
  }
  if (
    !isJsonRecord(value) ||
    value.name !== environment ||
    !Array.isArray(value.protection_rules)
  ) {
    throw new CliError("Credential Environment metadata is invalid; refusing deploy.", 65);
  }
  if (
    environment.startsWith("beta-") &&
    !value.protection_rules.some(
      (rule) =>
        isJsonRecord(rule) &&
        rule.type === "required_reviewers" &&
        Array.isArray(rule.reviewers) &&
        rule.reviewers.length > 0
    )
  ) {
    throw new CliError("Beta credential Environment requires configured reviewers.", 77);
  }
}
