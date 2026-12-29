import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  findDefaultBranch,
  isDefaultWorkflowRef,
} from "./branch-publication-policy.ts";
import { GithubReader, isGithubMissing, isJsonRecord } from "./github-api.ts";
import { gateContextsForBranch, loadGateContract, type GateContract } from "./governance-gate-contract.ts";
import { readRepositoryPolicyContext } from "./repository-policy.ts";
import { CliError, isMain } from "./runtime-command.ts";

export type InventoryRepo = {
  full_name: string;
  private: boolean;
  archived: boolean;
  disabled?: boolean;
  default_branch?: string;
};

type AccessPolicy = {
  organization: string;
  excluded_repositories: string[];
  grants: Record<string, string[]>;
};

export type CoverageSummary = {
  schema_version: 1;
  scope: "installed-repositories-only";
  inventory_count: number;
  public_count: number;
  private_count: number;
  archived_count: number;
  excluded_count: number;
  missing_policy_count: number;
  missing_bridge_count: number;
  protected_polling_count: number;
  controller_count: number;
  unverified_count: number;
  complete: boolean;
  privacy_enforcement_verified: false;
};

export function summarizeCoverage(
  inventory: readonly InventoryRepo[],
  policy: AccessPolicy,
  bridges: ReadonlyMap<string, "present" | "absent" | "protected-polling" | "unknown">,
  controllerRepository: string
): CoverageSummary {
  if (
    !policy.organization ||
    !Array.isArray(policy.excluded_repositories) ||
    !policy.grants ||
    typeof policy.grants !== "object"
  ) {
    throw new CliError("Security coverage policy is invalid.", 65);
  }
  const names = new Set<string>();
  const summary: CoverageSummary = {
    schema_version: 1,
    scope: "installed-repositories-only",
    inventory_count: inventory.length,
    public_count: 0,
    private_count: 0,
    archived_count: 0,
    excluded_count: 0,
    missing_policy_count: 0,
    missing_bridge_count: 0,
    protected_polling_count: 0,
    controller_count: 0,
    unverified_count: 0,
    complete: false,
    privacy_enforcement_verified: false,
  };
  for (const repository of inventory) {
    if (
      typeof repository.full_name !== "string" ||
      !repository.full_name.startsWith(`${policy.organization}/`) ||
      names.has(repository.full_name) ||
      typeof repository.private !== "boolean" ||
      typeof repository.archived !== "boolean"
    ) {
      throw new CliError("Security inventory identity is invalid.", 65);
    }
    names.add(repository.full_name);
    if (repository.private) summary.private_count++;
    else summary.public_count++;
    if (repository.archived || repository.disabled) {
      summary.archived_count++;
      continue;
    }
    if (policy.excluded_repositories.includes(repository.full_name)) {
      summary.excluded_count++;
      continue;
    }
    const grants = policy.grants[repository.full_name];
    if (!Array.isArray(grants) || !grants.includes("pr")) {
      summary.missing_policy_count++;
      continue;
    }
    // The controller checks its own pushes and PRs without a cross-repository bridge.
    if (repository.full_name === controllerRepository) {
      summary.controller_count++;
      continue;
    }
    const status = bridges.get(repository.full_name);
    if (status === "absent") summary.missing_bridge_count++;
    else if (status === "protected-polling") summary.protected_polling_count++;
    else if (status !== "present") summary.unverified_count++;
  }
  summary.complete =
    summary.excluded_count === 0 &&
    summary.missing_policy_count === 0 &&
    summary.missing_bridge_count === 0 &&
    summary.protected_polling_count === 0 &&
    summary.unverified_count === 0;
  return summary;
}

// Presence is not evidence that a bridge uses the current notification contract.
// This is a read-only consistency observation, separate from enforcement and
// from availability of a polling fallback. A nonmatching blob is a review
// candidate, not proof that the bridge is malicious or broken.
export type BridgeContractObservation = "exact" | "different" | "absent" | "unknown";

// Git object identifier, not a cryptographic authorization or signature.
export function bridgeBlobSha(bytes: Uint8Array): string {
  return createHash("sha1")
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest("hex");
}

