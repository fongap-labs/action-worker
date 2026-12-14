import { isJsonRecord } from "./github-api.ts";
import { branchRoleOf, branchNameForRole } from "./branch-publication-policy.ts";
import { readRepositoryPolicyText, validateRepositoryCapability } from "./repository-policy.ts";
import { appendLines, CliError, handleError, isMain, parseJson } from "./runtime-command.ts";

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const requestPattern = /^[A-Za-z0-9._:-]+$/;
const shaPattern = /^[0-9a-f]{40}$/;

export function validatePayload(
  value: unknown,
  canAllowDevCi = false,
  canAllowNextCi = false
): void {
  if (!isJsonRecord(value)) {
    throw new CliError("::error::PR dispatch payload does not match contracts/pr-task.json.", 64);
  }
  const keys = Object.keys(value).sort();
  const required = ["pr_number", "repository", "request_id", "schema_version"];
  const allowed = [...required, "head_sha", ...(canAllowDevCi ? ["target_branch"] : [])].sort();
  const targetBranch = typeof value.target_branch === "string" ? value.target_branch : "";
  const targetRole = branchRoleOf(targetBranch);
  const isValid =
    required.every((key) => keys.includes(key)) &&
    keys.every((key) => allowed.includes(key)) &&
    value.schema_version === "1" &&
    (value.target_branch === undefined ||
      (canAllowDevCi &&
        (targetRole === "stable" ||
          targetRole === "development" ||
          (canAllowNextCi && targetRole === "beta")) &&
        typeof value.head_sha === "string")) &&
    typeof value.request_id === "string" &&
    value.request_id.length >= 1 &&
    value.request_id.length <= 128 &&
    requestPattern.test(value.request_id) &&
    typeof value.repository === "string" &&
    repositoryPattern.test(value.repository) &&
    typeof value.pr_number === "number" &&
    Number.isInteger(value.pr_number) &&
    value.pr_number >= 1 &&
    (value.head_sha === undefined ||
      (typeof value.head_sha === "string" && shaPattern.test(value.head_sha)));
  if (!isValid) {
    throw new CliError("::error::PR dispatch payload does not match contracts/pr-task.json.", 64);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const canAllowDevCi =
    args.length === 2 && ["--central-ci", "--pr-governance"].includes(args[1] ?? "");
  if (args.length !== 1 && !canAllowDevCi) {
    throw new CliError("Usage: validate-pr-payload.ts <payload-json>", 64);
  }
  const value = parseJson(
    args[0] ?? "",
    "::error::PR dispatch payload does not match contracts/pr-task.json.",
    64
  );
  validatePayload(
    value,
    canAllowDevCi,
    args[1] === "--central-ci" || args[1] === "--pr-governance"
  );
  const payload = value as Record<string, unknown>;
  const repositoryPolicy = readRepositoryPolicyText();
  if (!repositoryPolicy) {
    throw new CliError("::error::Missing Repository Variable: AW_REPOSITORY_POLICY.", 65);
  }
  validateRepositoryCapability(
    String(payload.repository),
    parseJson(repositoryPolicy, "::error::AW_REPOSITORY_POLICY must be valid JSON.", 65),
    "pr"
  );
  const targetBranch = String(payload.target_branch ?? branchNameForRole("stable"));
  const targetRole = branchRoleOf(targetBranch);
  await appendLines(process.env.GITHUB_OUTPUT, [
    `repository=${String(payload.repository)}`,
    `pr_number=${String(payload.pr_number)}`,
    `request_id=${String(payload.request_id)}`,
    ...(canAllowDevCi ? [`target_branch=${targetBranch}`, `target_role=${targetRole ?? "unmanaged"}`] : []),
  ]);
  console.log("PR dispatch payload validated.");
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
