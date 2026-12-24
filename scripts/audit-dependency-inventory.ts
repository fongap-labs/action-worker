import { readFile } from "node:fs/promises";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import {
  type DeclarationStatus,
  type DependencyPolicy,
  evaluateDeclaration,
  parseDependencyPolicy,
  parseNpmAlias,
} from "./dependency-version-policy.ts";
import {
  decodeGithubContent,
  GithubReader,
  getGithubJsonIfExists,
  getJsonString,
  isJsonRecord,
} from "./github-api.ts";
import {
  type LocatedDeclaration,
  planDependencyRemediation,
  type RemediationPlan,
} from "./plan-dependency-remediation.ts";
import { readRepositoryPolicyContext } from "./repository-policy.ts";
import { appendLines, CliError, handleError, isMain } from "./runtime-command.ts";
import { repositoryBranches } from "./branch-publication-policy.ts";
import { type InventoryRepo, readInstallationInventory } from "./security-coverage-audit.ts";

type Reader = Pick<GithubReader, "get">;
type Branch = string;
type Declaration = { key: string; version: string };
type Observation = {
  branch: Branch;
  state: "scanned" | "absent" | "incomplete";
  manifests: number;
  locks: number;
  unsupported: number;
  declarations: Declaration[];
  located: LocatedDeclaration[];
  lockPaths: string[];
  baseSha: string | null;
};

const shaPattern = /^[a-f0-9]{40}$/;
const repoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const manifestPattern =
  /^(?:package\.json|pnpm-workspace\.yaml|pyproject\.toml|requirements(?:-[\w-]+)?\.(?:txt|in)|Cargo\.toml|rust-toolchain(?:\.toml)?|\.node-version|\.nvmrc|\.python-version)$/;
const lockPattern =
  /^(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|uv\.lock|poetry\.lock|Cargo\.lock)$/;
const maxManifestsPerRef = 1024;
const manifestReadConcurrency = 8;
const maxManifestBytes = 262144;
const maxBranchInventoryPages = 1000;

async function listActualBranches(reader: Reader, repository: string): Promise<Set<string>> {
  const branches = new Set<string>();
  for (let page = 1; page <= maxBranchInventoryPages; page++) {
    const result = await reader.get(
      `repos/${repository}/branches?per_page=100&page=${page}`
    );
    if (!Array.isArray(result) || result.length > 100) {
      throw new Error("Branch inventory page is invalid.");
    }
    for (const item of result) {
      if (
        !isJsonRecord(item) ||
        typeof item.name !== "string" ||
        item.name.length === 0 ||
        branches.has(item.name)
      ) {
        throw new Error("Branch inventory item is invalid.");
      }
      branches.add(item.name);
    }
    if (result.length < 100) return branches;
  }
  throw new Error("Branch inventory exceeded the pagination bound.");
}

function declare(
  declarations: Declaration[],
  ecosystem: string,
  name: string,
  version: unknown
): boolean {
  if (ecosystem === "npm" && typeof version === "string") {
    const alias = parseNpmAlias(version);
    if (alias && /^(?:@[\w.-]+\/)?[\w.-]+$/.test(name)) {
      declarations.push({ key: alias.key, version });
      return true;
    }
  }
  if (
    !/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) ||
    typeof version !== "string" ||
    version.length > 120 ||
    !/^(?=.*\d)[\dA-Za-z.*^~<>=!|,+ -]+$/.test(version)
  ) {
    return false;
  }
  declarations.push({ key: ecosystem + ":" + name, version });
  return true;
}

