import { appendLines, CliError, handleError, isMain } from "./runtime-command.ts";
import { branchNameForRole, branchRoleOf, branchRoles, readBranchPolicy } from "./branch-publication-policy.ts";
import { gateContextsForRole, loadGateContract } from "./governance-gate-contract.ts";

async function main(): Promise<void> {
  const policy = readBranchPolicy();
  const [command, branch] = process.argv.slice(2);
  if (command === "--role") {
    if (!branch) throw new CliError("A branch name is required.", 64);
    const role = branchRoleOf(branch, policy) ?? "unmanaged";
    await appendLines(process.env.GITHUB_OUTPUT, [`TARGET_ROLE=${role}`]);
    return;
  }
  const contract = loadGateContract();
  const output: string[] = [];
  for (const role of branchRoles) {
    const prefix = role.toUpperCase();
    const contexts = gateContextsForRole(contract, role);
    output.push(
      `${prefix}_BRANCH=${branchNameForRole(role, policy)}`,
      `${prefix}_PR_GOVERNANCE=${contexts.pr_governance}`,
      `${prefix}_CI_EVIDENCE=${contexts.ci_evidence}`,
      `${prefix}_MERGE_GATE=${contexts.merge_validation}`
    );
  }
  output.push(`MANAGED_BRANCHES=${JSON.stringify(branchRoles.map((role) => branchNameForRole(role, policy)))}`);
  await appendLines(process.env.GITHUB_OUTPUT, output);
}

if (isMain(import.meta.url)) main().catch(handleError);
