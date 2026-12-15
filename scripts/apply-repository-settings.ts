import { isDeepStrictEqual } from "node:util";
import { formalTagProtection, readBetaReleasePolicy } from "./beta-release-authorization.ts";
import {
  branchNameForRole,
  branchRoles,
  devMergeQueueRule,
  isDevEnabled,
  mergeQueueRule,
  type BranchRole,
} from "./branch-publication-policy.ts";
import type { JsonReader } from "./ci-evidence.ts";
import { devRulesetSnapshot } from "./create-protected-dev.ts";
import { isClosedDevProtection } from "./dev-bootstrap-authorization.ts";
import { hasVerifiedDevWriteGuard } from "./dev-write-guard.ts";
import {
  getGithubJsonIfExists,
  getJsonString,
  isJsonRecord,
  statusAwareReader,
} from "./github-api.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";
import { findActiveIncidents } from "./main-write-incidents.ts";
import { readRepositoryPolicyText, validateRepositoryCapability } from "./repository-policy.ts";
import {
  appendLines,
  CliError,
  handleError,
  isMain,
  readJson,
  runText,
} from "./runtime-command.ts";

type RulesetPayload = {
  name: string;
  target: string;
  enforcement: string;
  bypass_actors: unknown[];
  conditions: Record<string, unknown>;
  rules: unknown[];
  branch_role?: BranchRole;
};

/** GitHub Free organizations may reject native auto-merge on private repositories.
 * The separately attested Action Worker squash-merge path still provides
 * CI-green automatic merging without relaxing any existing status gates. */
export function settingMatchesPlatform(
  key: string,
  expected: unknown,
  actual: unknown,
  isPrivateRepository: boolean
): boolean {
  if (isDeepStrictEqual(actual, expected)) return true;
  return isPrivateRepository && key === "allow_auto_merge" && expected === true && actual === false;
}

export function settingsPayload(
  value: unknown,
  shouldPreserveManagedDev = false
): Record<string, unknown> {
  if (!isJsonRecord(value)) {
    throw new CliError("repository policy must be a JSON object", 2);
  }
  const { schema_version: _schema, ...payload } = value;
  if (shouldPreserveManagedDev) payload.delete_branch_on_merge = false;
  return payload;
}

export function obsoleteRulesetNames(value: unknown): string[] {
  if (!isJsonRecord(value) || value.obsolete_rulesets === undefined) return [];
  const names = value.obsolete_rulesets;
  if (
    !Array.isArray(names) ||
    names.some((name) => typeof name !== "string" || !name.trim()) ||
    new Set(names).size !== names.length
  ) {
    throw new CliError("ruleset policy contains invalid obsolete_rulesets", 2);
  }
  return names as string[];
}

export function rulesetPayloads(value: unknown): RulesetPayload[] {
  if (!isJsonRecord(value) || value.schema_version !== 1 || !Array.isArray(value.rulesets)) {
    throw new CliError("ruleset policy must use schema_version 1 with a rulesets array", 2);
  }

  const names = new Set<string>();
  return value.rulesets.map((item) => {
    if (
      !isJsonRecord(item) ||
      typeof item.name !== "string" ||
      item.name.length === 0 ||
      typeof item.target !== "string" ||
      item.target.length === 0 ||
      typeof item.enforcement !== "string" ||
      item.enforcement.length === 0 ||
      !Array.isArray(item.bypass_actors) ||
      !isJsonRecord(item.conditions) ||
      !Array.isArray(item.rules)
    ) {
      throw new CliError("ruleset policy contains an invalid ruleset", 2);
    }
    if (names.has(item.name)) {
      throw new CliError(`ruleset policy contains duplicate name: ${item.name}`, 2);
    }
    names.add(item.name);
    const branchRole = branchRoles.find((role) => item.branch_role === role);
    if (item.branch_role !== undefined && !branchRole) {
      throw new CliError("ruleset policy contains an unknown branch role", 2);
    }
    const conditions = branchRole
      ? {
          ...item.conditions,
          ref_name: {
            exclude: [],
            include: [`refs/heads/${branchNameForRole(branchRole, value)}`],
          },
        }
      : item.conditions;
    return {
      name: item.name,
      target: item.target,
      enforcement: item.enforcement,
      bypass_actors: item.bypass_actors,
      conditions,
      rules: item.rules,
      ...(branchRole ? { branch_role: branchRole } : {}),
    };
  });
}

