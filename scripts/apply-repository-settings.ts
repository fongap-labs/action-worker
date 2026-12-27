import { isDeepStrictEqual } from "node:util";
import { formalTagProtection, readBetaReleasePolicy } from "./beta-release-authorization.ts";
import {
  findDefaultBranch,
  governedBranch,
  mergeQueueRule,
  repositoryBranches,
  type MergeQueueRule,
} from "./branch-publication-policy.ts";
import {
  getJsonString,
  isJsonRecord,
} from "./github-api.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";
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
  branch?: string;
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

export function settingsPayload(value: unknown): Record<string, unknown> {
  if (!isJsonRecord(value)) {
    throw new CliError("repository policy must be a JSON object", 2);
  }
  const { schema_version: _schema, ...payload } = value;
  return payload;
}

type ObsoleteRuleset = { name: string; ref: string; repository?: string };

export function obsoleteRulesets(value: unknown): ObsoleteRuleset[] {
  if (!isJsonRecord(value) || value.obsolete_rulesets === undefined) return [];
  const entries = value.obsolete_rulesets;
  if (
    !Array.isArray(entries) ||
    entries.some((entry) =>
      !isJsonRecord(entry) || typeof entry.name !== "string" || !entry.name.trim() ||
      typeof entry.ref !== "string" || !/^refs\/heads\/[A-Za-z0-9_.-]+$/.test(entry.ref) ||
      (entry.repository !== undefined &&
        (typeof entry.repository !== "string" ||
          !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(entry.repository)))
    ) ||
    new Set(entries.map((entry) => `${(entry as ObsoleteRuleset).repository ?? ""}:${(entry as ObsoleteRuleset).name}`)).size !== entries.length
  ) {
    throw new CliError("ruleset policy contains invalid obsolete_rulesets", 2);
  }
  return entries as ObsoleteRuleset[];
}

function rulesetRecord(value: unknown, field: string): Omit<RulesetPayload, "name" | "branch"> {
  if (
    !isJsonRecord(value) ||
    typeof value.target !== "string" ||
    value.target.length === 0 ||
    typeof value.enforcement !== "string" ||
    value.enforcement.length === 0 ||
    !Array.isArray(value.bypass_actors) ||
    !isJsonRecord(value.conditions) ||
    !Array.isArray(value.rules)
  ) {
    throw new CliError(`ruleset policy contains an invalid ruleset: ${field}`, 2);
  }
  return {
    target: value.target,
    enforcement: value.enforcement,
    bypass_actors: value.bypass_actors,
    conditions: value.conditions,
    rules: value.rules,
  };
}

/** Static and per-branch rulesets for one repository. */
export function rulesetPayloads(value: unknown, repository: string): RulesetPayload[] {
  if (!isJsonRecord(value) || value.schema_version !== 2 || !Array.isArray(value.rulesets)) {
    throw new CliError("ruleset policy must use schema_version 2 with a rulesets array", 2);
  }
  if (!isJsonRecord(value.branch_ruleset_templates)) {
    throw new CliError("ruleset policy contains invalid branch_ruleset_templates", 2);
  }
  const templates = value.branch_ruleset_templates;
  const names = new Set<string>();
  const result: RulesetPayload[] = [];
  for (const item of value.rulesets) {
    if (!isJsonRecord(item) || typeof item.name !== "string" || item.name.length === 0) {
      throw new CliError("ruleset policy contains an invalid ruleset", 2);
    }
    if (names.has(item.name)) {
      throw new CliError(`ruleset policy contains duplicate name: ${item.name}`, 2);
    }
    names.add(item.name);
    result.push({ name: item.name, ...rulesetRecord(item, item.name) });
  }
  for (const record of repositoryBranches(repository, value)) {
    const template = templates[record.rulesetTemplate];
    if (!isJsonRecord(template)) {
      throw new CliError(
        `ruleset policy references an unknown template: ${record.rulesetTemplate}`,
        2
      );
    }
    if (names.has(record.rulesetName)) {
      throw new CliError(`ruleset policy contains duplicate name: ${record.rulesetName}`, 2);
    }
    names.add(record.rulesetName);
    const base = rulesetRecord(template, record.rulesetTemplate);
    result.push({
      name: record.rulesetName,
      ...base,
      conditions: {
        ...base.conditions,
        ref_name: { exclude: [], include: [`refs/heads/${record.branch}`] },
      },
      branch: record.branch,
    });
  }
  return result;
}

function withNativeMergeQueue(ruleset: RulesetPayload, queue: MergeQueueRule): RulesetPayload {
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
  repository: string,
  branch: string,
  integrationId?: number
): RulesetPayload {
  const context = gateContextsForBranch(loadGateContract(), repository, branch).merge_validation;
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
    ruleset.branch
      ? withBranchMergeGate(
          ruleset,
          repository,
          ruleset.branch,
          repository === controlRepository ? 15368 : undefined
        )
      : ruleset
  );
}

