import { isDefaultWorkflowRef } from "./branch-publication-policy.ts";
import { appendFileSync } from "node:fs";
import type { JsonReader } from "./ci-evidence.ts";
import {
  GithubHttpError,
  GithubReader,
  getJsonNumber,
  getJsonString,
  isJsonRecord,
} from "./github-api.ts";
import { type RepairIssueLink, resolveRepairIssueLinks } from "./repair-issue-binding.ts";
import { CliError, isMain } from "./runtime-command.ts";

const REPOSITORY = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;
const OWNER = /^[a-z0-9-]{1,39}$/;
const SHA = /^[a-f0-9]{40}$/;
const PAGE_SIZE = 100;
const MAX_REPOSITORIES = 500;
const MAX_FAILURES_PER_STATUS = 300;
// Limit in-memory candidates before an entire organization scan has been certified.
const MAX_CANDIDATES_PER_SCAN = 3_000;
const CONCLUSIONS = ["failure", "timed_out"] as const;

export interface FailedRunCandidate {
  readonly repository: string;
  readonly is_private: boolean;
  readonly run_id: number;
  readonly head_sha: string;
  readonly conclusion: (typeof CONCLUSIONS)[number];
  readonly created_at: string;
  readonly workflow_path: string;
}

export interface DiscoverySummary {
  readonly repositories_scanned: number;
  readonly failures_found: number;
}

type InstalledRepository = {
  readonly name: string;
  readonly is_private: boolean;
};

function safeCount(value: unknown, limit: number): number {
  if (!isJsonRecord(value) || typeof value.total_count !== "number") {
    throw new CliError("Invalid GitHub discovery response.", 65);
  }
  const count = getJsonNumber(value, "total_count");
  if (!Number.isSafeInteger(count) || count < 0 || count > limit) {
    throw new CliError("GitHub discovery exceeds its bounded scan budget.", 75);
  }
  return count;
}

function pageItems(value: unknown, field: string): unknown[] {
  const items = isJsonRecord(value) ? value[field] : undefined;
  if (!Array.isArray(items) || items.length > PAGE_SIZE) {
    throw new CliError("Invalid GitHub discovery page.", 65);
  }
  return items;
}

async function installedRepositories(
  reader: JsonReader,
  owner: string
): Promise<InstalledRepository[]> {
  const repositories: InstalledRepository[] = [];
  let expectedCount: number | null = null;
  const names = new Set<string>();
  for (let page = 1; page <= Math.ceil(MAX_REPOSITORIES / PAGE_SIZE) + 1; page += 1) {
    const result = await reader.get(`installation/repositories?per_page=${PAGE_SIZE}&page=${page}`);
    const total = safeCount(result, MAX_REPOSITORIES);
    if (expectedCount !== null && total !== expectedCount) {
      throw new CliError("GitHub App installation inventory changed during discovery.", 75);
    }
    expectedCount = total;
    const items = pageItems(result, "repositories");
    if (names.size + items.length > total) {
      throw new CliError("GitHub App inventory page count is inconsistent.", 65);
    }
    for (const item of items) {
      if (
        !isJsonRecord(item) ||
        typeof item.private !== "boolean" ||
        typeof item.archived !== "boolean" ||
        typeof item.disabled !== "boolean"
      ) {
        throw new CliError("GitHub App installation repository metadata is invalid.", 65);
      }
      const name = getJsonString(item, "full_name").toLowerCase();
      const repoOwner = getJsonString(item.owner, "login").toLowerCase();
      if (!REPOSITORY.test(name) || repoOwner !== owner || !name.startsWith(`${owner}/`)) {
        throw new CliError("GitHub App inventory includes an invalid repository scope.", 77);
      }
      if (names.has(name)) throw new CliError("Duplicate GitHub App repository in inventory.", 65);
      names.add(name);
      if (!item.archived && !item.disabled) {
        repositories.push({ name, is_private: item.private });
      }
    }
    if (names.size === total) return repositories;
    if (items.length !== PAGE_SIZE) {
      throw new CliError("GitHub App inventory was truncated before the final page.", 75);
    }
  }
  throw new CliError("GitHub App installation inventory pagination exhausted.", 75);
}

