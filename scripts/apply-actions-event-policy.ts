import { readFileSync } from "node:fs";
import { dirname, join, matchesGlob } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { isJsonRecord } from "./github-api.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const BRIDGE_WORKFLOW = ".github/workflows/notify-action-worker.yml";
export const POLICY_NAME = "Allow the approved Action Worker bridge events";
const TOKEN_ENV = ["AW_ADMIN_TOKEN", "GH_TOKEN"] as const;

export type ActionsEventPolicy = {
  id?: number;
  name?: string;
  enforcement?: string;
  conditions?: { workflow_path?: { include?: unknown; exclude?: unknown } };
  rules?: Array<{ type?: string; parameters?: { allowed_events?: unknown } }>;
};

export function policiesFrom(value: unknown): ActionsEventPolicy[] {
  const list = Array.isArray(value)
    ? value
    : isJsonRecord(value) && Array.isArray(value.policies)
      ? value.policies
      : undefined;
  if (!list) throw new CliError("GitHub Actions policy response is malformed.", 65);
  return list.filter(isJsonRecord) as ActionsEventPolicy[];
}

function matchesPath(patterns: unknown, workflowPath: string): boolean {
  return (
    Array.isArray(patterns) &&
    patterns.some(
      (pattern) =>
        typeof pattern === "string" &&
        (pattern === "~ALL" || pattern === workflowPath || matchesGlob(workflowPath, pattern))
    )
  );
}

export function targetsWorkflow(policy: ActionsEventPolicy, workflowPath: string): boolean {
  const paths = policy.conditions?.workflow_path;
  return matchesPath(paths?.include, workflowPath) && !matchesPath(paths?.exclude, workflowPath);
}

/** The workflow's own `on:` keys are the required event set; no event is implied here. */
export function requiredEvents(workflowText: string): string[] {
  let workflow: unknown;
  try {
    workflow = parse(workflowText);
  } catch {
    throw new CliError("Bridge workflow is malformed.", 65);
  }
  if (!isJsonRecord(workflow)) throw new CliError("Bridge workflow is malformed.", 65);
  const on = workflow.on;
  const events = isJsonRecord(on)
    ? Object.keys(on)
    : typeof on === "string"
      ? [on]
      : Array.isArray(on)
        ? on
        : [];
  if (
    events.length === 0 ||
    events.some((event) => typeof event !== "string" || !/^[a-z][a-z0-9_]*$/.test(event))
  ) {
    throw new CliError("Bridge workflow events are invalid.", 65);
  }
  return [...new Set(events as string[])].sort();
}

export function allowedEvents(policy: ActionsEventPolicy): string[] {
  const rule = (policy.rules ?? []).find((item) => item.type === "restrict_action_events");
  const events = rule?.parameters?.allowed_events;
  return Array.isArray(events) ? events.filter((event): event is string => typeof event === "string") : [];
}

/**
 * Adds only missing events to the existing allowlist. Other events and every
 * other policy field are preserved: an allowlist is never narrowed here.
 */
export function allowEvents(
  policy: ActionsEventPolicy,
  events: readonly string[]
): { policy: ActionsEventPolicy; added: string[] } {
  const existing = allowedEvents(policy);
  const added = events.filter((event) => !existing.includes(event));
  if (added.length === 0) return { policy, added };
  const rules = structuredClone(policy.rules ?? []);
  const index = rules.findIndex((item) => item.type === "restrict_action_events");
  if (index < 0) {
    rules.push({ type: "restrict_action_events", parameters: { allowed_events: [...events] } });
  } else {
    const rule = rules[index]!;
    rule.parameters = {
      ...rule.parameters,
      allowed_events: [...existing, ...added],
    };
  }
  return { policy: { ...policy, rules }, added };
}

