import { createHash } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import {
  type DependencyPolicy,
  parseDependencyPolicy,
} from "./dependency-version-policy.ts";
import { handleError, isMain } from "./runtime-command.ts";
import {
  createToolchainDiscoveryStateStore,
  persistToolchainDiscoveryDedupe,
} from "./toolchain-release-state.ts";

type ReleasePolicy = "patch-candidate" | "observe-only";
export type ToolchainReleaseObservation = {
  tool: string;
  source: string;
  authority: "official" | "central_fork";
  current_version: string;
  latest_release_version: string;
  decision: "current" | "candidate" | "observe";
  candidate_version: string | null;
  candidate_id: string | null;
  approval_required: boolean;
  reason: string;
};
export type ToolchainDiscoveryFailure = {
  tool: string;
  source: string;
  code: string;
  fingerprint: string;
};
export type ToolchainSecurityCheck = {
  tool: string;
  current_version: string | null;
  source: string;
  status:
    | "clear"
    | "advisories_found"
    | "security_release_found"
    | "unavailable"
    | "uncovered";
  advisory_ids: string[];
  severity_by_id: Record<string, "low" | "moderate" | "high" | "critical" | "unknown">;
  patched_versions: string[];
  reason: string | null;
};
export type ToolchainReleaseReport = {
  schema_version: 1;
  policy_sha256: string;
  discovered_on: string;
  status: "complete" | "partial";
  observations: ToolchainReleaseObservation[];
  failures: ToolchainDiscoveryFailure[];
  security_checks: ToolchainSecurityCheck[];
};

const nodeIndex = "https://nodejs.org/dist/index.json";
const nodeSchedule = "https://raw.githubusercontent.com/nodejs/Release/main/schedule.json";
const pythonIndex = "https://www.python.org/ftp/python/";
const pnpmLatest = "https://api.github.com/repos/pnpm/pnpm/releases/latest";
// Action Worker currently consumes this pinned fork, so its release is reported
// separately from the upstream project's official release channel.
const actionlintLatest = "https://api.github.com/repos/kjanat/actionlint/releases/latest";
const rustStable = "https://static.rust-lang.org/dist/channel-rust-stable.toml";
const wranglerLatest = "https://registry.npmjs.org/wrangler/latest";
const typescriptLatest = "https://registry.npmjs.org/typescript/latest";
const biomeLatest = "https://registry.npmjs.org/@biomejs%2fbiome/latest";
const tauriCliLatest = "https://registry.npmjs.org/@tauri-apps%2fcli/latest";
const viteReactPluginLatest = "https://registry.npmjs.org/@vitejs%2fplugin-react/latest";
const githubAdvisories = "https://api.github.com/advisories";
// PSF publishes CPython advisories as GIT ranges (not PyPI packages).
// OSV's documented GIT tag query indexes that upstream database.
const pythonAdvisories = "https://api.osv.dev/v1/query";
const pythonRepository = "https://github.com/python/cpython";

const securityPackages: Array<{ tool: string; ecosystem: string; packageName: string }> = [
  { tool: "tool:pnpm", ecosystem: "npm", packageName: "pnpm" },
  { tool: "tool:wrangler", ecosystem: "npm", packageName: "wrangler" },
  { tool: "tool:actionlint", ecosystem: "go", packageName: "github.com/kjanat/actionlint" },
  { tool: "npm:typescript", ecosystem: "npm", packageName: "typescript" },
  { tool: "npm:@biomejs/biome", ecosystem: "npm", packageName: "@biomejs/biome" },
  { tool: "npm:@playwright/mcp", ecosystem: "npm", packageName: "@playwright/mcp" },
  { tool: "npm:@tauri-apps/cli", ecosystem: "npm", packageName: "@tauri-apps/cli" },
  { tool: "npm:@vitejs/plugin-react", ecosystem: "npm", packageName: "@vitejs/plugin-react" },
  { tool: "npm:@types/node", ecosystem: "npm", packageName: "@types/node" },
  { tool: "npm:linguist-js", ecosystem: "npm", packageName: "linguist-js" },
  { tool: "npm:ajv", ecosystem: "npm", packageName: "ajv" },
  { tool: "npm:ajv-formats", ecosystem: "npm", packageName: "ajv-formats" },
  { tool: "npm:vite", ecosystem: "npm", packageName: "vite" },
];