async function scanFailures(
  reader: JsonReader,
  repository: InstalledRepository,
  since: string,
  onCandidate: (candidate: FailedRunCandidate) => Promise<void> | void
): Promise<number> {
  let count = 0;
  const observed = new Set<number>();
  for (const conclusion of CONCLUSIONS) {
    let expectedCount: number | null = null;
    let received = 0;
    const created = encodeURIComponent(`>=${since}`);
    for (let page = 1; page <= Math.ceil(MAX_FAILURES_PER_STATUS / PAGE_SIZE); page += 1) {
      const result = await reader.get(
        `repos/${repository.name}/actions/runs?status=${conclusion}&created=${created}&per_page=${PAGE_SIZE}&page=${page}`
      );
      const total = safeCount(result, MAX_FAILURES_PER_STATUS);
      if (expectedCount !== null && total !== expectedCount) {
        throw new CliError("GitHub workflow inventory changed during discovery.", 75);
      }
      expectedCount = total;
      const runs = pageItems(result, "workflow_runs");
      if (received + runs.length > total) {
        throw new CliError("GitHub workflow inventory page count is inconsistent.", 65);
      }
      for (const run of runs) {
        if (!isJsonRecord(run)) {
          throw new CliError("GitHub discovery workflow result is invalid.", 65);
        }
        const id = getJsonNumber(run, "id");
        const headSha = getJsonString(run, "head_sha");
        const source = getJsonString(run.repository, "full_name").toLowerCase();
        const createdAt = getJsonString(run, "created_at");
        const path = getJsonString(run, "path");
        const repositoryWorkflow = path.startsWith(".github/workflows/") && /\.ya?ml$/.test(path);
        // GitHub reports its managed Dependabot workflow as a dynamic path.
        // This recognizes inventory evidence only; it grants no repair authority.
        const dependabotWorkflow =
          path === "dynamic/dependabot/dependabot-updates" &&
          getJsonString(run, "event") === "dynamic" &&
          getJsonString(run.actor, "login") === "dependabot[bot]";
        if (
          !Number.isSafeInteger(id) ||
          id <= 0 ||
          !SHA.test(headSha) ||
          source !== repository.name ||
          getJsonString(run, "conclusion") !== conclusion ||
          getJsonString(run, "status") !== "completed" ||
          !(repositoryWorkflow || dependabotWorkflow) ||
          !Number.isFinite(Date.parse(createdAt)) ||
          Date.parse(createdAt) < Date.parse(since)
        ) {
          throw new CliError("GitHub discovery failure run has inconsistent provenance.", 75);
        }
        if (observed.has(id)) {
          throw new CliError("Duplicate GitHub workflow run in discovery pages.", 75);
        }
        observed.add(id);
        await onCandidate({
          repository: repository.name,
          is_private: repository.is_private,
          run_id: id,
          head_sha: headSha,
          conclusion,
          created_at: createdAt,
          workflow_path: path,
        });
        count += 1;
      }
      received += runs.length;
      if (received === total) break;
      if (runs.length !== PAGE_SIZE || page === Math.ceil(MAX_FAILURES_PER_STATUS / PAGE_SIZE)) {
        throw new CliError("GitHub workflow inventory is incomplete.", 75);
      }
    }
  }
  return count;
}

/**
 * Enumerate currently GitHub-App-accessible repositories without a maintained
 * repo list. Failures are candidates, not verified root causes. Never print
 * private repository or run identifiers in public logs.
 */
