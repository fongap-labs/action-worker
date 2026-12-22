import { readDshValidationPolicy } from "./dsh-upstream-validation.ts";
import { resolveGithubApiScope } from "./resolve-github-api-scope.ts";
import { readRepositoryPolicyText } from "./repository-policy.ts";
import {
  appendLines,
  handleError,
  isMain,
  parseJson,
} from "./runtime-command.ts";

async function main(): Promise<void> {
  const target = readDshValidationPolicy().target_repository;
  const scope = resolveGithubApiScope(
    target,
    process.env.GITHUB_REPOSITORY ?? "",
    parseJson(
      readRepositoryPolicyText(),
      "Repository policy must be valid JSON.",
      65,
    ),
    "pr",
  );
  await appendLines(process.env.GITHUB_OUTPUT, [
    `repository_name=${scope.repository_name}`,
  ]);
  console.log(`DSH target read scope validated: ${target}.`);
}

if (isMain(import.meta.url)) void main().catch(handleError);