export function observeBridgeContract(
  value: unknown,
  expectedSha: string
): BridgeContractObservation {
  if (
    !/^[a-f0-9]{40}$/.test(expectedSha) ||
    !isJsonRecord(value) ||
    value.type !== "file" ||
    typeof value.sha !== "string" ||
    !/^[a-f0-9]{40}$/.test(value.sha)
  ) {
    return "unknown";
  }
  return value.sha === expectedSha ? "exact" : "different";
}

export function summarizeContractConsistency(
  inventory: readonly InventoryRepo[],
  policy: AccessPolicy,
  observations: ReadonlyMap<string, BridgeContractObservation>,
  controllerRepository: string,
  branchPolicy: unknown
) {
  const summary = {
    status: "MATCHED" as "MATCHED" | "REVIEW_REQUIRED" | "UNVERIFIED",
    managed_missing_from_inventory: Object.keys(policy.grants).filter(
      (name) => policy.grants[name]?.includes("pr") &&
        !policy.excluded_repositories.includes(name) &&
        !inventory.some((item) => item.full_name === name)
    ).length,
    default_branch_matched: 0,
    default_branch_drift: 0,
    default_branch_unverified: 0,
    bridge_exact: 0,
    bridge_public_drift: 0,
    bridge_private_drift: 0,
    bridge_absent: 0,
    bridge_unverified: 0,
    runtime_delivery_verified: false,
  };
  for (const item of inventory) {
    if (
      item.archived ||
      item.disabled ||
      policy.excluded_repositories.includes(item.full_name) ||
      !policy.grants[item.full_name]?.includes("pr")
    ) {
      continue;
    }
    const expected = findDefaultBranch(item.full_name, branchPolicy);
    if (!expected || !item.default_branch) summary.default_branch_unverified++;
    else if (expected === item.default_branch) summary.default_branch_matched++;
    else summary.default_branch_drift++;

    if (item.full_name === controllerRepository) continue;
    switch (observations.get(item.full_name)) {
      case "exact":
        summary.bridge_exact++;
        break;
      case "different":
        if (item.private) summary.bridge_private_drift++;
        else summary.bridge_public_drift++;
        break;
      case "absent":
        summary.bridge_absent++;
        break;
      default:
        summary.bridge_unverified++;
    }
  }
  if (
    summary.default_branch_drift ||
    summary.bridge_public_drift ||
    summary.bridge_private_drift ||
    summary.bridge_absent
  ) {
    summary.status = "REVIEW_REQUIRED";
  } else if (summary.managed_missing_from_inventory || summary.default_branch_unverified || summary.bridge_unverified) {
    summary.status = "UNVERIFIED";
  }
  return summary;
}

type InventoryResponse = { total_count?: unknown; repositories?: unknown };

export async function readInstallationInventory(
  reader: Pick<GithubReader, "get">
): Promise<InventoryRepo[]> {
  const inventory: InventoryRepo[] = [];
  let total = -1;
  for (let page = 1; page <= 100; page++) {
    const response = (await reader.get(
      `installation/repositories?per_page=100&page=${page}`
    )) as InventoryResponse;
    if (
      !isJsonRecord(response) ||
      !Number.isSafeInteger(response.total_count) ||
      !Array.isArray(response.repositories)
    ) {
      throw new CliError("Security inventory page is invalid.", 65);
    }
    if (total < 0) total = response.total_count as number;
    if (response.total_count !== total || response.repositories.length > 100) {
      throw new CliError("Security inventory changed during pagination.", 77);
    }
    for (const item of response.repositories) {
      if (
        !isJsonRecord(item) ||
        typeof item.full_name !== "string" ||
        typeof item.private !== "boolean" ||
        typeof item.archived !== "boolean"
      ) {
        throw new CliError("Security inventory item is invalid.", 65);
      }
      inventory.push({
        full_name: item.full_name,
        private: item.private,
        archived: item.archived,
        disabled: item.disabled === true,
        default_branch: typeof item.default_branch === "string" ? item.default_branch : undefined,
      });
    }
    if (inventory.length === total) return inventory;
    if (inventory.length > total || response.repositories.length === 0) {
      throw new CliError("Security inventory is incomplete.", 77);
    }
  }
  throw new CliError("Security inventory exceeds pagination limits.", 77);
}

/**
 * A repository without an event bridge may still be protected by an active
 * required check while periodic Intake provides the verdict. Report this as
 * polling-only, not as verified real-time security enforcement.
 */