export async function discoverFailedRuns(
  reader: JsonReader,
  owner: string,
  since: string,
  onCandidate: (candidate: FailedRunCandidate) => Promise<void> | void
): Promise<DiscoverySummary> {
  const normalizedOwner = owner.trim().toLowerCase();
  if (
    !OWNER.test(normalizedOwner) ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(since) ||
    !Number.isFinite(Date.parse(since))
  ) {
    throw new CliError("Repair discovery scope or UTC cutoff is invalid.", 65);
  }
  const repositories = await installedRepositories(reader, normalizedOwner);
  // Discovery must be fail-closed as a batch. Never admit a candidate while
  // another repository or results page may still fail with 403, quota errors,
  // inconsistent inventory or an incomplete page. This prevents the upcoming
  // durable-ledger admission step from observing an uncertified partial scan.
  const candidates: FailedRunCandidate[] = [];
  for (const repository of repositories) {
    await scanFailures(reader, repository, since, (candidate) => {
      if (candidates.length >= MAX_CANDIDATES_PER_SCAN) {
        throw new CliError("Repair discovery candidate budget exceeded; no scan is certified.", 75);
      }
      candidates.push(candidate);
    });
  }
  // Callback side effects are outside discovery's transaction boundary.
  // At this point every scanned repository and page has been validated.
  for (const candidate of candidates) {
    await onCandidate(candidate);
  }
  return { repositories_scanned: repositories.length, failures_found: candidates.length };
}

const CONTROL_REPOSITORY = "fongap-labs/action-worker";

/**
 * A read-only plan for the public control repository. Private findings are
 * deliberately excluded; no Issue is created and no ledger Git Ref is written.
 */
export async function findPublicRepairIssueLinks(
  reader: JsonReader,
  failures: readonly FailedRunCandidate[]
): Promise<{
  public_candidates: number;
  links: readonly RepairIssueLink[];
  unlinked_run_ids: readonly number[];
}> {
  const publicCandidates = failures.filter(
    (failure) => failure.repository === CONTROL_REPOSITORY && !failure.is_private
  );
  const links = await resolveRepairIssueLinks(
    reader,
    CONTROL_REPOSITORY,
    publicCandidates.map((failure) => ({
      run_id: failure.run_id,
      head_sha: failure.head_sha,
    }))
  );
  const linkedRuns = new Set(links.map((link) => link.run_id));
  return {
    public_candidates: publicCandidates.length,
    links,
    unlinked_run_ids: publicCandidates
      .filter((failure) => !linkedRuns.has(failure.run_id))
      .map((failure) => failure.run_id)
      .sort((a, b) => b - a),
  };
}

export function publicRepairIssueSummary(
  publicCandidates: number,
  links: readonly RepairIssueLink[],
  unlinkedRunIds: readonly number[]
): string {
  const rows = links
    .slice(0, 20)
    .map(
      (link) =>
        `| [#${link.issue_number}](https://github.com/${CONTROL_REPOSITORY}/issues/${link.issue_number}) | [#${link.run_id}](https://github.com/${CONTROL_REPOSITORY}/actions/runs/${link.run_id}) |`
    );
  return [
    "### Public repair Issue associations (read-only)",
    "",
    `Checked public control-repository candidates: ${publicCandidates}; uniquely linked Issues: ${links.length}.`,
    `Public failures without an associated open Issue: ${unlinkedRunIds.length}.`,
    "Markers are association hints, not diagnosis or permission to repair.",
    "",
    "| Existing Issue | Failed Actions run |",
    "| --- | --- |",
    ...rows,
    ...(links.length > rows.length
      ? ["", `Additional associations not displayed: ${links.length - rows.length}.`]
      : []),
    "",
    "### Public failed runs without an associated open Issue",
    "",
    ...unlinkedRunIds
      .slice(0, 20)
      .map((id) => `- [#${id}](https://github.com/${CONTROL_REPOSITORY}/actions/runs/${id})`),
    ...(unlinkedRunIds.length > 20
      ? [`Additional unlinked runs not displayed: ${unlinkedRunIds.length - 20}.`]
      : []),
    "",
  ].join("\n");
}