function withNativeMergeQueue(
  ruleset: RulesetPayload,
  queue: { type: "merge_queue"; parameters: Record<string, unknown> }
): RulesetPayload {
  // The native merge queue validates the combined candidate commit against
  // the current base, so it replaces the strict up-to-date requirement.
  const rules = ruleset.rules.map((rule) => {
    if (!isJsonRecord(rule) || rule.type !== "required_status_checks") return rule;
    if (!isJsonRecord(rule.parameters)) {
      throw new CliError("Invalid check parameters.", 65);
    }
    return {
      ...rule,
      parameters: { ...rule.parameters, strict_required_status_checks_policy: false },
    };
  });
  return { ...ruleset, rules: [...rules, queue] };
}

function withBranchMergeGate(
  template: RulesetPayload,
  branch: BranchRole,
  integrationId?: number
): RulesetPayload {
  const context = gateContextsForBranch(
    loadGateContract(),
    branchNameForRole(branch)
  ).merge_validation;
  return {
    ...template,
    rules: template.rules.map((rule) => {
      if (!isJsonRecord(rule) || rule.type !== "required_status_checks") return rule;
      if (!isJsonRecord(rule.parameters)) {
        throw new CliError("Invalid check parameters.", 65);
      }
      const checks = rule.parameters.required_status_checks;
      if (
        !Array.isArray(checks) ||
        checks.length !== 1 ||
        !isJsonRecord(checks[0]) ||
        !Number.isSafeInteger(checks[0].integration_id)
      ) {
        throw new CliError("Invalid merge gate.", 65);
      }
      return {
        ...rule,
        parameters: {
          ...rule.parameters,
          required_status_checks: [
            { context, integration_id: integrationId ?? checks[0].integration_id },
          ],
        },
      };
    }),
  };
}

export function rulesetsForRepository(
  rulesets: readonly RulesetPayload[],
  repository: string,
  controlRepository: string
): RulesetPayload[] {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(controlRepository)) {
    throw new CliError("Trusted control repository is required for ruleset scoping.", 2);
  }
  return rulesets.map((ruleset) =>
    ruleset.branch_role
      ? withBranchMergeGate(
          ruleset,
          ruleset.branch_role,
          repository === controlRepository &&
            (ruleset.branch_role === "stable" || ruleset.branch_role === "beta")
            ? 15368
            : undefined
        )
      : ruleset
  );
}