export function inspectManifest(
  path: string,
  content: string
): { declarations: Declaration[]; unsupported: number } {
  const declarations: Declaration[] = [];
  let unsupported = 0;
  const file = path.split("/").at(-1);
  function add(ecosystem: string, name: string, value: unknown): void {
    if (declare(declarations, ecosystem, name, value)) return;
    unsupported++;
    if (ecosystem === "tool" && /^[\w.-]+$/.test(name)) {
      declarations.push({ key: "tool:" + name, version: "unresolved" });
    }
  }
  function table(ecosystem: string, value: unknown): void {
    if (value === undefined) return;
    if (!isJsonRecord(value)) {
      unsupported++;
      return;
    }
    for (const [name, spec] of Object.entries(value)) {
      add(ecosystem, name, isJsonRecord(spec) ? spec.version : spec);
    }
  }
  function python(spec: unknown): void {
    if (typeof spec !== "string") {
      unsupported++;
      return;
    }
    const match = /^([A-Za-z0-9_.-]+)(?:\[[\w.,-]+\])?\s*([<>=!~][^;#]+)?/.exec(spec.trim());
    if (!match?.[1] || !match[2]) {
      unsupported++;
      return;
    }
    add("python", match[1].toLowerCase().replace(/[-_.]+/g, "-"), match[2].trim());
  }
  if (file === "package.json") {
    const value: unknown = JSON.parse(content);
    if (!isJsonRecord(value)) throw new Error("Invalid manifest.");
    for (const section of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ]) {
      table("npm", value[section]);
    }
    if (isJsonRecord(value.engines)) {
      const isPublishedPackage =
        path !== "package.json" &&
        value.private !== true &&
        (value.private === false ||
          (isJsonRecord(value.publishConfig) && value.publishConfig.access === "public"));
      for (const [name, spec] of Object.entries(value.engines)) {
        add(isPublishedPackage && name === "node" ? "runtime" : "tool", name, spec);
      }
    }
    if (typeof value.packageManager === "string") {
      const match = /^(npm|pnpm|yarn|bun)@([^+]+)(?:\+.*)?$/.exec(value.packageManager);
      if (match?.[1] && match[2]) add("tool", match[1], match[2]);
      else unsupported++;
    }
  } else if (file === "pnpm-workspace.yaml") {
    const value: unknown = parseYaml(content);
    if (!isJsonRecord(value)) throw new Error("Invalid workspace.");
    table("npm", value.catalog);
    if (isJsonRecord(value.catalogs)) {
      for (const catalog of Object.values(value.catalogs)) table("npm", catalog);
    }
  } else if (file === "Cargo.toml" || file === "pyproject.toml" || file === "rust-toolchain.toml") {
    const value: unknown = parseToml(content);
    if (!isJsonRecord(value)) throw new Error("Invalid manifest.");
    if (file === "Cargo.toml") {
      for (const section of ["dependencies", "dev-dependencies", "build-dependencies"]) {
        table("cargo", value[section]);
      }
      if (isJsonRecord(value.workspace)) table("cargo", value.workspace.dependencies);
      if (isJsonRecord(value.package) && value.package["rust-version"] !== undefined) {
        add("tool", "rust", value.package["rust-version"]);
      }
      if (isJsonRecord(value.target)) {
        for (const target of Object.values(value.target)) {
          if (!isJsonRecord(target)) continue;
          for (const section of ["dependencies", "dev-dependencies", "build-dependencies"]) {
            table("cargo", target[section]);
          }
        }
      }
    } else if (file === "rust-toolchain.toml") {
      if (isJsonRecord(value.toolchain)) add("tool", "rust", value.toolchain.channel);
    } else {
      if (isJsonRecord(value.project)) {
        if (value.project["requires-python"] !== undefined) {
          add("tool", "python", value.project["requires-python"]);
        }
        if (Array.isArray(value.project.dependencies)) {
          for (const spec of value.project.dependencies) python(spec);
        }
        if (isJsonRecord(value.project["optional-dependencies"])) {
          for (const group of Object.values(value.project["optional-dependencies"])) {
            if (Array.isArray(group)) for (const spec of group) python(spec);
          }
        }
      }
      if (isJsonRecord(value["dependency-groups"])) {
        for (const group of Object.values(value["dependency-groups"])) {
          if (Array.isArray(group)) for (const spec of group) python(spec);
        }
      }
      if (isJsonRecord(value.tool) && isJsonRecord(value.tool.poetry)) {
        table("python", value.tool.poetry.dependencies);
      }
    }
  } else if (file?.startsWith("requirements")) {
    for (const line of content.split(/\r?\n/)) {
      const spec = line.trim();
      if (spec && !spec.startsWith("#")) python(spec);
    }
  } else {
    const tool =
      file === ".python-version" ? "python" : file === "rust-toolchain" ? "rust" : "node";
    add("tool", tool, content.trim().replace(/^v(?=\d)/, ""));
  }
  return { declarations, unsupported };
}

export async function inspectRef(
  reader: Reader,
  repository: string,
  branch: Branch
): Promise<Observation> {
  const result: Observation = {
    branch,
    state: "incomplete",
    manifests: 0,
    locks: 0,
    unsupported: 0,
    declarations: [],
    located: [],
    lockPaths: [],
    baseSha: null,
  };
  try {
    const prefix = "repos/" + repository;
    const ref = await getGithubJsonIfExists(
      prefix + "/branches/" + encodeURIComponent(branch),
      (path) => reader.get(path)
    );
    if (ref === undefined) {
      result.state = "absent";
      return result;
    }
    if (!isJsonRecord(ref) || ref.name !== branch || !isJsonRecord(ref.commit)) return result;
    const commit = getJsonString(ref.commit, "sha");
    if (!shaPattern.test(commit) || !isJsonRecord(ref.commit.commit)) return result;
    const treeSha = getJsonString(ref.commit.commit.tree, "sha");
    if (!shaPattern.test(treeSha)) return result;
    const tree = await reader.get(prefix + "/git/trees/" + treeSha + "?recursive=1");
    if (!isJsonRecord(tree) || tree.truncated !== false || !Array.isArray(tree.tree)) {
      return result;
    }
    let isIncomplete = false;
    const manifests: Array<{ path: string; sha: string; size: number }> = [];
    for (const entry of tree.tree) {
      if (!isJsonRecord(entry) || typeof entry.path !== "string") {
        isIncomplete = true;
        continue;
      }
      const name = entry.path.split("/").at(-1) ?? "";
      if (lockPattern.test(name) && entry.type === "blob") {
        result.locks++;
        if (["100644", "100755"].includes(getJsonString(entry, "mode"))) {
          result.lockPaths.push(entry.path);
        }
      }
      if (!manifestPattern.test(name)) continue;
      result.manifests++;
      if (
        entry.type !== "blob" ||
        !["100644", "100755"].includes(getJsonString(entry, "mode")) ||
        typeof entry.size !== "number" ||
        entry.size < 0 ||
        entry.size > maxManifestBytes ||
        !shaPattern.test(getJsonString(entry, "sha"))
      ) {
        isIncomplete = true;
        continue;
      }
      manifests.push({ path: entry.path, sha: getJsonString(entry, "sha"), size: entry.size });
    }
    // Count before fetching: never return a partial scan as complete when the bound is exceeded.
    if (result.manifests > maxManifestsPerRef) return result;
    for (let offset = 0; offset < manifests.length; offset += manifestReadConcurrency) {
      const batch = manifests.slice(offset, offset + manifestReadConcurrency);
      const parsedBatch = await Promise.all(
        batch.map(async (entry) => {
          try {
            const blob = await reader.get(prefix + "/git/blobs/" + entry.sha);
            const content = decodeGithubContent(blob);
            if (Buffer.byteLength(content) !== entry.size) throw new Error("Invalid blob size.");
            return { entry, parsed: inspectManifest(entry.path, content) };
          } catch {
            return null;
          }
        })
      );
      // Process in immutable tree order, irrespective of API completion order.
      for (const item of parsedBatch) {
        if (!item) {
          isIncomplete = true;
          continue;
        }
        const { entry, parsed } = item;
        result.declarations.push(...parsed.declarations);
        for (const declaration of parsed.declarations) {
          result.located.push({ ...declaration, path: entry.path, blob_sha: entry.sha });
        }
        result.unsupported += parsed.unsupported;
      }
    }
    const latest = await reader.get(prefix + "/branches/" + encodeURIComponent(branch));
    if (!isJsonRecord(latest) || getJsonString(latest.commit, "sha") !== commit)
      isIncomplete = true;
    if (!isIncomplete) {
      result.state = "scanned";
      result.baseSha = commit;
    }
  } catch {
    // Public audit logs must never expose private API paths or upstream error bodies.
  }
  return result;
}

export async function inventoryDependencies(
  reader: Reader,
  inventory: readonly InventoryRepo[],
  organization: string,
  exclusions: readonly string[],
  policy: DependencyPolicy,
  today: string
) {
  const seen = new Set<string>();
  const publicRefs: Array<{
    repository: string;
    branch: Branch;
    state: Observation["state"];
    is_policy_default: boolean;
    manifests: number;
    locks: number;
    unsupported: number;
  }> = [];
  const groups = new Map<string, Map<string, Set<string>>>();
  const policyCounts: Record<DeclarationStatus, number> = {
    matching: 0,
    different: 0,
    "range-review": 0,
    excepted: 0,
    observe: 0,
  };
  const publicPolicyFindings: Array<{
    repository: string;
    branch: Branch;
    key: string;
    version: string;
    status: DeclarationStatus;
  }> = [];
  const publicPlans: RemediationPlan[] = [];
  let privatePlanCount = 0;
  let planCount = 0;
  let reviewCount = 0;
  let privateRepositories = 0;
  let incomplete = 0;
  let skipped = 0;
  const branchScope = {
    configured_refs: 0,
    actual_governed_refs: 0,
    absent_governed_refs: 0,
    legacy_unconfigured_refs: 0,
    unclassified_refs: 0,
    default_branch_mismatches: 0,
    branch_inventory_failures: 0,
  };
  for (const repo of inventory) {
    if (
      !repoPattern.test(repo.full_name) ||
      !repo.full_name.startsWith(organization + "/") ||
      seen.has(repo.full_name)
    ) {
      throw new CliError("Dependency inventory identity is invalid.", 65);
    }
    seen.add(repo.full_name);
  }
  for (const repo of inventory) {
    if (repo.archived || repo.disabled || exclusions.includes(repo.full_name)) {
      skipped++;
      continue;
    }
    if (repo.private) privateRepositories++;
    const configuredBranches = repositoryBranches(repo.full_name).sort(
      (left, right) =>
        Number(right.isDefault) - Number(left.isDefault) || left.branch.localeCompare(right.branch)
    );
    const configuredNames = new Set(configuredBranches.map((item) => item.branch));
    const policyDefault = configuredBranches.find((item) => item.isDefault)?.branch;
    branchScope.configured_refs += configuredBranches.length;
    if (
      policyDefault &&
      typeof repo.default_branch === "string" &&
      repo.default_branch !== policyDefault
    ) {
      branchScope.default_branch_mismatches++;
    }
    let actualBranches: Set<string>;
    try {
      actualBranches = await listActualBranches(reader, repo.full_name);
    } catch {
      branchScope.branch_inventory_failures++;
      if (configuredBranches.length === 0) skipped++;
      for (const configured of configuredBranches) {
        incomplete++;
        if (repo.private) continue;
        publicRefs.push({
          repository: repo.full_name,
          branch: configured.branch,
          state: "incomplete",
          is_policy_default: configured.isDefault,
          manifests: 0,
          locks: 0,
          unsupported: 0,
        });
      }
      continue;
    }
    for (const branch of actualBranches) {
      if (configuredNames.has(branch)) continue;
      if (branch.startsWith("legacy/")) branchScope.legacy_unconfigured_refs++;
      else branchScope.unclassified_refs++;
    }
    if (configuredBranches.length === 0) {
      skipped++;
      continue;
    }
    for (const configured of configuredBranches) {
      const branch = configured.branch;
      let result: Observation;
      if (actualBranches.has(branch)) {
        branchScope.actual_governed_refs++;
        result = await inspectRef(reader, repo.full_name, branch);
      } else {
        branchScope.absent_governed_refs++;
        result = {
          branch,
          state: "absent",
          manifests: 0,
          locks: 0,
          unsupported: 0,
          declarations: [],
          located: [],
          lockPaths: [],
          baseSha: null,
        };
      }
      if (result.state === "incomplete") incomplete++;
      if (result.state === "scanned") {
        if (!result.baseSha) throw new Error("Scanned branch has no base SHA.");
        const plan = planDependencyRemediation(
          policy,
          repo.full_name,
          branch,
          result.baseSha,
          result.located,
          result.lockPaths,
          today
        );
        if (plan.changes.length > 0) {
          planCount++;
          reviewCount += plan.changes.filter((item) => item.strategy === "manual-review").length;
          if (repo.private) privatePlanCount++;
          else publicPlans.push(plan);
        }
        const unique = new Map(
          result.declarations.map((item) => [JSON.stringify([item.key, item.version]), item])
        );
        for (const declaration of unique.values()) {
          const status = evaluateDeclaration(
            policy,
            repo.full_name,
            branch,
            declaration.key,
            declaration.version,
            today
          );
          policyCounts[status]++;
          if (!repo.private && status !== "observe" && status !== "matching") {
            publicPolicyFindings.push({
              repository: repo.full_name,
              branch,
              ...declaration,
              status,
            });
          }
        }
      }
      if (repo.private) continue;
      publicRefs.push({
        repository: repo.full_name,
        branch,
        state: result.state,
        is_policy_default: configured.isDefault,
        manifests: result.manifests,
        locks: result.locks,
        unsupported: result.unsupported,
      });
      if (result.state !== "scanned") continue;
      for (const declaration of result.declarations) {
        const key = branch + "/" + declaration.key;
        const repositories = groups.get(key) ?? new Map<string, Set<string>>();
        const versions = repositories.get(repo.full_name) ?? new Set<string>();
        versions.add(declaration.version);
        repositories.set(repo.full_name, versions);
        groups.set(key, repositories);
      }
    }
  }
  const common = [...groups]
    .filter(([, repositories]) => repositories.size > 1)
    .map(([key, repositories]) => ({
      key,
      differentDeclarations:
        new Set([...repositories.values()].flatMap((set) => [...set])).size > 1,
      repositories: Object.fromEntries(
        [...repositories]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, versions]) => [name, [...versions].sort()])
      ),
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
  return {
    schema_version: 1,
    mode: "read-only-declared-versions",
    inventory_repositories: inventory.length,
    skipped,
    private_repositories: privateRepositories,
    incomplete_refs: incomplete,
    branch_scope: branchScope,
    public_refs: publicRefs,
    common_public_dependencies: common,
    policy_mode: policy.mode,
    declared_baseline_verified:
      incomplete === 0 &&
      branchScope.absent_governed_refs === 0 &&
      branchScope.branch_inventory_failures === 0 &&
      branchScope.legacy_unconfigured_refs === 0 &&
      branchScope.unclassified_refs === 0 &&
      branchScope.default_branch_mismatches === 0 &&
      policyCounts.different === 0 &&
      policyCounts["range-review"] === 0 &&
      policy.exceptions.every((item) => item.expires_on >= today),
    policy_counts: policyCounts,
    expired_exception_count: policy.exceptions.filter((item) => item.expires_on < today).length,
    public_policy_findings: publicPolicyFindings,
    remediation_plan_count: planCount,
    private_remediation_plan_count: privatePlanCount,
    remediation_manual_review_count: reviewCount,
    public_remediation_plans: publicPlans,
    automatic_writes: false,
    resolved_lock_versions_scanned: false,
  };
}

async function main(): Promise<void> {
  const token = process.env.AW_INVENTORY_TOKEN;
  if (!token) throw new CliError("Read-only inventory credential is missing.", 77);
  try {
    const policy = readRepositoryPolicyContext();
    const versionPolicy = parseDependencyPolicy(
      JSON.parse(await readFile("policies/dependency-versions.json", "utf8")),
      policy.organization
    );
    const reader = new GithubReader(process.env.GITHUB_API_URL ?? "https://api.github.com", token, {
      attemptLimit: 2,
      timeoutMs: 10000,
    });
    const result = await inventoryDependencies(
      reader,
      await readInstallationInventory(reader),
      policy.organization,
      policy.excluded_repositories,
      versionPolicy,
      new Date().toISOString().slice(0, 10)
    );
    console.log(JSON.stringify(result));
    await appendLines(process.env.GITHUB_STEP_SUMMARY, [
      "## Organization dependency inventory (read only)",
      "",
      "Installed repositories: " + result.inventory_repositories,
      "Skipped repositories: " + result.skipped,
      "Private repositories (details withheld): " + result.private_repositories,
      "Incomplete branch scans: " + result.incomplete_refs,
      "Configured refs present in GitHub: " + result.branch_scope.actual_governed_refs,
      "Configured refs absent in GitHub: " + result.branch_scope.absent_governed_refs,
      "Legacy unconfigured refs: " + result.branch_scope.legacy_unconfigured_refs,
      "Other unclassified refs: " + result.branch_scope.unclassified_refs,
      "Policy/GitHub default branch mismatches: " +
        result.branch_scope.default_branch_mismatches,
      "Branch inventory failures: " + result.branch_scope.branch_inventory_failures,
      "Common public dependency declarations: " + result.common_public_dependencies.length,
      "Different public declarations: " +
        result.common_public_dependencies.filter((item) => item.differentDeclarations).length,
      "",
      "Central version policy: " + result.policy_mode,
      "Declared baseline verified: " + String(result.declared_baseline_verified),
      "Exact declaration differences: " + result.policy_counts.different,
      "Ranges needing review: " + result.policy_counts["range-review"],
      "Active exceptions matched: " + result.policy_counts.excepted,
      "Expired exceptions: " + result.expired_exception_count,
      "Branch remediation plans: " + result.remediation_plan_count,
      "Private branch plans (details withheld): " + result.private_remediation_plan_count,
      "Declaration changes requiring manual review: " + result.remediation_manual_review_count,
      "See the structured log for public branch observations and version differences.",
      "Inventory verifies supported declarations only; resolved lock graphs and compatibility are not verified.",
    ]);
  } catch {
    throw new CliError("Dependency inventory could not be verified; details withheld.", 75);
  }
}

if (isMain(import.meta.url)) main().catch(handleError);