const securityUncoveredTools = ["tool:rust"];

type JsonRecord = Record<string, unknown>;
type ExactVersion = { major: number; minor: number; patch: number; text: string };
type NodeScheduleEntry = { major: number; lts: string; end: string };
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

class DiscoveryError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "DiscoveryError";
    this.code = code;
  }
}

async function fetchText(url: string, fetcher: FetchLike, payload?: JsonRecord): Promise<string> {
  let response: Response;
  try {
    response = await fetcher(url, {
      headers: {
        Accept: url.includes("api.github.com") ? "application/vnd.github+json" : "application/json, text/html, text/plain",
        "User-Agent": "action-worker-toolchain-release-discovery",
        ...(url.includes("api.github.com") ? { "X-GitHub-Api-Version": "2022-11-28" } : {}),
        ...(payload ? { "Content-Type": "application/json" } : {}),
      },
      ...(payload ? { method: "POST", body: JSON.stringify(payload) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new DiscoveryError("source_unavailable");
  }
  if (!response.ok) throw new DiscoveryError(`http_${response.status}`);
  let text: string;
  try {
    text = await response.text();
  } catch {
    throw new DiscoveryError("source_unavailable");
  }
  if (Buffer.byteLength(text, "utf8") > 8 * 1024 * 1024) {
    throw new DiscoveryError("response_too_large");
  }
  return text;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseVersion(value: string): ExactVersion | undefined {
  const match = /^(?:v)?(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!match?.[1] || !match[2] || !match[3]) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    text: `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}`,
  };
}

export function compareExactVersions(left: string, right: string): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) throw new DiscoveryError("invalid_version");
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

function newest(versions: readonly string[]): string | undefined {
  return [...versions].sort((a, b) => compareExactVersions(b, a))[0];
}

function validIsoDate(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value + "T00:00:00Z"))
  );
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DiscoveryError("invalid_json");
  }
}

export function selectPreviousSupportedNodeLts(
  releases: unknown,
  schedules: unknown,
  today: string
): string {
  if (!validIsoDate(today) || !Array.isArray(releases) || !isRecord(schedules)) {
    throw new DiscoveryError("invalid_release_data");
  }
  const todayMs = Date.parse(today + "T00:00:00Z");
  const supportFloorDate = new Date(todayMs);
  supportFloorDate.setUTCMonth(supportFloorDate.getUTCMonth() + 6);
  const supportFloor = supportFloorDate.getTime();
  const active: NodeScheduleEntry[] = [];
  for (const [key, entry] of Object.entries(schedules)) {
    const major = /^v(\d+)$/.exec(key)?.[1];
    if (
      !major ||
      !isRecord(entry) ||
      typeof entry.codename !== "string" ||
      !validIsoDate(entry.lts) ||
      !validIsoDate(entry.end) ||
      Date.parse(entry.lts + "T00:00:00Z") > todayMs ||
      Date.parse(entry.end + "T00:00:00Z") < supportFloor
    ) {
      continue;
    }
    active.push({ major: Number(major), lts: entry.codename, end: entry.end });
  }
  active.sort((a, b) => b.major - a.major);
  const target = active[Math.min(1, active.length - 1)];
  if (!target) throw new DiscoveryError("no_supported_node_lts");

  const candidates = releases.flatMap((item) => {
    if (!isRecord(item) || typeof item.version !== "string" || item.lts !== target.lts) {
      return [];
    }
    const version = parseVersion(item.version);
    return version?.major === target.major ? [version.text] : [];
  });
  const result = newest(candidates);
  if (!result) throw new DiscoveryError("node_lts_release_missing");
  return result;
}