export function hasProtectedStableGate(
  value: unknown,
  context: string,
  repository: string,
  integrationId: number
): boolean {
  const stableBranch = findDefaultBranch(repository) ?? "";
  if (!stableBranch) return false;
  if (!isJsonRecord(value) || value.target !== "branch" || value.enforcement !== "active") {
    return false;
  }
  if (!Array.isArray(value.bypass_actors) || value.bypass_actors.length > 0) return false;
  if (!isJsonRecord(value.conditions) || !isJsonRecord(value.conditions.ref_name)) return false;
  const include = value.conditions.ref_name.include;
  const exclude = value.conditions.ref_name.exclude;
  if (!Array.isArray(include) || !include.includes(`refs/heads/${stableBranch}`) ||
      !Array.isArray(exclude) || exclude.length !== 0) return false;
  if (!Array.isArray(value.rules)) return false;
  const hasQueue = value.rules.some(
    (rule) => isJsonRecord(rule) && rule.type === "merge_queue"
  );
  return value.rules.some((rule) => {
    if (!isJsonRecord(rule) || rule.type !== "required_status_checks") return false;
    if (!isJsonRecord(rule.parameters)) return false;
    if (rule.parameters.strict_required_status_checks_policy !== !hasQueue) return false;
    const checks = rule.parameters.required_status_checks;
    return (
      Array.isArray(checks) &&
      checks.some((check) => isJsonRecord(check) && check.context === context && check.integration_id === integrationId)
    );
  });
}

function requiredCheckIntegration(repository: string, value: Record<string, unknown>): number {
  const branch = findDefaultBranch(repository, value) ?? "";
  const repositories = isJsonRecord(value.repositories) ? value.repositories : undefined;
  const repositoryPolicy = repositories ? repositories[repository] : undefined;
  const branches = isJsonRecord(repositoryPolicy)
    ? repositoryPolicy.governed_branches
    : undefined;
  const branchPolicy = isJsonRecord(branches) && branch ? branches[branch] : undefined;
  const ruleset = isJsonRecord(branchPolicy) ? branchPolicy.ruleset : undefined;
  const templateName = isJsonRecord(ruleset) ? ruleset.template : undefined;
  const templates = isJsonRecord(value.branch_ruleset_templates)
    ? value.branch_ruleset_templates
    : undefined;
  const template =
    templates && typeof templateName === "string" ? templates[templateName] : undefined;
  if (!isJsonRecord(template) || !Array.isArray(template.rules)) {
    throw new CliError("Stable branch ruleset policy is unavailable.", 65);
  }
  const status = template.rules.find((x) => isJsonRecord(x) && x.type === "required_status_checks");
  if (!isJsonRecord(status) || !isJsonRecord(status.parameters)) {
    throw new CliError("Stable status rule is unavailable.", 65);
  }
  const checks = status.parameters.required_status_checks;
  const integration = Array.isArray(checks) && checks.length === 1 && isJsonRecord(checks[0])
    ? checks[0].integration_id : null;
  if (typeof integration !== "number" || !Number.isSafeInteger(integration) || integration <= 0) {
    throw new CliError("Stable branch check integration is invalid.", 65);
  }
  return integration;
}

export function requiredStableCheck(
  value: unknown,
  repository: string,
  contract: GateContract = loadGateContract(value)
): { context: string; integrationId: number } {
  if (!isJsonRecord(value)) {
    throw new CliError("Security coverage ruleset policy is malformed.", 65);
  }
  const branch = findDefaultBranch(repository, value);
  if (!branch) {
    throw new CliError("Stable branch gate is unavailable.", 65);
  }
  // Polling applies to downstream repositories only; the controller is already
  // self-checked and uses the native GitHub Actions integration.
  return {
    context: gateContextsForBranch(contract, repository, branch).merge_validation,
    integrationId: requiredCheckIntegration(repository, value),
  };
}