export function managedRepositoryRulesets(
  policy: unknown,
  repository: string,
  controlRepository: string,
  isDevReadyOrPolicy?: unknown,
  maybePolicy?: unknown,
  visibility: "public" | "private" | "internal" = "private",
  enabledQueueBranches?: ReadonlySet<string>
): RulesetPayload[] {
  // Legacy callers passed (isDevReady, repositoryPolicy); the current policy is the fourth.
  const repositoryPolicy =
    typeof isDevReadyOrPolicy === "boolean"
      ? maybePolicy
      : (isDevReadyOrPolicy ?? (JSON.parse(readRepositoryPolicyText()) as unknown));
  const rulesets = rulesetPayloads(policy, repository);
  if (!isJsonRecord(policy) || !Array.isArray(policy.reserved_branch_rulesets)) {
    throw new CliError("Invalid branch policy.", 65);
  }
  const names = new Set(rulesets.map((rule) => rule.name));
  const refs = new Set(
    repositoryBranches(repository, policy).map((record) => `refs/heads/${record.branch}`)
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
      name: reserved.name,
      target: "branch",
      enforcement: "active",
      bypass_actors: [],
      conditions: { ref_name: { exclude: [], include: [reserved.ref] } },
      rules: [
        { type: "creation" },
        { type: "deletion" },
        { type: "non_fast_forward" },
        { type: "update" },
      ],
    });
  }
  // The control plane stays outside the queue until its own queue CI is proven.
  const branchQueue = (branch: string | undefined) =>
    repository === controlRepository || branch === undefined
      ? undefined
      : mergeQueueRule(
          policy,
          repository,
          branch,
          repositoryPolicy,
          visibility,
          enabledQueueBranches === undefined ||
            enabledQueueBranches.has(branch) ||
            governedBranch(repository, branch, policy)?.mergeQueue === true
        );
  return rulesetsForRepository(rulesets, repository, controlRepository).map((rule) => {
    const queued = branchQueue(rule.branch);
    return queued ? withNativeMergeQueue(rule, queued) : rule;
  });
}

function rulesetSnapshot(value: unknown): RulesetPayload {
  if (!isJsonRecord(value) || typeof value.name !== "string") {
    throw new CliError("repository ruleset response is invalid");
  }
  const rules = Array.isArray(value.rules)
    ? value.rules.toSorted((left, right) =>
        getJsonString(left, "type").localeCompare(getJsonString(right, "type"))
      )
    : value.rules;
  return {
    name: value.name,
    ...rulesetRecord(
      {
        target: value.target,
        enforcement: value.enforcement,
        bypass_actors: value.bypass_actors ?? [],
        conditions: value.conditions,
        rules,
      },
      value.name
    ),
  };
}

