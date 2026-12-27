import { isDeepStrictEqual } from "node:util";
import { rulesetPayloads, rulesetsForRepository } from "./apply-repository-settings.ts";
import {
  defaultBranch,
  isDefaultWorkflowRef,
  isLiveDefaultBranch,
  readBranchPolicy,
  resolveOrdinaryTargetBranch,
} from "./branch-publication-policy.ts";
import { getJsonString, isJsonRecord, type GithubReader } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";

export type ControlBranchEvent = {
  eventName: string;
  repository: string;
  ref: string;
  refType: string;
  defaultBranch: string;
  refProtected: boolean;
};

export type VerifiedControlBranch = {
  repository: string;
  branch: string;
  ref: string;
  sha: string;
  tree: string;
  rulesetId: number;
};

const controlEvents = new Set([
  "push",
  "schedule",
  "workflow_dispatch",
  "repository_dispatch",
  "workflow_run",
]);
const requiredControlRules = [
  "deletion",
  "non_fast_forward",
  "required_linear_history",
  "pull_request",
  "required_status_checks",
];

function unverified(message: string): never {
  throw new CliError(`Control branch identity is unverified: ${message}.`, 75);
}

function exactRefScope(value: unknown, ref: string): boolean {
  return isDeepStrictEqual(value, { ref_name: { include: [ref], exclude: [] } });
}

function orderedRules(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const types = value.map((rule) => getJsonString(rule, "type"));
  if (types.some((type) => !type) || new Set(types).size !== types.length) return undefined;
  return value.toSorted((left, right) =>
    getJsonString(left, "type").localeCompare(getJsonString(right, "type"))
  );
}

/**
 * Verify an event's trusted controller branch using GETs only. The caller must
 * supply the controller repository and policy from trusted configuration, not
 * from an event payload. This is an identity/protection proof, not authorization
 * for an operation or for a particular event SHA. The caller must still verify
 * provenance, inputs and operation-specific gates, and recheck as needed before
 * a write. PR and merge-group events intentionally have a different boundary.
 */
export async function verifyControlBranchIdentity(
  reader: Pick<GithubReader, "get">,
  controlRepository: string,
  event: ControlBranchEvent,
  policy: unknown = readBranchPolicy()
): Promise<VerifiedControlBranch> {
  if (
    event.repository !== controlRepository ||
    !controlEvents.has(event.eventName) ||
    event.refType !== "branch" ||
    event.refProtected !== true ||
    !isDefaultWorkflowRef({ GITHUB_REPOSITORY: controlRepository, GITHUB_REF: event.ref }, policy)
  ) {
    unverified("event is not a protected control branch event");
  }
  const branch = defaultBranch(controlRepository, policy);
  const ref = `refs/heads/${branch}`;
  if (event.defaultBranch !== branch || event.ref !== ref) {
    unverified("event and declared controller default differ");
  }

  const repositoryPath = `repos/${controlRepository}`;
  const branchPath = `${repositoryPath}/branches/${branch}`;
  const readActiveRepository = async (path: string): Promise<unknown> => {
    const value = await reader.get(path);
    if (!isJsonRecord(value) || value.full_name !== controlRepository ||
        value.archived !== false || value.disabled !== false) {
      unverified("live controller repository is inactive or undisclosed");
    }
    return value;
  };
  // Extend the existing governed-branch snapshot reader without modifying its
  // ordinary-target semantics or duplicating its metadata/SHA/tree checks.
  const snapshot = await resolveOrdinaryTargetBranch(async (path) => {
    if (path === repositoryPath) {
      const value = await readActiveRepository(path);
      if (!isJsonRecord(value) || value.default_branch !== branch) {
        unverified("live controller default differs or is unavailable");
      }
      return value;
    }
    if (path === branchPath) {
      const value = await reader.get(path);
      // `protected` includes ruleset-based protection, unlike the legacy
      // branch protection.enabled field. Verify the specific ruleset below.
      if (!isJsonRecord(value) || value.protected !== true) {
        unverified("live branch protection is absent or undisclosed");
      }
      return value;
    }
    unverified("unexpected branch lookup");
  }, controlRepository, policy);

  // Use the same pure policy projection as repository settings, including the
  // controller's required check publisher; never infer a gate from the event.
  const expected = rulesetsForRepository(
    rulesetPayloads(policy, controlRepository), controlRepository, controlRepository
  ).find((ruleset) => ruleset.branch === branch);
  const expectedRules = orderedRules(expected?.rules);
  if (!expected || expected.target !== "branch" || expected.enforcement !== "active" ||
      expected.bypass_actors.length !== 0 || !exactRefScope(expected.conditions, ref) ||
      !expectedRules || !requiredControlRules.every((type) =>
        expectedRules.some((rule) => getJsonString(rule, "type") === type))) {
    unverified("declared controller protection is incomplete");
  }
  const status = expectedRules.find((rule) => getJsonString(rule, "type") === "required_status_checks");
  const parameters = isJsonRecord(status) ? status.parameters : undefined;
  const checks = isJsonRecord(parameters) ? parameters.required_status_checks : undefined;
  if (!isJsonRecord(parameters) || parameters.strict_required_status_checks_policy !== true ||
      parameters.do_not_enforce_on_create !== false || !Array.isArray(checks) || checks.length !== 1 ||
      !isJsonRecord(checks[0]) || !getJsonString(checks[0], "context") ||
      !Number.isSafeInteger(checks[0].integration_id) || Number(checks[0].integration_id) <= 0) {
    unverified("declared controller merge gate is incomplete");
  }

  const list = await reader.get(`${repositoryPath}/rulesets?includes_parents=false&per_page=100`);
  if (!Array.isArray(list) || list.length >= 100 || list.some((entry) =>
    !isJsonRecord(entry) || !getJsonString(entry, "name") ||
    !Number.isSafeInteger(entry.id) || Number(entry.id) <= 0) ||
    new Set(list.map((entry) => isJsonRecord(entry) ? entry.id : undefined)).size !== list.length) {
    unverified("repository ruleset inventory is incomplete");
  }
  const matching = list.filter((entry) => getJsonString(entry, "name") === expected.name);
  if (matching.length !== 1 || !isJsonRecord(matching[0])) {
    unverified("declared controller ruleset identity is absent or ambiguous");
  }
  const id = Number(matching[0].id);
  const actual = await reader.get(`${repositoryPath}/rulesets/${id}?includes_parents=false`);
  if (!isJsonRecord(actual) || actual.id !== id || actual.name !== expected.name ||
      actual.source_type !== "Repository" || actual.source !== controlRepository ||
      actual.target !== expected.target || actual.enforcement !== expected.enforcement ||
      !Array.isArray(actual.bypass_actors) || actual.bypass_actors.length !== 0 ||
      (actual.current_user_can_bypass !== undefined && actual.current_user_can_bypass !== "never") ||
      !exactRefScope(actual.conditions, ref) ||
      !isDeepStrictEqual(orderedRules(actual.rules), expectedRules)) {
    unverified("live controller ruleset does not prove the declared protection");
  }

  // Catch a default-branch change during the evidence reads. No read-only
  // snapshot can make a later external side effect atomic.
  if (!await isLiveDefaultBranch(readActiveRepository, controlRepository, snapshot.branch)) {
    unverified("controller default changed during verification");
  }
  return { repository: controlRepository, ref, rulesetId: id, ...snapshot };
}