export function policyPayload(policy: ActionsEventPolicy): Record<string, unknown> {
  const paths = policy.conditions?.workflow_path;
  return {
    name: policy.name || POLICY_NAME,
    enforcement: policy.enforcement || "active",
    conditions: {
      workflow_path: {
        include: Array.isArray(paths?.include) ? paths.include : [BRIDGE_WORKFLOW],
        exclude: Array.isArray(paths?.exclude) ? paths.exclude : [],
      },
    },
    rules: policy.rules ?? [],
  };
}

type ApiResult = { status: number; value: unknown };

async function api(method: string, path: string, body?: unknown): Promise<ApiResult> {
  const token = TOKEN_ENV.map((name) => process.env[name] ?? "").find(Boolean) ?? "";
  if (!token) throw new CliError("Administrative GitHub token is unavailable.", 77);
  const response = await fetch(`https://api.github.com/${path}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2026-03-10",
      "User-Agent": "fongap-labs-actions-policy",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const text = await response.text();
  let value: unknown = null;
  try {
    value = text ? (JSON.parse(text) as unknown) : null;
  } catch {
    value = null;
  }
  return { status: response.status, value };
}

function unavailable(result: ApiResult): boolean {
  return result.status === 403 || result.status === 404;
}

type ScopeResult = "verified" | "updated" | "unavailable" | "unverified";

function summarize(policy: ActionsEventPolicy): string {
  return [
    `id=${policy.id ?? "missing"}`,
    `enforcement=${policy.enforcement ?? "missing"}`,
    `events=${allowedEvents(policy).join("|") || "none"}`,
  ].join(" ");
}

function describe(value: unknown): string {
  if (!isJsonRecord(value)) return "{}";
  const message = value.message;
  return typeof message === "string" ? message.slice(0, 200) : JSON.stringify(value).slice(0, 200);
}

/** The policy list is paginated; a created policy may not be on page one. */
async function listPolicies(listPath: string): Promise<{
  policies: ActionsEventPolicy[];
  status: number;
  totalCount?: number;
}> {
  const policies: ActionsEventPolicy[] = [];
  for (let page = 1; page <= 20; page += 1) {
    const listed = await api("GET", `${listPath}?per_page=100&page=${page}`);
    if (listed.status !== 200) return { policies, status: listed.status };
    const pageItems = policiesFrom(listed.value);
    policies.push(...pageItems);
    if (pageItems.length < 100) {
      const totalCount =
        isJsonRecord(listed.value) && typeof listed.value.total_count === "number"
          ? listed.value.total_count
          : undefined;
      return { policies, status: 200, totalCount };
    }
  }
  return { policies, status: 200 };
}

async function readPolicy(
  listPath: string,
  id: number
): Promise<ActionsEventPolicy | undefined> {
  const read = await api("GET", `${listPath}/${id}`);
  if (read.status !== 200) {
    console.log(`${listPath}/${id}: read-back HTTP ${read.status}.`);
    return undefined;
  }
  return isJsonRecord(read.value) ? (read.value as ActionsEventPolicy) : undefined;
}

async function reconcileScope(
  scope: string,
  listPath: string,
  events: readonly string[]
): Promise<ScopeResult> {
  const listed = await listPolicies(listPath);
  if (unavailable({ status: listed.status, value: null })) return "unavailable";
  if (listed.status !== 200) {
    throw new CliError(`Actions policy read failed for ${scope}: HTTP ${listed.status}.`, 75);
  }
  const policies = listed.policies.filter(
    (policy) => targetsWorkflow(policy, BRIDGE_WORKFLOW) || policy.name === POLICY_NAME
  );
  const paths = (policy: ActionsEventPolicy): string => {
    const workflow = policy.conditions?.workflow_path;
    const include = Array.isArray(workflow?.include) ? workflow.include.join("|") : "";
    return include || "all";
  };
  console.log(
    `${scope}: ${listed.policies.length}/${listed.totalCount ?? "?"} policies: ${listed.policies
      .map((policy) => `${summarize(policy)} paths=${paths(policy)}`)
      .join("; ") || "none"}.`
  );
  const ids = new Set<number>(policies.flatMap((policy) => (policy.id === undefined ? [] : [policy.id])));
  let changed = false;
  if (policies.length === 0) {
    const created = await api("POST", listPath, policyPayload({}));
    console.log(`${scope}: create HTTP ${created.status} ${describe(created.value)}.`);
    if (created.status !== 200 && created.status !== 201) {
      return unavailable(created) ? "unavailable" : "unverified";
    }
    const id = isJsonRecord(created.value) ? created.value.id : undefined;
    if (typeof id !== "number" || !Number.isSafeInteger(id)) {
      console.log(`${scope}: created policy has no identity.`);
      return "unverified";
    }
    ids.add(id);
    changed = true;
  } else {
    for (const policy of policies) {
      const { policy: updated, added } = allowEvents(policy, events);
      if (added.length === 0) continue;
      if (policy.id === undefined) {
        console.log(`${scope}: policy identity is missing; cannot update.`);
        return "unverified";
      }
      const written = await api("PUT", `${listPath}/${policy.id}`, policyPayload(updated));
      console.log(
        `${scope}: update ${policy.id} (+${added.join("|")}) HTTP ${written.status} ${describe(written.value)}.`
      );
      if (written.status !== 200) {
        return unavailable(written) ? "unavailable" : "unverified";
      }
      changed = true;
    }
  }
  if (ids.size === 0) return "unverified";
  let complete = true;
  for (const id of ids) {
    const policy = await readPolicy(listPath, id);
    console.log(`${scope}: policy ${id} read-back ${policy ? summarize(policy) : "missing"}.`);
    if (!policy || !events.every((event) => allowedEvents(policy).includes(event))) {
      complete = false;
    }
  }
  if (!complete) return "unverified";
  return changed ? "updated" : "verified";
}

function managedRepositories(): string[] {
  const configured = process.env.MANAGED_REPOSITORIES ?? "";
  if (configured.trim()) {
    try {
      const parsed: unknown = JSON.parse(configured);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
        return parsed as string[];
      }
    } catch {
      // Fall through to the versioned policy file.
    }
    throw new CliError("Managed repository list is malformed.", 65);
  }
  const access: unknown = JSON.parse(
    readFileSync(join(ROOT, "policies/repository-access.json"), "utf8")
  );
  if (!isJsonRecord(access) || !isJsonRecord(access.grants)) {
    throw new CliError("Repository access policy is malformed.", 65);
  }
  return Object.keys(access.grants);
}

async function main(): Promise<void> {
  const events = requiredEvents(readFileSync(join(ROOT, "templates/bridge/notify-action-worker.yml"), "utf8"));
  const organization = (
    JSON.parse(readFileSync(join(ROOT, "policies/repository-access.json"), "utf8")) as {
      organization?: string;
    }
  ).organization;
  if (!organization || !/^[A-Za-z0-9_.-]+$/.test(organization)) {
    throw new CliError("Organization identity is unavailable.", 65);
  }
  const results: string[] = [];
  const organizationResult = await reconcileScope(
    `organization ${organization}`,
    `orgs/${organization}/actions/policies`,
    events
  );
  results.push(`organization=${organizationResult}`);
  if (organizationResult === "unavailable" || organizationResult === "unverified") {
    console.log("Organization Actions policy is not authoritative; reconciling repository policies.");
    for (const repository of managedRepositories()) {
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
        throw new CliError("Managed repository identity is invalid.", 65);
      }
      const result = await reconcileScope(
        `repository ${repository}`,
        `repos/${repository}/actions/policies`,
        events
      );
      results.push(`${repository}=${result}`);
    }
  }
  console.log(`Actions event policy: ${results.join(", ")}.`);
  if (!results.some((result) => result.endsWith("=verified") || result.endsWith("=updated"))) {
    throw new CliError(
      "No Actions event policy could be verified. An organization administrator must allow " +
        `these events for ${BRIDGE_WORKFLOW}: ${events.join(", ")}.`,
      77
    );
  }
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
