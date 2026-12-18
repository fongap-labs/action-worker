import { readFileSync } from "node:fs";
import {
  findDefaultBranch,
  governedBranches,
  readBranchPolicy,
  repositoryBranches,
} from "./branch-publication-policy.ts";
import { CliError } from "./runtime-command.ts";

// These keys describe proof roles, not human-readable GitHub status names.
export const gateRoles = ["pr_governance", "ci_evidence", "merge_validation"] as const;
export type GateRole = (typeof gateRoles)[number];
export const workflowTrustRoles = [
  "ci_evidence",
  "ci_failure",
  "pr_governance",
  "main_write_guard",
] as const;
export type WorkflowTrustRole = (typeof workflowTrustRoles)[number];

export type BranchGateContexts = Record<GateRole, string>;

export type GateContract = {
  schema_version: 2;
  branch_status_contexts: Record<string, Record<string, BranchGateContexts>>;
  trusted_workflows: Record<WorkflowTrustRole, readonly string[]>;
  advisory: { merge_blocked_label: string };
};

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const branchPattern = /^[A-Za-z0-9._-]+$/;

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CliError(`Invalid gate contract: ${field} must be an object.`, 65);
  }
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], field: string): void {
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    throw new CliError(`Invalid gate contract: ${field} has missing or unsupported keys.`, 65);
  }
}

function hasControlCharacters(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function nonemptyString(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    value.trim() !== value ||
    value.length === 0 ||
    value.length > 100 ||
    hasControlCharacters(value)
  ) {
    throw new CliError(`Invalid gate contract: ${field} must be a nonempty safe string.`, 65);
  }
  return value;
}

export function parseGateContract(raw: unknown, policy?: unknown): GateContract {
  const root = object(raw, "root");
  exactKeys(
    root,
    ["schema_version", "branch_status_contexts", "trusted_workflows", "advisory"],
    "root"
  );
  if (root.schema_version !== 2) {
    throw new CliError("Invalid gate contract schema version.", 65);
  }

  const declaredContexts = object(root.branch_status_contexts, "branch_status_contexts");
  const branchPolicy = policy ?? readBranchPolicy();
  const parsedContexts: Record<string, Record<string, BranchGateContexts>> = {};
  for (const [repository, branches] of Object.entries(declaredContexts)) {
    if (!repositoryPattern.test(repository)) {
      throw new CliError(`Invalid gate contract: repository ${repository}.`, 65);
    }
    const declaredBranches = object(branches, `branch_status_contexts.${repository}`);
    const governed = repositoryBranches(repository, branchPolicy);
    if (governed.length === 0) {
      throw new CliError(`Invalid gate contract: undeclared repository ${repository}.`, 65);
    }
    exactKeys(
      declaredBranches,
      governed.map((record) => record.branch),
      `branch_status_contexts.${repository}`
    );
    const seen = new Set<string>();
    const repositoryContexts: Record<string, BranchGateContexts> = {};
    for (const branch of Object.keys(declaredBranches)) {
      if (!branchPattern.test(branch)) {
        throw new CliError(`Invalid gate contract: branch ${repository}.${branch}.`, 65);
      }
      const entry = object(
        declaredBranches[branch],
        `branch_status_contexts.${repository}.${branch}`
      );
      exactKeys(entry, gateRoles, `branch_status_contexts.${repository}.${branch}`);
      const mapped = {} as BranchGateContexts;
      for (const gateRole of gateRoles) {
        const context = nonemptyString(
          entry[gateRole],
          `branch_status_contexts.${repository}.${branch}.${gateRole}`
        );
        if (seen.has(context.toLowerCase())) {
          throw new CliError("Invalid gate contract: status contexts must be unique.", 65);
        }
        seen.add(context.toLowerCase());
        mapped[gateRole] = context;
      }
      repositoryContexts[branch] = mapped;
    }
    parsedContexts[repository] = repositoryContexts;
  }
  const everyGovernedRepository = new Set(
    governedBranches(branchPolicy).map((record) => record.repository)
  );
  for (const repository of everyGovernedRepository) {
    if (!Object.hasOwn(parsedContexts, repository)) {
      throw new CliError(
        `Invalid gate contract: branch_status_contexts.${repository} is missing.`,
        65
      );
    }
  }

  const declaredWorkflows = object(root.trusted_workflows, "trusted_workflows");
  exactKeys(declaredWorkflows, workflowTrustRoles, "trusted_workflows");
  const workflows = {} as Record<WorkflowTrustRole, readonly string[]>;
  for (const role of workflowTrustRoles) {
    const candidate = declaredWorkflows[role];
    if (!Array.isArray(candidate) || candidate.length === 0) {
      throw new CliError(`Invalid gate contract: trusted_workflows.${role} must be nonempty.`, 65);
    }
    const paths = candidate.map((value: unknown) =>
      nonemptyString(value, `trusted_workflows.${role}`)
    );
    if (
      paths.some((path: string) => !/^\.github\/workflows\/[a-zA-Z0-9_.-]+\.ya?ml$/.test(path)) ||
      new Set(paths).size !== paths.length
    ) {
      throw new CliError(
        `Invalid gate contract: untrusted or duplicate workflow path for ${role}.`,
        65
      );
    }
    workflows[role] = paths;
  }

  const declaredAdvisory = object(root.advisory, "advisory");
  exactKeys(declaredAdvisory, ["merge_blocked_label"], "advisory");
  const mergeBlockedLabel = nonemptyString(
    declaredAdvisory.merge_blocked_label,
    "advisory.merge_blocked_label"
  );
  if (!/^[a-z0-9][a-z0-9-]*$/.test(mergeBlockedLabel)) {
    throw new CliError("Invalid gate contract: merge-blocked label is malformed.", 65);
  }
  return {
    schema_version: 2,
    branch_status_contexts: parsedContexts,
    trusted_workflows: workflows,
    advisory: { merge_blocked_label: mergeBlockedLabel },
  };
}

