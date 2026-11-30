import { GithubHttpError, GithubReader, isJsonRecord } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";

/** An unreadable protection rule is an infrastructure error, not an unauthorized write. */
export class ProtectionReadError extends CliError {
  constructor(message: string) {
    super(message, 77);
  }
}

/** Keep the existing admin-ops credential out of inherited subprocess environments. */
export function takeProtectionReadToken(): string {
  const token = process.env.AW_PROTECTION_READ_TOKEN ?? "";
  delete process.env.AW_PROTECTION_READ_TOKEN;
  return token;
}

/** Scope admin-ops reads to exact ruleset GETs and private transfer settings. */
export function withProtectionReads(
  reader: GithubReader,
  token: string,
  repositories: readonly string[],
  isTransfer = false
): GithubReader {
  const allowed = new Set(repositories);
  const privileged = new GithubReader(reader.apiUrl, token);
  const ordinary = reader.get.bind(reader);
  reader.get = async (path) => {
    const [pathname, query] = path.split("?");
    const rules = /^repos\/([^/]+\/[^/]+)\/rulesets(?:\/([1-9][0-9]*))?$/.exec(pathname ?? "");
    if (!rules) {
      const result = await ordinary(path);
      if (
        !isTransfer ||
        !path.startsWith("repos/") ||
        !allowed.has(path.slice("repos/".length)) ||
        !isJsonRecord(result) ||
        result.private !== true ||
        result.full_name !== path.slice("repos/".length) ||
        typeof result.delete_branch_on_merge === "boolean"
      ) {
        return result;
      }
      if (!token) {
        throw new ProtectionReadError("Missing admin-ops transfer settings read credential.");
      }
      const settings = await privileged.get(path);
      if (
        !isJsonRecord(settings) ||
        settings.full_name !== result.full_name ||
        settings.private !== true ||
        typeof settings.delete_branch_on_merge !== "boolean"
      ) {
        throw new ProtectionReadError(
          "GitHub did not disclose the private transfer deletion setting."
        );
      }
      return { ...result, delete_branch_on_merge: settings.delete_branch_on_merge };
    }
    const expected = rules[2] ? "includes_parents=false" : "includes_parents=false&per_page=100";
    if (query !== expected || path !== `${pathname}?${expected}`) {
      throw new ProtectionReadError("Protection read query is not authorized.");
    }
    if (!allowed.has(rules[1] ?? "")) {
      throw new ProtectionReadError("Protection read is outside the approved repository scope.");
    }
    if (!token) {
      throw new ProtectionReadError("Missing admin-ops protection read credential.");
    }
    let result: unknown;
    try {
      result = await privileged.get(path);
    } catch (error) {
      // Preserve the exact platform capability verdict; never translate generic 403s to it.
      if (error instanceof GithubHttpError && error.kind === "plan-restriction") throw error;
      if (
        error instanceof GithubHttpError &&
        (error.status === 404 || error.kind === "permission")
      ) {
        throw new ProtectionReadError(
          `Cannot read managed ruleset ${rules[2] ? "detail" : "list"} (HTTP ${error.status}); verify admin-ops repository access and Administration write.`
        );
      }
      throw error;
    }
    if (rules?.[2] && (!isJsonRecord(result) || !Array.isArray(result.bypass_actors))) {
      throw new ProtectionReadError(
        "GitHub did not disclose bypass_actors; protection cannot be verified."
      );
    }
    return result;
  };
  return reader;
}