export async function readProtectedPolling(
  reader: Pick<GithubReader, "get">,
  repository: string,
  check: { context: string; integrationId: number }
): Promise<"protected-polling" | "absent" | "unknown"> {
  try {
    const list = await reader.get(
      `repos/${repository}/rulesets?includes_parents=false&per_page=100`
    );
    if (!Array.isArray(list) || list.length > 100) return "unknown";
    for (const entry of list) {
      if (!isJsonRecord(entry) || !Number.isSafeInteger(entry.id)) return "unknown";
      const detail = await reader.get(`repos/${repository}/rulesets/${entry.id}`);
      if (hasProtectedStableGate(detail, check.context, repository, check.integrationId)) return "protected-polling";
    }
    return list.length === 100 ? "unknown" : "absent";
  } catch {
    return "unknown";
  }
}

async function main(): Promise<void> {
  const token = process.env.AW_INVENTORY_TOKEN ?? "";
  const currentRepository = process.env.GITHUB_REPOSITORY ?? "";
  const ref = process.env.GITHUB_REF ?? "";
  if (!token || !currentRepository || !isDefaultWorkflowRef({ GITHUB_REF: ref, GITHUB_REPOSITORY: currentRepository })) {
    throw new CliError(
      "Security coverage audit requires the trusted default-branch ref and an App read token.",
      77
    );
  }
  const context = readRepositoryPolicyContext();
  if (currentRepository.toLowerCase() !== `${context.organization}/action-worker`.toLowerCase()) {
    throw new CliError("Security coverage policy is malformed.", 65);
  }
  const policy: AccessPolicy = {
    organization: context.organization,
    excluded_repositories: context.excluded_repositories,
    grants: context.grants,
  };
  const reader = new GithubReader(process.env.GITHUB_API_URL ?? "https://api.github.com", token);
  const inventory = await readInstallationInventory(reader);
  const branchPolicy = JSON.parse(await readFile("policies/rulesets.json", "utf8")) as unknown;
  const gateContract = loadGateContract(branchPolicy);
  const templateSha = bridgeBlobSha(await readFile("templates/bridge/notify-action-worker.yml"));
  const bridges = new Map<string, "present" | "absent" | "protected-polling" | "unknown">();
  const observations = new Map<string, BridgeContractObservation>();
  for (const item of inventory) {
    if (
      item.archived ||
      item.disabled ||
      item.full_name === currentRepository ||
      policy.excluded_repositories.includes(item.full_name) ||
      !policy.grants[item.full_name]?.includes("pr")
    ) {
      continue;
    }
    try {
      const bridge = await reader.get(
        `repos/${item.full_name}/contents/.github/workflows/notify-action-worker.yml` +
          (item.default_branch ? `?ref=${encodeURIComponent(item.default_branch)}` : "")
      );
      bridges.set(item.full_name, "present");
      observations.set(item.full_name, observeBridgeContract(bridge, templateSha));
    } catch (error) {
      if (isGithubMissing(error)) {
        observations.set(item.full_name, "absent");
        // Resolve the required status from this repository's declared branch,
        // never from the controller's branch policy.
        const expected = findDefaultBranch(item.full_name, branchPolicy);
        bridges.set(
          item.full_name,
          expected && item.default_branch === expected
            ? await readProtectedPolling(
                reader,
                item.full_name,
                requiredStableCheck(branchPolicy, item.full_name, gateContract)
              )
            : "unknown"
        );
      } else {
        bridges.set(item.full_name, "unknown");
      }
    }
  }
  const result = summarizeCoverage(inventory, policy, bridges, currentRepository);
  // Only aggregate counters leave the control process. Do not print private names,
  // paths, file contents, secret names, error bodies or authorization metadata.
  const contractConsistency = summarizeContractConsistency(
    inventory,
    policy,
    observations,
    currentRepository,
    branchPolicy
  );
  console.log(JSON.stringify({ ...result, contract_consistency: contractConsistency }));
  if (contractConsistency.status !== "MATCHED") {
    console.warn(
      "::warning::Notification contract or default-branch consistency needs review; no repository was modified."
    );
  }
  if (result.excluded_count > 0 || result.protected_polling_count > 0) {
    console.warn(
      "::warning::Some repositories are excluded or depend on polling; real-time coverage is incomplete."
    );
  }
  if (!result.complete) {
    throw new CliError("Security coverage audit found uncovered or unverified repositories.", 1);
  }
}

if (isMain(import.meta.url)) {
  main().catch(() => {
    console.error("::error::Security coverage audit failed; details withheld.");
    process.exitCode = 1;
  });
}
