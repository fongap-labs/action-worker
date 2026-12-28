import { getJsonString, isJsonRecord } from "./github-api.ts";
import { parseRepositoryPolicy } from "./repository-policy.ts";
import { CliError } from "./runtime-command.ts";

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * Repository dispatch carries a wake-up hint, never an authorization grant.
 * A known policy member narrows redundant event-triggered scans; cron always
 * passes an empty hint and therefore continues a complete reconciliation.
 * Unknown members retain full-scan compatibility with newly enrolled repos.
 */
export function trustedIntakeTarget(policyValue: unknown, requested: string): string {
  if (!requested) return "";
  const [owner = "", name = ""] = requested.split("/");
  if (
    !repositoryPattern.test(requested) ||
    owner === "." ||
    owner === ".." ||
    name === "." ||
    name === ".."
  ) {
    throw new CliError("Intake wake-up repository must be owner/repository.", 64);
  }
  const policy = parseRepositoryPolicy(policyValue);
  return Object.hasOwn(policy, requested) ? requested : "";
}

/** Only a verified forward change to execution-relevant content can reopen a
 * terminal failure. Documentation and another repository's test pack do not
 * change the failed task's contract. Unknown paths remain relevant; incomplete
 * comparisons cannot authorize a replay. */
export async function hasRelevantControlChange(
  reader: { get(path: string): Promise<unknown> },
  controlRepository: string,
  previous: string,
  current: string,
  repository: string
): Promise<boolean> {
  const sha = /^[0-9a-f]{40}$/;
  if (!sha.test(previous) || !sha.test(current) || previous === current) return false;
  const result = await reader.get(`repos/${controlRepository}/compare/${previous}...${current}`);
  if (!isJsonRecord(result) || result.status !== "ahead" || !Array.isArray(result.files) ||
      result.files.length === 0 || result.files.length >= 300) return false;
  const paths: string[] = [];
  for (const file of result.files) {
    if (!isJsonRecord(file) || !getJsonString(file, "filename")) return false;
    paths.push(getJsonString(file, "filename"));
    if (file.status === "renamed") {
      if (!getJsonString(file, "previous_filename")) return false;
      paths.push(getJsonString(file, "previous_filename"));
    }
  }
  const name = repository.split("/")[1] ?? "";
  return paths.some((path) => {
    const otherPack = /^tests\/packs\/([^/]+)\//.exec(path);
    if (otherPack && otherPack[1] !== name) return false;
    if (/^(?:README\.md|CHANGELOG\.md|CONTRIBUTING\.md|docs\/)/.test(path)) return false;
    return true;
  });
}