// The caller must use its trusted checkout of the control repository.
// Never fetch a policy from a target PR branch or discover trusted publishers from a PR payload.
export function loadGateContract(policy?: unknown): GateContract {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      readFileSync(new URL("../policies/gate-contract.json", import.meta.url), "utf8")
    );
  } catch {
    throw new CliError("Gate contract is unavailable or malformed.", 65);
  }
  return parseGateContract(parsed, policy);
}

export function findGateContextsForBranch(
  contract: GateContract,
  repository: string,
  branch: string
): BranchGateContexts | undefined {
  return contract.branch_status_contexts[repository]?.[branch];
}

export function gateContextsForBranch(
  contract: GateContract,
  repository: string,
  branch: string
): BranchGateContexts {
  const contexts = findGateContextsForBranch(contract, repository, branch);
  if (!contexts) throw new CliError("Invalid gate target branch.", 65);
  return contexts;
}

/**
 * The gate contexts of a repository's default branch. A repository without a
 * governed branch record is not a managed target; it keeps the control plane's
 * default record (or, when neither is governed, the contract's first declared
 * record) so legacy grants behave exactly as before.
 */
export function defaultBranchGateContexts(
  contract: GateContract,
  repository: string,
  controlRepository: string
): BranchGateContexts {
  const branch = findDefaultBranch(repository);
  const target = branch ? findGateContextsForBranch(contract, repository, branch) : undefined;
  if (target) return target;
  const controlBranch = findDefaultBranch(controlRepository);
  const control = controlBranch
    ? findGateContextsForBranch(contract, controlRepository, controlBranch)
    : undefined;
  if (control) return control;
  const first = Object.values(contract.branch_status_contexts).flatMap((branches) =>
    Object.values(branches)
  )[0];
  if (!first) throw new CliError("Invalid gate contract: no branch records.", 65);
  return first;
}

/** The CI evidence context of a repository's default branch. */
export function defaultBranchCiContext(
  contract: GateContract,
  repository: string,
  controlRepository: string
): string {
  return defaultBranchGateContexts(contract, repository, controlRepository).ci_evidence;
}

export function requiredGateContexts(
  contract: GateContract,
  repository: string,
  branch: string
): readonly string[] {
  const contexts = gateContextsForBranch(contract, repository, branch);
  return gateRoles.map((role) => contexts[role]);
}