export function managedRepositoryRulesets(
  policy: unknown,
  repository: string,
  controlRepository: string,
  isDevReady = true,
  repositoryPolicy: unknown = JSON.parse(readRepositoryPolicyText()) as unknown
): RulesetPayload[] {
  const rulesets = rulesetPayloads(policy);
  const closed = rulesets.find((rule) => rule.branch_role === "development");
  if (!closed || !isClosedDevProtection(closed)) {
    throw new CliError("Default dev protection must remain closed.", 65);
  }
  if (!isJsonRecord(policy) || !Array.isArray(policy.reserved_branch_rulesets)) {
    throw new CliError("Invalid branch policy.", 65);
  }
  const names = new Set(rulesets.map((rule) => rule.name));
  const refs = new Set(
    branchRoles.map((role) => `refs/heads/${branchNameForRole(role, policy)}`)
  );
  for (const reserved of policy.reserved_branch_rulesets) {
    if (
      !isJsonRecord(reserved) ||
      typeof reserved.name !== "string" ||
      !reserved.name.trim() ||
      names.has(reserved.name) ||
      typeof reserved.ref !== "string" ||
      !/^refs\/heads\/[a-z][a-z0-9-]*$/.test(reserved.ref) ||
      refs.has(reserved.ref)
    ) {
      throw new CliError("Invalid or duplicate branch.", 65);
    }
    names.add(reserved.name);
    refs.add(reserved.ref);
    rulesets.push({
      ...closed,
      name: reserved.name,
      conditions: { ref_name: { exclude: [], include: [reserved.ref] } },
    });
  }
  const queue = devMergeQueueRule(policy, repository, repositoryPolicy);
  // The control plane stays outside the queue until its own queue CI is proven.
  const branchQueue = (role: BranchRole | undefined) =>
    repository === controlRepository
      ? undefined
      : role === "stable" || role === "beta"
        ? mergeQueueRule(policy, repository, branchNameForRole(role, policy), repositoryPolicy)
        : undefined;
  const scoped = rulesetsForRepository(rulesets, repository, controlRepository).map((rule) => {
    const queued = branchQueue(rule.branch_role);
    return queued ? withNativeMergeQueue(rule, queued) : rule;
  });
  if (!isDevEnabled(policy, repository, repositoryPolicy)) return scoped;
  if (!isDevReady) return scoped;
  const stable = rulesets.find((rule) => rule.branch_role === "stable");
  if (!stable) throw new CliError("Missing stable branch template.", 65);
  const active = withBranchMergeGate(stable, "development");
  const activeRules = [{ type: "creation" as const }, ...active.rules];
  const devRules = queue
    ? withNativeMergeQueue({ ...active, rules: activeRules }, queue).rules
    : activeRules;
  return scoped.map((rule) =>
    rule.branch_role === "development"
      ? {
          ...active,
          name: rule.name,
          branch_role: "development",
          conditions: rule.conditions,
          rules: devRules,
        }
      : rule
  );
}

/** Live trust, not a static enrollment list, determines whether protection may open to PRs. */
export async function isDevEnrollmentReady(
  reader: JsonReader,
  repository: string,
  controlRepository: string
): Promise<boolean> {
  const prefix = `repos/${repository}`;
  const metadata = await reader.get(prefix);
  if (!isJsonRecord(metadata) || metadata.full_name !== repository) {
    throw new CliError("Development enrollment repository identity is invalid.", 75);
  }
  const stableBranch = branchNameForRole("stable");
  const developmentBranch = branchNameForRole("development");
  if (metadata.private !== false || metadata.default_branch !== stableBranch) return false;
  const branch = await getGithubJsonIfExists(`${prefix}/branches/${developmentBranch}`, (path) => reader.get(path));
  if (branch === undefined) return false;
  const sha = isJsonRecord(branch) ? getJsonString(branch.commit, "sha") : "";
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new CliError("Development enrollment branch identity is invalid.", 75);
  }
  if ((await findActiveIncidents(reader, repository, developmentBranch)).length > 0) return false;
  const statuses = await reader.get(`${prefix}/commits/${sha}/status`);
  if (!(await hasVerifiedDevWriteGuard(reader, repository, sha, statuses, controlRepository))) {
    return false;
  }
  const current = await reader.get(`${prefix}/branches/${developmentBranch}`);
  return isJsonRecord(current) && getJsonString(current.commit, "sha") === sha;
}

function rulesetSnapshot(value: unknown): RulesetPayload {
  if (!isJsonRecord(value)) {
    throw new CliError("repository ruleset response is invalid");
  }
  return rulesetPayloads({
    schema_version: 1,
    rulesets: [
      {
        name: value.name,
        target: value.target,
        enforcement: value.enforcement,
        bypass_actors: value.bypass_actors,
        conditions: value.conditions,
        rules: devRulesetSnapshot(value).rules,
      },
    ],
  })[0]!;
}

function apiRulesetPayload(value: RulesetPayload): Omit<RulesetPayload, "branch_role"> {
  const { branch_role: _branchRole, ...payload } = value;
  return payload;
}

async function ghJson(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  endpoint: string,
  token: string,
  input?: unknown
): Promise<unknown> {
  const args = [
    "api",
    "--method",
    method,
    "-H",
    "Accept: application/vnd.github+json",
    "-H",
    "X-GitHub-Api-Version: 2022-11-28",
    endpoint,
  ];
  if (input !== undefined) {
    args.push("--input", "-");
  }
  const output = await runText("gh", args, {
    input: input === undefined ? undefined : JSON.stringify(input),
    env: { ...process.env, GH_TOKEN: token },
  });
  return output ? (JSON.parse(output) as unknown) : {};
}

