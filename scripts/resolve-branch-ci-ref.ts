import {
  getGithubJson,
  getGithubJsonIfExists,
  getJsonArray,
  getJsonString,
  isJsonRecord,
} from "./github-api.ts";
import {
  branchNameForRole,
  branchRoleOf,
  isDevEnabled,
  readBranchPolicy,
} from "./branch-publication-policy.ts";
import { readRepositoryPolicyText } from "./repository-policy.ts";
import { appendLines, CliError, handleError, isMain, runText } from "./runtime-command.ts";

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const shaPattern = /^[a-f0-9]{40}$/;
const requestPattern = /^[A-Za-z0-9._:-]{1,128}$/;

type RefFacts = {
  repository: string;
  branch: string;
  role: string;
  requestedSha: string;
  baseSha: string;
  isCurrent: boolean;
  shouldRun: boolean;
  isRevalidation: boolean;
  isHistorical: boolean;
};

export async function resolveBranchCiRefFacts(
  repository: string,
  requestedSha: string,
  requestedBranch: string,
  get: (path: string) => Promise<unknown>,
  options: { isRevalidation?: boolean; authorizationPolicy?: unknown } = {}
): Promise<RefFacts> {
  if (!repositoryPattern.test(repository) || !shaPattern.test(requestedSha)) {
    throw new CliError("Branch CI identity is invalid.", 64);
  }
  const policy = readBranchPolicy();
  const role = branchRoleOf(requestedBranch, policy);
  if (!role) {
    return {
      repository,
      branch: "unmanaged",
      role: "unmanaged",
      requestedSha,
      baseSha: requestedSha,
      isCurrent: false,
      shouldRun: false,
      isRevalidation: false,
      isHistorical: false,
    };
  }
  const isRevalidation = options.isRevalidation === true;
  if (isRevalidation && role !== "stable") {
    throw new CliError("Historical CI revalidation is available only for the stable branch.", 64);
  }

  const metadata = await get(`repos/${repository}`);
  if (!isJsonRecord(metadata) || getJsonString(metadata, "full_name") !== repository) {
    throw new CliError("Branch CI repository identity could not be verified.", 75);
  }
  const stableBranch = branchNameForRole("stable", policy);
  if (role === "stable" && getJsonString(metadata, "default_branch") !== stableBranch) {
    throw new CliError("Formal CI requires the repository's stable default branch.", 75);
  }
  if (role === "development" && !isDevEnabled(policy, repository, options.authorizationPolicy)) {
    return {
      repository,
      branch: requestedBranch,
      role,
      requestedSha,
      baseSha: requestedSha,
      isCurrent: false,
      shouldRun: false,
      isRevalidation: false,
      isHistorical: false,
    };
  }
  if (role === "beta" && metadata.private !== false) {
    return {
      repository,
      branch: requestedBranch,
      role,
      requestedSha,
      baseSha: requestedSha,
      isCurrent: false,
      shouldRun: false,
      isRevalidation: false,
      isHistorical: false,
    };
  }

  const ref = await getGithubJsonIfExists(
    `repos/${repository}/branches/${encodeURIComponent(requestedBranch)}`,
    get
  );
  if (!isJsonRecord(ref) || getJsonString(ref, "name") !== requestedBranch) {
    return {
      repository,
      branch: requestedBranch,
      role,
      requestedSha,
      baseSha: requestedSha,
      isCurrent: false,
      shouldRun: false,
      isRevalidation: false,
      isHistorical: false,
    };
  }
  const currentSha = getJsonString(ref.commit, "sha");
  if (!shaPattern.test(currentSha)) {
    throw new CliError("Branch CI head is invalid.", 75);
  }
  if (role !== "stable" && currentSha !== requestedSha) {
    return {
      repository,
      branch: requestedBranch,
      role,
      requestedSha,
      baseSha: requestedSha,
      isCurrent: false,
      shouldRun: false,
      isRevalidation: false,
      isHistorical: false,
    };
  }
  if (role === "stable" && currentSha !== requestedSha && !isRevalidation) {
    throw new CliError("Stable branch CI request is stale; the branch has moved.", 75);
  }

  const commit = await get(`repos/${repository}/commits/${requestedSha}`);
  const parent = getJsonArray(commit, "parents")[0];
  const parentSha = getJsonString(parent, "sha");
  const baseSha = shaPattern.test(parentSha) ? parentSha : requestedSha;
  // Development evidence is only consumed with an explicit PR or merge-group scope. A branch
  // push carries neither, so running it would only leave a pending status no verdict can clear.
  let shouldRun = role !== "development";
  if (role === "stable") {
    shouldRun = (await runText("node", ["scripts/should-run-central-ci.ts", repository, requestedSha])) === "true";
  }

  return {
    repository,
    branch: requestedBranch,
    role,
    requestedSha,
    baseSha,
    isCurrent: currentSha === requestedSha,
    shouldRun,
    isRevalidation,
    isHistorical: isRevalidation && currentSha !== requestedSha,
  };
}

async function main(): Promise<void> {
  const [repository = "", requestedSha = "", requestedBranch = ""] = process.argv.slice(2);
  const token = process.env.GH_TOKEN ?? "";
  const policyText = readRepositoryPolicyText();
  const requestId = process.env.REQUEST_ID ?? "";
  if (
    !token ||
    !policyText ||
    !requestedBranch ||
    process.env.SCHEMA_VERSION !== "1" ||
    !requestPattern.test(requestId)
  ) {
    throw new CliError("Branch CI request identity or credentials are invalid.", 64);
  }
  const facts = await resolveBranchCiRefFacts(
    repository,
    requestedSha,
    requestedBranch,
    (path) => getGithubJson(path, token),
    {
      isRevalidation: process.env.REVALIDATION === "true",
      authorizationPolicy: JSON.parse(policyText) as unknown,
    }
  );
  await appendLines(process.env.GITHUB_OUTPUT, [
    `repository=${facts.repository}`,
    "pr_number=0",
    `base_sha=${facts.baseSha}`,
    `head_sha=${facts.requestedSha}`,
    `control_ref=${facts.requestedSha}`,
    `should_run=${facts.shouldRun}`,
    `revalidation=${facts.isRevalidation}`,
    `historical=${facts.isHistorical}`,
    `target_branch=${facts.branch}`,
    `branch_role=${facts.role}`,
  ]);
  if (!facts.shouldRun) console.log(`Central CI skipped for ${facts.role} branch request.`);
  else console.log(`Central CI admitted for ${facts.role} branch request.`);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