export function selectPythonPatch(indexHtml: string, currentVersion: string): string {
  const current = parseVersion(currentVersion);
  if (!current) throw new DiscoveryError("invalid_version");
  const versions = [...indexHtml.matchAll(/href=["'](\d+\.\d+\.\d+)\/["']/g)].flatMap(
    (match) => {
      const value = match[1];
      const version = value ? parseVersion(value) : undefined;
      return version?.major === current.major && version.minor === current.minor
        ? [version.text]
        : [];
    }
  );
  const result = newest(versions);
  if (!result) throw new DiscoveryError("python_release_missing");
  return result;
}

export function selectNodeSecurityPatches(releases: unknown, currentVersion: string): string[] {
  const current = parseVersion(currentVersion);
  if (!current || !Array.isArray(releases)) throw new DiscoveryError("invalid_release_data");
  const patches = new Set<string>();
  for (const item of releases) {
    if (
      !isRecord(item) ||
      typeof item.version !== "string" ||
      (item.security !== undefined && typeof item.security !== "boolean")
    ) {
      throw new DiscoveryError("invalid_release_data");
    }
    const version = parseVersion(item.version);
    if (
      item.security === true &&
      version?.major === current.major &&
      compareExactVersions(version.text, current.text) > 0
    ) {
      patches.add(version.text);
    }
  }
  return [...patches].sort(compareExactVersions);
}

export function parseRustStableVersion(channel: string): string {
  const section = /^\[pkg\.rustc\]\s*([\s\S]*?)(?=^\[|\s*$)/m.exec(channel)?.[1];
  const value = section ? /^version\s*=\s*"(\d+\.\d+\.\d+)(?:\s|")/m.exec(section)?.[1] : undefined;
  if (!value || !parseVersion(value)) throw new DiscoveryError("rust_release_missing");
  return value;
}

export function parseGitHubLatestRelease(value: unknown): string {
  if (
    !isRecord(value) ||
    value.draft !== false ||
    value.prerelease !== false ||
    typeof value.tag_name !== "string"
  ) {
    throw new DiscoveryError("invalid_release_data");
  }
  const version = parseVersion(value.tag_name);
  if (!version) throw new DiscoveryError("invalid_release_data");
  return version.text;
}

export function parseNpmLatestRelease(value: unknown, expectedName: string): string {
  if (!isRecord(value) || value.name !== expectedName || typeof value.version !== "string") {
    throw new DiscoveryError("invalid_release_data");
  }
  const version = parseVersion(value.version);
  if (!version) throw new DiscoveryError("invalid_release_data");
  return version.text;
}

export function githubAdvisoryQueryUrl(
  ecosystem: string,
  packageName: string,
  version: string,
): string {
  const url = new URL(githubAdvisories);
  url.searchParams.set("ecosystem", ecosystem);
  url.searchParams.set("affects", `${packageName}@${version}`);
  url.searchParams.set("is_withdrawn", "false");
  url.searchParams.set("per_page", "100");
  return url.toString();
}

function parseGithubAdvisories(
  value: unknown,
  packageName: string,
): {
  advisory_ids: string[];
  severity_by_id: Record<string, "low" | "moderate" | "high" | "critical" | "unknown">;
  patched_versions: string[];
} {
  if (!Array.isArray(value)) throw new DiscoveryError("invalid_advisory_data");
  const ids: string[] = [];
  const severityById: Record<string, "low" | "moderate" | "high" | "critical" | "unknown"> = {};
  const patchedVersions = new Set<string>();
  for (const item of value) {
    if (!isRecord(item) || typeof item.ghsa_id !== "string" || !/^GHSA-[23456789CFGHJMPQRVWX]{4}-[23456789CFGHJMPQRVWX]{4}-[23456789CFGHJMPQRVWX]{4}$/.test(item.ghsa_id)) {
      throw new DiscoveryError("invalid_advisory_data");
    }
    if (item.withdrawn_at !== undefined && item.withdrawn_at !== null && typeof item.withdrawn_at !== "string") {
      throw new DiscoveryError("invalid_advisory_data");
    }
    if (item.withdrawn_at) continue;
    if (!Array.isArray(item.vulnerabilities)) throw new DiscoveryError("invalid_advisory_data");
    ids.push(item.ghsa_id);
    const severity = typeof item.severity === "string" ? item.severity.toLowerCase() : "unknown";
    severityById[item.ghsa_id] = ["low", "moderate", "high", "critical"].includes(severity)
      ? severity as "low" | "moderate" | "high" | "critical"
      : "unknown";
    for (const vulnerability of item.vulnerabilities) {
      if (!isRecord(vulnerability) || !isRecord(vulnerability.package)) {
        throw new DiscoveryError("invalid_advisory_data");
      }
      if (
        vulnerability.package.name !== packageName ||
        vulnerability.first_patched_version === null ||
        vulnerability.first_patched_version === undefined
      ) continue;
      if (!isRecord(vulnerability.first_patched_version) || typeof vulnerability.first_patched_version.identifier !== "string") {
        throw new DiscoveryError("invalid_advisory_data");
      }
      const version = parseVersion(vulnerability.first_patched_version.identifier);
      if (version) patchedVersions.add(version.text);
    }
  }
  return {
    advisory_ids: [...new Set(ids)].sort(),
    severity_by_id: severityById,
    patched_versions: [...patchedVersions].sort(compareExactVersions),
  };
}

// A tag query can return no matches for an unknown/unindexed version. Never
// interpret that as proof of coverage. Positive findings must identify both the
// PSF record and the exact affected release of CPython.
async function discoverPythonAdvisories(version: string, fetcher: FetchLike): Promise<string[]> {
  const tag = `v${version}`;
  const ids = new Set<string>();
  const pageTokens = new Set<string>();
  let pageToken: string | undefined;
  do {
    const result = parseJson(await fetchText(pythonAdvisories, fetcher, {
      package: { name: pythonRepository, ecosystem: "GIT" },
      version: tag,
      ...(pageToken ? { page_token: pageToken } : {}),
    }));
    if (
      !isRecord(result) ||
      Object.keys(result).some((key) => key !== "vulns" && key !== "next_page_token") ||
      (result.vulns !== undefined && !Array.isArray(result.vulns)) ||
      (result.next_page_token !== undefined &&
        (typeof result.next_page_token !== "string" || !result.next_page_token))
    ) throw new DiscoveryError("invalid_advisory_data");
    for (const item of (result.vulns ?? []) as unknown[]) {
      if (!isRecord(item) || typeof item.id !== "string") {
        throw new DiscoveryError("invalid_advisory_data");
      }
      // The PSF CNA is the official Python source; don't confuse another
      // ecosystem's package named "python" with the runtime.
      if (!/^PSF-\d{4}-\d+$/.test(item.id)) continue;
      if (item.withdrawn !== undefined && typeof item.withdrawn !== "string") {
        throw new DiscoveryError("invalid_advisory_data");
      }
      if (item.withdrawn) continue;
      if (!Array.isArray(item.affected) || !item.affected.some((affected) =>
        isRecord(affected) &&
        Array.isArray(affected.versions) && affected.versions.includes(tag) &&
        Array.isArray(affected.ranges) && affected.ranges.some((range) =>
          isRecord(range) && range.type === "GIT" && range.repo === pythonRepository
        )
      )) throw new DiscoveryError("advisory_version_unverified");
      ids.add(item.id);
    }
    pageToken = result.next_page_token as string | undefined;
    if (pageToken) {
      if (pageTokens.has(pageToken) || pageTokens.size >= 8) {
        throw new DiscoveryError("advisory_pagination_incomplete");
      }
      pageTokens.add(pageToken);
    }
  } while (pageToken);
  return [...ids].sort();
}

async function discoverSecurityChecks(
  policy: DependencyPolicy,
  policyHash: string,
  fetcher: FetchLike,
  failures: ToolchainDiscoveryFailure[],
): Promise<ToolchainSecurityCheck[]> {
  const nodeSecurityCheck = (async (): Promise<ToolchainSecurityCheck> => {
    const version = policy.catalog.get("tool:node")?.version;
    if (!version || !parseVersion(version)) {
      recordFailure(failures, policyHash, "tool:node", nodeIndex, new DiscoveryError("central_version_missing"));
      return {
        tool: "tool:node",
        current_version: version ?? null,
        source: nodeIndex,
        status: "unavailable",
        advisory_ids: [],
        severity_by_id: {},
        patched_versions: [],
        reason: "The central Node.js version required for a security-release check is missing or invalid.",
      };
    }
    try {
      const patches = selectNodeSecurityPatches(parseJson(await fetchText(nodeIndex, fetcher)), version);
      return {
        tool: "tool:node",
        current_version: version,
        source: nodeIndex,
        status: patches.length ? "security_release_found" : "clear",
        advisory_ids: [],
        severity_by_id: {},
        patched_versions: patches,
        reason: patches.length
          ? "The official Node.js release index marks a newer security release for this LTS line."
          : null,
      };
    } catch (error) {
      const failure = asDiscoveryError(error);
      recordFailure(failures, policyHash, "tool:node", nodeIndex, failure);
      return {
        tool: "tool:node",
        current_version: version,
        source: nodeIndex,
        status: "unavailable",
        advisory_ids: [],
        severity_by_id: {},
        patched_versions: [],
        reason: failure.code,
      };
    }
  })();
  const mapped = await Promise.all(
    securityPackages.map(async ({ tool, ecosystem, packageName }): Promise<ToolchainSecurityCheck> => {
      const version = policy.catalog.get(tool)?.version;
      const source = githubAdvisoryQueryUrl(ecosystem, packageName, version ?? "unknown");
      if (!version || !parseVersion(version)) {
        recordFailure(failures, policyHash, tool, githubAdvisories, new DiscoveryError("central_version_missing"));
        return {
          tool,
          current_version: version ?? null,
          source: githubAdvisories,
          status: "unavailable",
          advisory_ids: [],
          severity_by_id: {},
          patched_versions: [],
          reason: "The central version required for a version-aware advisory query is missing or invalid.",
        };
      }
      try {
        const advisories = parseGithubAdvisories(parseJson(await fetchText(source, fetcher)), packageName);
        return {
          tool,
          current_version: version,
          source: githubAdvisories,
          status: advisories.advisory_ids.length ? "advisories_found" : "clear",
          advisory_ids: advisories.advisory_ids,
          severity_by_id: advisories.severity_by_id,
          patched_versions: advisories.patched_versions,
          reason: null,
        };
      } catch (error) {
        const failure = asDiscoveryError(error);
        recordFailure(failures, policyHash, tool, githubAdvisories, failure);
        return {
          tool,
          current_version: version,
          source: githubAdvisories,
          status: "unavailable",
          advisory_ids: [],
          severity_by_id: {},
          patched_versions: [],
          reason: failure.code,
        };
      }
    }),
  );
  const pythonQueries = new Map<string, Promise<string[]>>();
  const python = await Promise.all(["tool:python", "tool:python-linux"].map(async (tool): Promise<ToolchainSecurityCheck> => {
    const version = policy.catalog.get(tool)?.version ?? null;
    const common = {
      tool,
      current_version: version,
      source: pythonAdvisories,
      advisory_ids: [],
      severity_by_id: {},
      patched_versions: [],
    };
    try {
      if (!version || !parseVersion(version)) throw new DiscoveryError("central_version_missing");
      let query = pythonQueries.get(version);
      if (!query) {
        query = discoverPythonAdvisories(version, fetcher);
        pythonQueries.set(version, query);
      }
      const ids = await query;
      return {
        ...common,
        status: ids.length ? "advisories_found" : "uncovered",
        advisory_ids: ids,
        // PSF records can omit severity; GIT fixed commits are not release versions.
        severity_by_id: Object.fromEntries(ids.map((id) => [id, "unknown"])),
        reason: ids.length
          ? "PSF advisories match the exact upstream CPython tag; platform/backport applicability and fixed release versions require separate verification."
          : "No exact PSF match returned; independent coverage of this tag in the upstream index is not established.",
      };
    } catch (error) {
      const failure = asDiscoveryError(error);
      recordFailure(failures, policyHash, tool, pythonAdvisories, failure);
      return { ...common, status: "unavailable", reason: failure.code };
    }
  }));
  const uncovered = securityUncoveredTools.map((tool): ToolchainSecurityCheck => ({
    tool,
    current_version: policy.catalog.get(tool)?.version ?? null,
    source: "no configured version-aware official advisory source",
    status: "uncovered",
    advisory_ids: [],
    severity_by_id: {},
    patched_versions: [],
    reason: "The current runtime/compiler distribution has no configured version-aware advisory feed.",
  }));
  return [await nodeSecurityCheck, ...mapped, ...python, ...uncovered].sort((a, b) =>
    a.tool.localeCompare(b.tool),
  );
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function currentVersion(policy: DependencyPolicy, tool: string): string {
  const value = policy.catalog.get(tool)?.version;
  if (!value || !parseVersion(value)) throw new DiscoveryError("central_version_missing");
  return value;
}

function observe(
  policyHash: string,
  tool: string,
  source: string,
  current: string,
  latest: string,
  releasePolicy: ReleasePolicy,
  authority: "official" | "central_fork" = "official"
): ToolchainReleaseObservation {
  if (!parseVersion(current) || !parseVersion(latest)) {
    throw new DiscoveryError("invalid_version");
  }
  if (current === latest) {
    return {
      tool,
      source,
      authority,
      current_version: current,
      latest_release_version: latest,
      decision: "current",
      candidate_version: null,
      candidate_id: null,
      approval_required: false,
      reason: "The central version matches the selected official release.",
    };
  }
  if (compareExactVersions(current, latest) > 0) {
    return {
      tool,
      source,
      authority,
      current_version: current,
      latest_release_version: latest,
      decision: "current",
      candidate_version: null,
      candidate_id: null,
      approval_required: false,
      reason: "The central version is newer than the selected release; discovery never creates downgrade candidates.",
    };
  }
  if (releasePolicy === "patch-candidate") {
    const candidateId = sha256(JSON.stringify([tool, current, latest, policyHash]));
    return {
      tool,
      source,
      authority,
      current_version: current,
      latest_release_version: latest,
      decision: "candidate",
      candidate_version: latest,
      candidate_id: candidateId,
      approval_required: parseVersion(current)!.major !== parseVersion(latest)!.major,
      reason: "An exact official patch candidate is available for isolated compatibility validation.",
    };
  }
  return {
    tool,
    source,
    authority,
    current_version: current,
    latest_release_version: latest,
    decision: "observe",
    candidate_version: null,
    candidate_id: null,
    approval_required: false,
    reason: "This non-LTS tool stays pinned until a security, compatibility, support, or measured benefit trigger exists.",
  };
}

function recordFailure(
  failures: ToolchainDiscoveryFailure[],
  policyHash: string,
  tool: string,
  source: string,
  error: unknown
): void {
  const code = error instanceof DiscoveryError ? error.code : "source_unavailable";
  failures.push({
    tool,
    source,
    code,
    fingerprint: sha256(JSON.stringify([tool, source, code, policyHash])),
  });
}

function asDiscoveryError(error: unknown): DiscoveryError {
  return error instanceof DiscoveryError ? error : new DiscoveryError("source_unavailable");
}

function applySecurityCandidates(
  observations: readonly ToolchainReleaseObservation[],
  checks: readonly ToolchainSecurityCheck[],
  policyHash: string,
): ToolchainReleaseObservation[] {
  const checksByTool = new Map(checks.map((check) => [check.tool, check]));
  return observations.map((observation) => {
    const check = checksByTool.get(observation.tool);
    if (
      observation.decision !== "observe" ||
      (check?.status !== "advisories_found" && check?.status !== "security_release_found")
    ) {
      return observation;
    }
    const fixes = check.patched_versions.filter(
      (version) =>
        compareExactVersions(version, observation.current_version) > 0 &&
        compareExactVersions(version, observation.latest_release_version) <= 0,
    );
    const candidateVersion = newest(fixes);
    if (!candidateVersion) return observation;
    const current = parseVersion(observation.current_version)!;
    const candidate = parseVersion(candidateVersion)!;
    const approvalRequired = candidate.major !== current.major;
    return {
      ...observation,
      decision: "candidate",
      candidate_version: candidateVersion,
      candidate_id: sha256(
        JSON.stringify([
          observation.tool,
          observation.current_version,
          candidateVersion,
          policyHash,
          check.advisory_ids,
        ]),
      ),
      approval_required: approvalRequired,
      reason:
        check.status === "security_release_found"
          ? `The official Node.js release index marks ${candidateVersion} as a security release; isolated compatibility validation is required.`
          : approvalRequired
            ? `Applicable security advisories have a fixed release at ${candidateVersion}; validation and owner approval are required for this cross-major change.`
            : `Applicable security advisories have a fixed release at ${candidateVersion}; isolated compatibility validation is required.`,
    };
  });
}

export async function discoverToolchainReleases(
  policy: DependencyPolicy,
  policyHash: string,
  today: string,
  fetcher: FetchLike = fetch
): Promise<ToolchainReleaseReport> {
  const observations: ToolchainReleaseObservation[] = [];
  const failures: ToolchainDiscoveryFailure[] = [];

  try {
    const [indexText, scheduleText] = await Promise.all([
      fetchText(nodeIndex, fetcher),
      fetchText(nodeSchedule, fetcher),
    ]);
    const latest = selectPreviousSupportedNodeLts(
      parseJson(indexText),
      parseJson(scheduleText),
      today
    );
    observations.push(
      observe(policyHash, "tool:node", `${nodeIndex} + ${nodeSchedule}`, currentVersion(policy, "tool:node"), latest, "patch-candidate")
    );
  } catch (error) {
    recordFailure(failures, policyHash, "tool:node", `${nodeIndex} + ${nodeSchedule}`, asDiscoveryError(error));
  }

  for (const tool of ["tool:python", "tool:python-linux"]) {
    try {
      const current = currentVersion(policy, tool);
      const latest = selectPythonPatch(await fetchText(pythonIndex, fetcher), current);
      observations.push(observe(policyHash, tool, pythonIndex, current, latest, "patch-candidate"));
    } catch (error) {
      recordFailure(failures, policyHash, tool, pythonIndex, asDiscoveryError(error));
    }
  }

  const releaseSources: Array<{
    tool: string;
    url: string;
    parse: (value: unknown) => string;
    authority?: "official" | "central_fork";
  }> = [
    { tool: "tool:pnpm", url: pnpmLatest, parse: parseGitHubLatestRelease },
    {
      tool: "tool:actionlint",
      url: actionlintLatest,
      parse: parseGitHubLatestRelease,
      authority: "central_fork",
    },
    {
      tool: "npm:typescript",
      url: typescriptLatest,
      parse: (value) => parseNpmLatestRelease(value, "typescript"),
    },
    {
      tool: "npm:@biomejs/biome",
      url: biomeLatest,
      parse: (value) => parseNpmLatestRelease(value, "@biomejs/biome"),
    },
    {
      tool: "npm:@tauri-apps/cli",
      url: tauriCliLatest,
      parse: (value) => parseNpmLatestRelease(value, "@tauri-apps/cli"),
    },
    {
      tool: "npm:@vitejs/plugin-react",
      url: viteReactPluginLatest,
      parse: (value) => parseNpmLatestRelease(value, "@vitejs/plugin-react"),
    },
  ];
  for (const { tool, url, parse, authority = "official" } of releaseSources) {
    try {
      const latest = parse(parseJson(await fetchText(url, fetcher)));
      observations.push(
        observe(
          policyHash,
          tool,
          url,
          currentVersion(policy, tool),
          latest,
          "observe-only",
          authority,
        )
      );
    } catch (error) {
      recordFailure(failures, policyHash, tool, url, asDiscoveryError(error));
    }
  }

  try {
    const latest = parseRustStableVersion(await fetchText(rustStable, fetcher));
    observations.push(
      observe(policyHash, "tool:rust", rustStable, currentVersion(policy, "tool:rust"), latest, "observe-only")
    );
  } catch (error) {
    recordFailure(failures, policyHash, "tool:rust", rustStable, asDiscoveryError(error));
  }

  try {
    const latest = parseNpmLatestRelease(parseJson(await fetchText(wranglerLatest, fetcher)), "wrangler");
    observations.push(
      observe(
        policyHash,
        "tool:wrangler",
        wranglerLatest,
        currentVersion(policy, "tool:wrangler"),
        latest,
        "observe-only"
      )
    );
  } catch (error) {
    recordFailure(failures, policyHash, "tool:wrangler", wranglerLatest, asDiscoveryError(error));
  }

  const securityChecks = await discoverSecurityChecks(policy, policyHash, fetcher, failures);

  return {
    schema_version: 1,
    policy_sha256: policyHash,
    discovered_on: today,
    status:
      failures.length || securityChecks.some((check) => check.status !== "clear")
        ? "partial"
        : "complete",
    observations: applySecurityCandidates(observations, securityChecks, policyHash).sort(
      (a, b) => a.tool.localeCompare(b.tool),
    ),
    failures: failures.sort((a, b) => a.tool.localeCompare(b.tool)),
    security_checks: securityChecks,
  };
}

export async function discoverToolchainSecurity(
  policy: DependencyPolicy,
  policyHash: string,
  today: string,
  fetcher: FetchLike = fetch,
): Promise<ToolchainReleaseReport> {
  const failures: ToolchainDiscoveryFailure[] = [];
  const securityChecks = await discoverSecurityChecks(policy, policyHash, fetcher, failures);
  return {
    schema_version: 1,
    policy_sha256: policyHash,
    discovered_on: today,
    status:
      failures.length || securityChecks.some((check) => check.status !== "clear")
        ? "partial"
        : "complete",
    observations: [],
    failures: failures.sort((a, b) => a.tool.localeCompare(b.tool)),
    security_checks: securityChecks,
  };
}

export function renderDiscoverySummary(
  report: ToolchainReleaseReport,
  durableState: "updated" | "unchanged" | "disabled" | "unavailable" = "disabled",
): string {
  const rows = report.observations.map(
    (item) =>
      `| ${item.tool} | ${item.current_version} | ${item.latest_release_version} | ${item.authority} | ${item.decision} | ${item.candidate_version ?? "—"} | ${item.approval_required ? "yes" : "no"} | ${item.candidate_id ?? "—"} |`
  );
  const failureRows = report.failures.map(
    (item) => `| ${item.tool} | ${item.code} | ${item.fingerprint} |`
  );
  const securityRows = report.security_checks.map(
    (item) => `| ${item.tool} | ${item.current_version ?? "—"} | ${item.status} | ${item.advisory_ids.map((id) => `${id} (${item.severity_by_id[id] ?? "unknown"})`).join(", ") || "—"} | ${item.patched_versions.join(", ") || "—"} | ${item.reason ?? "—"} |`,
  );
  return [
    `## Central toolchain release discovery (${report.discovered_on})`,
    "",
    `Status: **${report.status}** · policy SHA-256: \`${report.policy_sha256}\``,
    `aw-state candidate dedupe: **${durableState}**`,
    "",
    "| Tool | Current | Latest release | Authority | Decision | Candidate version | Owner approval | Candidate identity |",
    "| --- | ---: | ---: | --- | --- | ---: | --- | --- |",
    ...rows,
    ...(report.failures.length
      ? [
          "",
          "### Source failures",
          "",
          "| Tool | Failure | Fingerprint |",
          "| --- | --- | --- |",
          ...failureRows,
        ]
      : []),
    "",
    "### Security advisory coverage",
    "",
    "| Tool | Checked version | Result | Advisories and severity | Fixed versions | Coverage note |",
    "| --- | ---: | --- | --- | --- | --- |",
    ...securityRows,
    "",
    "Candidates require isolated compatibility and security validation. This report never activates or writes a toolchain version.",
    "",
  ].join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const securityOnly = args.includes("--security-only");
  const paths = args.filter((argument) => argument !== "--security-only");
  if (paths.length > 1) throw new Error("Usage: toolchain-release-discovery.ts [--security-only] [report-path]");
  const policyBytes = await readFile(new URL("../policies/dependency-versions.json", import.meta.url));
  const policy = parseDependencyPolicy(JSON.parse(policyBytes.toString("utf8")) as unknown, "fongap-labs");
  const policyHash = sha256(policyBytes.toString("utf8"));
  const today = new Date().toISOString().slice(0, 10);
  const report = securityOnly
    ? await discoverToolchainSecurity(policy, policyHash, today)
    : await discoverToolchainReleases(policy, policyHash, today);
  let durableState: "updated" | "unchanged" | "disabled" | "unavailable" = "disabled";
  let stateFailure: string | null = null;
  try {
    const store = createToolchainDiscoveryStateStore();
    if (store) durableState = await persistToolchainDiscoveryDedupe(store, report, new Date().toISOString());
  } catch (error) {
    durableState = "unavailable";
    const httpStatus = error instanceof Error ? /HTTP\s+(\d{3})/i.exec(error.message)?.[1] : undefined;
    stateFailure = httpStatus ? `http_${httpStatus}` : error instanceof Error ? error.name : "unknown";
  }
  const serialized = JSON.stringify(
    { ...report, durable_state: durableState, state_failure: stateFailure },
    null,
    2,
  ) + "\n";
  const reportPath = paths[0];
  if (reportPath) await writeFile(reportPath, serialized, { mode: 0o600 });
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, renderDiscoverySummary(report, durableState));
  }
  console.log(JSON.stringify({ status: report.status, observations: report.observations.length, failures: report.failures.length, durable_state: durableState }));
  if (stateFailure !== null && process.env.GITHUB_ACTIONS === "true") process.exitCode = 1;
}

if (isMain(import.meta.url)) main().catch(handleError);