/** Only the explicit GitHub plan restriction permits an unenforceable private repository. */
export function isUnsupportedPrivateRuleset(error: unknown, isPrivate: boolean): boolean {
  return (
    isPrivate &&
    error instanceof CliError &&
    /Upgrade to GitHub (?:Pro|Team|Enterprise) or make this repository public to enable this feature\.?\s*\(HTTP 403\)/i.test(
      error.message
    )
  );
}

export async function applyRulesets(
  repository: string,
  token: string,
  isPrivate: boolean,
  rulesets: readonly RulesetPayload[],
  request: typeof ghJson = ghJson,
  closedDevTemplate?: RulesetPayload,
  obsoleteRulesets: readonly string[] = []
): Promise<{ hasDevChanged: boolean; protectionApplied: boolean }> {
  let existingValue: unknown;
  try {
    existingValue = await request(
      "GET",
      `repos/${repository}/rulesets?includes_parents=false&per_page=100`,
      token
    );
  } catch (error) {
    if (!isUnsupportedPrivateRuleset(error, isPrivate)) throw error;
    console.warn(
      `::warning::Managed branch protection is NOT enforced for ${repository}: GitHub plan does not support private repository rulesets. Post-merge audit cannot prevent a merge.`
    );
    return { hasDevChanged: false, protectionApplied: false };
  }
  if (!Array.isArray(existingValue) || existingValue.length >= 100) {
    throw new CliError("repository ruleset list response is invalid");
  }

  const existingByName = new Map<string, number>();
  for (const item of existingValue) {
    if (
      !isJsonRecord(item) ||
      typeof item.name !== "string" ||
      typeof item.id !== "number" ||
      !Number.isInteger(item.id)
    ) {
      continue;
    }
    if (existingByName.has(item.name)) {
      throw new CliError("repository ruleset list contains duplicate names");
    }
    existingByName.set(item.name, item.id);
  }

  let hasDevChanged = false;
  for (const desired of rulesets) {
    // GitHub may reorder the rules array on every PUT. Compare the complete canonical snapshot.
    const expected = rulesetSnapshot(desired);
    const apiPayload = apiRulesetPayload(desired);
    const opensDev = desired.branch_role === "development" && !isClosedDevProtection(desired);
    let id = existingByName.get(desired.name);
    if (id === undefined) {
      const created = await request("POST", `repos/${repository}/rulesets`, token, apiPayload);
      if (
        !isJsonRecord(created) ||
        typeof created.id !== "number" ||
        !Number.isSafeInteger(created.id) ||
        created.id <= 0
      ) {
        throw new CliError("repository ruleset creation returned an invalid identity");
      }
      id = created.id;
      console.log(`repository ruleset created: ${repository} / ${desired.name}`);
    } else {
      const current = rulesetSnapshot(
        await request("GET", `repos/${repository}/rulesets/${id}?includes_parents=false`, token)
      );
      if (isDeepStrictEqual(current, expected)) {
        console.log(`repository ruleset already current: ${repository} / ${desired.name}`);
        continue;
      }

      await request("PUT", `repos/${repository}/rulesets/${id}`, token, apiPayload);
      console.log(`repository ruleset updated: ${repository} / ${desired.name}`);
    }

    const verified = rulesetSnapshot(
      await request("GET", `repos/${repository}/rulesets/${id}?includes_parents=false`, token)
    );
    if (!isDeepStrictEqual(verified, expected)) {
      throw new CliError("repository ruleset read-back does not match the managed policy", 75);
    }
    if (opensDev) hasDevChanged = true;
  }
  const reserved = rulesets.find((rule) => rule.name === "Protect Reserved Branches");
  const development = rulesets.find((rule) => rule.branch_role === "development");
  const beta = rulesets.find((rule) => rule.branch_role === "beta");
  const closedTemplate = reserved ?? closedDevTemplate;
  if (closedTemplate) {
    const obsolete =
      !reserved && development && beta
        ? [{
            name: "Protect Reserved Branches",
            refs: [
              `refs/heads/${branchNameForRole("development")}`,
              `refs/heads/${branchNameForRole("beta")}`,
            ],
          }]
        : [];
    for (const old of obsolete) {
      const id = existingByName.get(old.name);
      if (id === undefined) continue;
      const endpoint = `repos/${repository}/rulesets/${id}`;
      const current = rulesetSnapshot(
        await request("GET", `${endpoint}?includes_parents=false`, token)
      );
      const expected = rulesetSnapshot({
        ...closedTemplate,
        name: old.name,
        conditions: { ref_name: { exclude: [], include: old.refs } },
      });
      if (!isDeepStrictEqual(current, expected)) {
        throw new CliError("Obsolete ruleset differs from the closed policy; retained.", 75);
      }
      await request("DELETE", endpoint, token);
      const remaining = await request(
        "GET",
        `repos/${repository}/rulesets?includes_parents=false&per_page=100`,
        token
      );
      if (
        !Array.isArray(remaining) ||
        remaining.length >= 100 ||
        remaining.some((item) => isJsonRecord(item) && item.id === id)
      ) {
        throw new CliError("Obsolete ruleset deletion could not be verified.", 75);
      }
      console.log(`repository obsolete ruleset removed: ${repository} / ${old.name}`);
      if (development && beta) hasDevChanged = true;
    }
  }
  const obsoleteNames = obsoleteRulesets;
  const managedRefs = new Set(
    branchRoles.map((role) => `refs/heads/${branchNameForRole(role)}`)
  );
  for (const name of obsoleteNames) {
    if (rulesets.some((rule) => rule.name === name)) {
      throw new CliError(`Obsolete ruleset name collides with managed ruleset: ${name}`, 65);
    }
    const id = existingByName.get(name);
    if (id === undefined) continue;
    const endpoint = `repos/${repository}/rulesets/${id}`;
    const current = rulesetSnapshot(
      await request("GET", `${endpoint}?includes_parents=false`, token)
    );
    const refName = current.conditions.ref_name;
    const include = isJsonRecord(refName) && Array.isArray(refName.include) ? refName.include : [];
    if (
      current.target !== "branch" ||
      !isJsonRecord(current.conditions) ||
      !isJsonRecord(refName) ||
      !include.every((ref) => typeof ref === "string" && managedRefs.has(ref)) ||
      include.length === 0
    ) {
      throw new CliError(`Obsolete ruleset targets unexpected configuration; retained: ${name}`, 75);
    }
    await request("DELETE", endpoint, token);
    const remaining = await request(
      "GET",
      `repos/${repository}/rulesets?includes_parents=false&per_page=100`,
      token
    );
    if (
      !Array.isArray(remaining) ||
      remaining.length >= 100 ||
      remaining.some((item) => isJsonRecord(item) && item.id === id)
    ) {
      throw new CliError("Obsolete ruleset deletion could not be verified.", 75);
    }
    console.log(`repository obsolete ruleset removed: ${repository} / ${name}`);
    if (include.includes(`refs/heads/${branchNameForRole("development")}`)) {
      hasDevChanged = true;
    }
  }
  return { hasDevChanged, protectionApplied: true };
}