function apiRulesetPayload(value: RulesetPayload): Omit<RulesetPayload, "branch"> {
  const { branch: _branch, ...payload } = value;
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

/** Only an active, existing native queue proves that this branch supports one. */
export async function readQueueConfiguration(
  repository: string,
  token: string,
  managed: readonly RulesetPayload[],
  request: typeof ghJson = ghJson
): Promise<{ visibility: "public" | "private" | "internal"; branches: Set<string>; archived: boolean }> {
  const metadata = await request("GET", `repos/${repository}`, token);
  if (!isJsonRecord(metadata) || metadata.full_name !== repository || typeof metadata.private !== "boolean" ||
    (metadata.visibility !== undefined && !["public", "private", "internal"].includes(String(metadata.visibility))) ||
    (metadata.visibility === "public" && metadata.private) ||
    (!metadata.private && metadata.visibility !== undefined && metadata.visibility !== "public")) {
    throw new CliError("Repository visibility could not be verified.", 75);
  }
  const visibility = metadata.private ? (metadata.visibility === "internal" ? "internal" : "private") : "public";
  const branches = new Set<string>();
  if (metadata.archived === true) return { visibility, branches, archived: true };
  let list: unknown;
  try {
    list = await request("GET", `repos/${repository}/rulesets?includes_parents=false&per_page=100`, token);
  } catch (error) {
    if (isUnsupportedPrivateRuleset(error, metadata.private)) return { visibility, branches, archived: false };
    throw error;
  }
  if (!Array.isArray(list) || list.length >= 100) throw new CliError("Repository ruleset list is invalid.", 75);
  for (const rule of managed) {
    if (!rule.branch) continue;
    const matches = list.filter((item) => isJsonRecord(item) && item.name === rule.name);
    if (matches.length > 1) throw new CliError("Repository ruleset names are ambiguous.", 75);
    if (matches.length === 0) continue;
    const id = isJsonRecord(matches[0]) ? matches[0].id : undefined;
    if (!Number.isSafeInteger(id) || Number(id) <= 0) throw new CliError("Repository ruleset identity is invalid.", 75);
    const current = await request("GET", `repos/${repository}/rulesets/${id}?includes_parents=false`, token);
    if (!isJsonRecord(current) || !Array.isArray(current.rules)) throw new CliError("Repository ruleset is invalid.", 75);
    if (!current.rules.some((item) => isJsonRecord(item) && item.type === "merge_queue")) continue;
    const refs = isJsonRecord(current.conditions) && isJsonRecord(current.conditions.ref_name)
      ? current.conditions.ref_name.include : undefined;
    if (!Array.isArray(refs) || refs.length !== 1 || refs[0] !== `refs/heads/${rule.branch}` ||
      (current.enforcement !== "active" && current.enforcement !== "disabled")) {
      throw new CliError("Existing merge queue scope could not be verified.", 75);
    }
    // A disabled queue with an exact managed branch scope is safe to reconcile
    // from policy. Only active queues are evidence of currently supported scope.
    if (current.enforcement === "active") branches.add(rule.branch);
  }
  return { visibility, branches, archived: false };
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
  obsoleteRulesets: readonly ObsoleteRuleset[] = []
): Promise<{ protectionApplied: boolean }> {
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
    return { protectionApplied: false };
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

  for (const desired of rulesets) {
    // GitHub may reorder the rules array on every PUT. Compare the complete canonical snapshot.
    const expected = rulesetSnapshot(desired);
    const apiPayload = apiRulesetPayload(desired);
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
  }
  const managedRefs = new Set(
    repositoryBranches(repository).map((record) => `refs/heads/${record.branch}`)
  );
  for (const { name, ref, repository: scope } of obsoleteRulesets) {
    if (scope !== undefined && scope !== repository) continue;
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
      include.length !== 1 || include[0] !== ref ||
      !Array.isArray(refName.exclude) || refName.exclude.length !== 0
    ) {
      throw new CliError(`Obsolete ruleset targets unexpected configuration; retained: ${name}`, 75);
    }
    if (managedRefs.has(ref)) {
      const replacement = rulesets.some((rule) => {
        const conditions = rule.conditions.ref_name;
        return isJsonRecord(conditions) && Array.isArray(conditions.include) && conditions.include.includes(ref);
      });
      if (!replacement) throw new CliError(`Obsolete ruleset has no verified replacement: ${name}`, 75);
    } else {
      // The branches endpoint redirects renamed branches to their new names.
      // Git refs establish whether the exact protected ref still exists.
      const branch = ref.slice("refs/heads/".length);
      const matches = await request("GET", `repos/${repository}/git/matching-refs/heads/${encodeURIComponent(branch)}`, token);
      if (!Array.isArray(matches) || matches.some((item) => !isJsonRecord(item) || typeof item.ref !== "string")) {
        throw new CliError(`Cannot verify obsolete ruleset branch: ${name}`, 75);
      }
      if (matches.some((item) => item.ref === ref)) {
        throw new CliError(`Obsolete ruleset still protects an existing branch: ${name}`, 75);
      }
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
  }
  return { protectionApplied: true };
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
      repositoryPolicy, undefined, "private", new Set()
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

  const token = process.env.GH_TOKEN ?? "";
  let archived = false;
  if (token) {
    validateRepositoryCapability(repository, repositoryPolicy, "pr");
    const queue = await readQueueConfiguration(repository, token, rulesets);
    archived = queue.archived;
    rulesets = managedRepositoryRulesets(
      rulesetPolicy, repository, controlRepository, repositoryPolicy, undefined, queue.visibility, queue.branches
    );
  }
  if (dryValue === "true") {
    console.log(
      JSON.stringify(
        {
          repository: payload,
          rulesets,
          queue_configuration_verified: Boolean(token),
          archived,
        },
        null,
        2
      )
    );
    return;
  }


  if (!token) {
    throw new CliError("GH_TOKEN is required", 2);
  }

  validateRepositoryCapability(repository, repositoryPolicy, "pr");
  if (archived) {
    console.log(`::notice::${repository} is archived; managed settings were not applied.`);
    await appendLines(process.env.GITHUB_OUTPUT, ["branch_protection_applied=false"]);
    await appendLines(process.env.GITHUB_STEP_SUMMARY, [
      `- ${repository}: archived; managed settings skipped`,
    ]);
    return;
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
    response.default_branch === findDefaultBranch(repository, rulesetPolicy)
  ) {
    const formalTags = formalTagProtection(
      readBetaReleasePolicy(),
      repository,
      repositoryPolicy,
      controlRepository
    );
    if (formalTags) rulesets.push(formalTags);
  }
  const { protectionApplied } = await applyRulesets(
    repository,
    token,
    response.private === true,
    rulesets,
    ghJson,
    obsoleteRulesets(rulesetPolicy)
  );
  await appendLines(process.env.GITHUB_OUTPUT, [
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