async function main(): Promise<void> {
  const control = process.env.GITHUB_REPOSITORY ?? "";
  const owner = process.env.GITHUB_REPOSITORY_OWNER ?? "";
  const token = process.env.AW_INVENTORY_TOKEN ?? "";
  if (
    control !== "fongap-labs/action-worker" ||
    !isDefaultWorkflowRef() ||
    process.env.GITHUB_EVENT_NAME !== "schedule" ||
    !token
  ) {
    throw new CliError(
      "Repair discovery requires the trusted default branch and an App inventory token.",
      77
    );
  }
  const reader = new GithubReader(process.env.GITHUB_API_URL ?? "https://api.github.com", token, {
    attemptLimit: 2,
  });
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const candidates: FailedRunCandidate[] = [];
  const summary = await discoverFailedRuns(reader, owner, since, (candidate) => {
    if (candidate.repository === CONTROL_REPOSITORY && !candidate.is_private) {
      candidates.push(candidate);
    }
  });
  const issueToken = process.env.AW_REPAIR_ISSUE_READ_TOKEN ?? "";
  if (!issueToken) throw new CliError("Repair Issue matching requires a scoped read token.", 77);
  const issueReader = new GithubReader(
    process.env.GITHUB_API_URL ?? "https://api.github.com",
    issueToken,
    { attemptLimit: 2 }
  );
  const linked = await findPublicRepairIssueLinks(issueReader, candidates);
  const summaryPath = process.env.GITHUB_STEP_SUMMARY ?? "";
  if (summaryPath) {
    appendFileSync(
      summaryPath,
      [
        "## Organization repair discovery (read-only)",
        "",
        `Repositories scanned: ${summary.repositories_scanned}; failure candidates: ${summary.failures_found}.`,
        "Private findings are included in aggregate counts only.",
        "",
        publicRepairIssueSummary(linked.public_candidates, linked.links, linked.unlinked_run_ids),
      ].join("\n")
    );
  }
  console.log(
    JSON.stringify({
      ...summary,
      public_candidates: linked.public_candidates,
      public_issue_links: linked.links.length,
      public_unlinked_runs: linked.unlinked_run_ids.length,
    })
  );
}

/**
 * Public control logs must not include private repository or run paths, even
 * when the API reports a 403 or times out. Only a fixed classification is
 * printed so a live failure stays diagnosable without leaking identities.
 */
export function safeDiscoveryFailure(error: unknown): string {
  if (error instanceof GithubHttpError) {
    return `::error::Repair discovery did not complete (HTTP ${error.status}, ${error.kind}); no inventory is certified.`;
  }
  if (error instanceof CliError) {
    // Only exact, locally defined messages are translated. Never print an
    // external/private error body or repository identity.
    const reasons: Record<string, string> = {
      "GitHub discovery exceeds its bounded scan budget.": "SCAN_BUDGET",
      "GitHub App installation inventory changed during discovery.": "INSTALLATION_CHANGED",
      "GitHub App inventory was truncated before the final page.": "INSTALLATION_TRUNCATED",
      "GitHub App installation inventory pagination exhausted.": "INSTALLATION_PAGINATION",
      "GitHub workflow inventory changed during discovery.": "RUNS_CHANGED",
      "GitHub discovery failure run has inconsistent provenance.": "RUN_PROVENANCE",
      "Duplicate GitHub workflow run in discovery pages.": "RUN_DUPLICATE",
      "GitHub workflow inventory is incomplete.": "RUNS_INCOMPLETE",
      "Repair discovery candidate budget exceeded; no scan is certified.": "CANDIDATE_BUDGET",
    };
    const reason = Object.hasOwn(reasons, error.message) ? reasons[error.message] : "UNCLASSIFIED";
    return `::error::Repair discovery did not complete (exit ${error.exitCode}, ${reason}); no inventory is certified.`;
  }
  return "::error::Repair discovery did not complete; no inventory is certified.";
}

if (isMain(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(safeDiscoveryFailure(error));
    process.exitCode = 1;
  });
}