async function main(): Promise<void> {
  const repository = process.argv[2] ?? "";
  const dryValue = process.argv[3] ?? "false";
  const policyPath = process.env.REPOSITORY_POLICY ?? "policies/repository.json";
  const rulesetPolicyPath = process.env.RULESET_POLICY ?? "policies/rulesets.json";
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new CliError("repository must use owner/name format", 2);
  }
  if (dryValue !== "true" && dryValue !== "false") {
    throw new CliError("is_dry_run must be true or false", 2);
  }

  let payload: Record<string, unknown>;
  let rulesetPolicy: unknown;
  let repositoryPolicy: unknown;
  let rulesets: RulesetPayload[];
  const controlRepository = process.env.GITHUB_REPOSITORY ?? "fongap-labs/action-worker";
  try {
    payload = settingsPayload(await readJson(policyPath));
    rulesetPolicy = await readJson(rulesetPolicyPath);
    repositoryPolicy = JSON.parse(readRepositoryPolicyText()) as unknown;
    rulesets = managedRepositoryRulesets(
      rulesetPolicy,
      repository,
      controlRepository,
      true,
      repositoryPolicy
    );
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new CliError(
        `repository policy not found: ${String((error as NodeJS.ErrnoException).path ?? "")}`,
        2
      );
    }
    throw error;
  }

  if (dryValue === "true") {
    console.log(
      JSON.stringify(
        {
          repository: payload,
          rulesets,
          requires_live_dev_proof: true,
          preserve_private_managed_dev: isDevEnabled(rulesetPolicy, repository, repositoryPolicy),
        },
        null,
        2
      )
    );
    return;
  }

  const closedDevTemplate = rulesetPayloads(rulesetPolicy).find(
    (rule) => rule.branch_role === "development"
  );
  if (!closedDevTemplate || !isClosedDevProtection(closedDevTemplate)) {
    throw new CliError("Default dev protection must remain closed.", 65);
  }

  const token = process.env.GH_TOKEN ?? "";
  if (!token) {
    throw new CliError("GH_TOKEN is required", 2);
  }

  validateRepositoryCapability(repository, repositoryPolicy, "pr");
  const development = rulesets.find((rule) => rule.branch_role === "development");
  if (development && !isClosedDevProtection(development)) {
    const reader = statusAwareReader(
      process.env.GITHUB_API_URL ?? "https://api.github.com",
      token,
      token
    );
    const ready = await isDevEnrollmentReady(reader, repository, controlRepository);
    rulesets = managedRepositoryRulesets(
      rulesetPolicy,
      repository,
      controlRepository,
      ready,
      repositoryPolicy
    );
    console.log(`Development enrollment: ${repository} / ${ready ? "ready" : "closed"}`);
  }
  if (isDevEnabled(rulesetPolicy, repository, repositoryPolicy)) {
    const metadata = await ghJson("GET", `repos/${repository}`, token);
    if (
      !isJsonRecord(metadata) ||
      metadata.full_name !== repository ||
      typeof metadata.private !== "boolean"
    ) {
      throw new CliError("Repository visibility is required before applying settings.", 75);
    }
    if (metadata.private) payload = settingsPayload(payload, true);
  }
  const response = await ghJson("PATCH", `repos/${repository}`, token, payload);
  if (!isJsonRecord(response)) {
    throw new CliError("repository settings response is invalid");
  }
  for (const [key, expected] of Object.entries(payload)) {
    if (!settingMatchesPlatform(key, expected, response[key], response.private === true)) {
      throw new CliError(
        `repository setting mismatch: ${key} expected=${JSON.stringify(expected)} actual=${JSON.stringify(response[key])}`
      );
    }
    if (response.private === true && key === "allow_auto_merge" && response[key] === false) {
      console.warn(
        `::notice::${repository} cannot enable native auto-merge on this GitHub plan; signed CI-green Action Worker merging remains active.`
      );
    }
  }

  if (
    response.private === false &&
    response.default_branch === branchNameForRole("stable", rulesetPolicy)
  ) {
    const formalTags = formalTagProtection(
      readBetaReleasePolicy(),
      repository,
      repositoryPolicy,
      controlRepository
    );
    if (formalTags) rulesets.push(formalTags);
  }
  const { hasDevChanged, protectionApplied } = await applyRulesets(
    repository,
    token,
    response.private === true,
    rulesets,
    ghJson,
    closedDevTemplate,
    obsoleteRulesetNames(rulesetPolicy)
  );
  await appendLines(process.env.GITHUB_OUTPUT, [
    `dev_protection_changed=${hasDevChanged}`,
    `branch_protection_applied=${protectionApplied}`,
  ]);
  await appendLines(process.env.GITHUB_STEP_SUMMARY, [
    `- ${repository}: ${protectionApplied ? "managed rulesets applied" : "UNPROTECTED (GitHub plan restriction)"}`,
  ]);
  console.log(`repository settings applied: ${repository}`);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
