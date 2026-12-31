import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repositoryBranches } from "../../scripts/branch-publication-policy.ts";
import { discoverOrganizationRepositoryMetadata } from "../../scripts/organization-repository-discovery.ts";
import type { OrganizationRepositoryMetadata as Meta } from "../../scripts/organization-repository-discovery.ts";
import {
  classify,
  preliminary,
  rulesVersion,
  type Decision,
  type Ref,
  type Pull,
} from "./branches.ts";
import { asset, chart, owned, rewrite } from "./composition.ts";
import { collectStatus, engineAsset, enginePlan, engineStart, engineEnd, previousStatus, dahPublicationRoute, discoverDahRelease } from "./engine-status.ts";
import {
  countLanguages,
  filesAt,
  git,
  version,
  type Language,
} from "./languages.ts";
type Branch = Ref & {
  decision: Decision | null;
  data?: Language[];
  files?: string[];
  warning?: string;
  preview?: string;
  pr?: string;
};
type Report = Meta & {
  branches?: Branch[];
  products?: number;
  multiple?: boolean;
  skip?: string;
  error?: string;
};
type Plan = Record<string, string | null>;

const branchPolicy = JSON.parse(
  readFileSync(
    new URL("../../policies/rulesets.json", import.meta.url),
    "utf8",
  ),
);
const policy = branchPolicy.repositories;
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const cache = process.env.AW_LANGUAGE_CACHE;
const apply = process.argv.includes("--apply");
const mirrorOnly = process.argv.includes("--delta-mirror-only");
const scope = (process.env.AW_LANGUAGE_SCOPE ?? "").split(",");
const target = process.env.AW_INTAKE_TARGET_REPOSITORY;
const organization =
  process.env.GITHUB_REPOSITORY_OWNER ??
  Object.keys(policy)[0]?.split("/")[0] ??
  "";
const output = process.env.AW_LANGUAGE_OUTPUT;
function api(path: string, body?: unknown, method = body ? "POST" : "GET") {
  try {
    const result = execFileSync(
      "gh",
      ["api", path, ...(body ? ["--method", method, "--input", "-"] : [])],
      {
        encoding: "utf8",
        input: body ? JSON.stringify(body) : undefined,
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    return JSON.parse(result);
  } catch (error) {
    const message =
      error instanceof Error && "stderr" in error
        ? String(error.stderr).slice(0, 300)
        : "API unavailable";
    throw Error(
      /rate limit|HTTP 429/i.test(message)
        ? "Rate limited; defer to next intake"
        : message || "API unavailable",
    );
  }
}
function list(path: string) {
  const items = [];
  for (let page = 1; ; page++) {
    const rows = api(
      `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
    );
    if (!Array.isArray(rows)) throw Error("Incomplete API list");
    items.push(...rows);
    if (rows.length < 100) return items;
  }
}
function branches(repo: string): Ref[] {
  const rows = list(`repos/${repo}/branches`).map(({ name, commit }) => ({
    name,
    sha: commit.sha,
  }));
  if (
    new Set(rows.map((r) => r.name)).size !== rows.length ||
    rows.some((r) => !r.name || !/^([0-9a-f]{40})$/.test(r.sha))
  )
    throw Error("Invalid branch inventory");
  return rows;
}
function fetchObjects(dir: string, repo: string, refs: Ref[]) {
  git(dir, ["init", "--bare", "--quiet"]);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  if (env.GH_TOKEN)
    Object.assign(env, {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${env.GH_TOKEN}`).toString("base64")}`,
    });
  execFileSync(
    "git",
    [
      "fetch",
      "--quiet",
      "--no-tags",
      `https://github.com/${repo}.git`,
      ...new Set(refs.map((r) => r.sha)),
    ],
    { cwd: dir, env, stdio: "pipe" },
  );
}
async function cached<T>(
  meta: Meta,
  key: unknown,
  fn: () => T | Promise<T>,
): Promise<T> {
  if (!cache || (meta.isPrivate && process.env.GITHUB_ACTIONS)) return fn();
  mkdirSync(cache, { recursive: true });
  const path = join(cache, hash([meta.id, rulesVersion, version, key]));
  if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
  const value = await fn();
  writeFileSync(path, JSON.stringify(value));
  return value;
}
function referenced(dir: string, sha: string, text: string) {
  if (/language-composition/i.test(text)) return true;
  try {
    git(dir, [
      "grep",
      "-ilF",
      "language-composition",
      sha,
      "--",
      ".",
      ":(exclude)README.md",
      `:(exclude)${asset}`,
    ]);
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      "status" in error &&
      error.status === 1 &&
      "stderr" in error &&
      !error.stderr
    )
      return false;
    throw error;
  }
}
export function changes(dir: string, sha: string, svg: string | null): Plan {
  const files = filesAt(dir, sha);
  const read = (path: string) =>
    files.some((f) => f.path === path)
      ? git(dir, ["show", `${sha}:${path}`])
      : null;
  const readme = read("README.md"),
    old = read(asset);
  if (
    !readme ||
    (!svg &&
      (!owned(old) ||
        !readme.includes("<!-- BEGIN GENERATED readme-language-stats -->")))
  )
    return {};
  if (
    svg &&
    old &&
    !owned(old) &&
    !(
      old.startsWith(
        '<svg xmlns="http://www.w3.org/2000/svg" width="460" height="56"',
      ) && readme.includes("<!-- BEGIN GENERATED readme-language-stats -->")
    )
  )
    throw Error("Unmanaged SVG");
  const text = rewrite(readme, Boolean(svg));
  const result: Plan = {};
  if (text !== readme) result["README.md"] = text;
  if (svg !== old && (svg || !referenced(dir, sha, text))) result[asset] = svg;
  return result;
}
/** Both generated README paths use the central maintenance change type.
 * Fail before creating a tree/ref/PR if the authoritative policy no longer permits it. */
export function readmeMaintenanceTitle(engineStatus: boolean, releasePolicy: unknown): string {
  if (!releasePolicy || typeof releasePolicy !== "object" ||
      !("change_types" in releasePolicy) || !Array.isArray(releasePolicy.change_types) ||
      !releasePolicy.change_types.includes("chore")) {
    throw Error("README maintenance change type is not allowed by central release policy");
  }
  return engineStatus
    ? "chore(readme): refresh Delta engine status"
    : "chore(readme): reconcile product language composition";
}
function publish(repo: string, branch: Branch, plan: Plan) {
  if (
    Object.keys(plan).some((path) => path !== asset && path !== "README.md" && !(repo === "fongap-labs/delta" && branch.name === "main" && path === engineAsset)) ||
    plan["README.md"] === null
  )
    throw Error("Invalid language plan");
  const root = `repos/${repo}`;
  const prefix = `aw-readme/${hash(branch.name).slice(0, 12)}-`;
  if (
    list(
      `${root}/pulls?state=open&base=${encodeURIComponent(branch.name)}`,
    ).some(
      (p) => p.head.repo?.full_name === repo && p.head.ref.startsWith(prefix),
    )
  )
    return "pending PR";
  const message = readmeMaintenanceTitle(
    repo === "fongap-labs/delta" && branch.name === "main" && Boolean(plan[engineAsset] || plan["README.md"]?.includes(engineStart)),
    JSON.parse(readFileSync(new URL("../../policies/release.json", import.meta.url), "utf8")),
  );
  const body = `根据已核对的分支提交更新 README 自动生成内容，仅修改生成区域及对应图表。按现有中央流程验收。\n来源：${branch.sha}；生成器：Action Worker ${rulesVersion} / ${version}。`;
  const head = prefix + hash([branch.sha, plan]).slice(0, 16);
  const base_tree = api(`${root}/git/commits/${branch.sha}`).tree.sha;
  const tree = Object.entries(plan).map(([path, content]) => ({
    path,
    mode: "100644",
    type: "blob",
    ...(content === null ? { sha: null } : { content }),
  }));
  const next = api(`${root}/git/trees`, { base_tree, tree });
  if (next.sha === base_tree) return "unchanged";
  const ref = `refs/heads/${head}`;
  const existing = api(`${root}/git/matching-refs/heads/${head}`).find(
    (item: { ref: string; object: { sha: string } }) => item.ref === ref,
  );
  const commit = api(`${root}/git/commits`, {
    message: `${message}\n\n${body}`,
    tree: next.sha,
    parents: [existing?.object.sha ?? branch.sha],
  });
  if (existing?.object.sha === commit.sha) return "unchanged";
  if (existing)
    api(
      `${root}/git/refs/heads/${head}`,
      { sha: commit.sha, force: false },
      "PATCH",
    );
  else api(`${root}/git/refs`, { ref, sha: commit.sha });
  return api(`${root}/pulls`, {
    head,
    base: branch.name,
    title: message,
    body,
  }).html_url;
}
export function targetRepositoryPolicyError(
  target: string,
  organization: string,
  grants: Record<string, unknown>,
): string | null {
  return Object.hasOwn(grants, target) && target.split("/")[0] === organization
    ? null
    : "Target repository is outside the README language reconciliation policy";
}
export function targetRepositoryMetadataError(
  meta: Pick<Meta, "isArchived" | "isFork">,
): string | null {
  if (meta.isArchived) return "Target repository is archived";
  if (meta.isFork !== false)
    return "Target repository is a fork or fork status is unavailable";
  return null;
}
async function review(
  meta: Meta,
  dir: string,
  report: Report,
  explicitTarget = false,
) {
  if (explicitTarget) {
    const error =
      targetRepositoryPolicyError(meta.fullName, organization, policy) ??
      targetRepositoryMetadataError(meta);
    if (error) throw Error(error);
  }
  const repo = meta.fullName;
  const inventory = branches(repo);
  const base = inventory.find((r) => r.name === meta.defaultBranch);
  if (!base) throw Error("Default branch unavailable");
  const ciOnlyBranches = new Set(
    repositoryBranches(repo, branchPolicy)
      .filter((branch) => branch.ciOnly)
      .map((branch) => branch.branch),
  );
  const refs: Branch[] = inventory.map((r) => ({
    ...r,
    decision: preliminary(r.name, base.name, ciOnlyBranches),
  }));
  report.branches = refs;
  const eligible = policy[repo] && !meta.isArchived && meta.isFork === false;
  // Dedicated main-only view for the two engine refs. Their trees are never
  // treated as product publication targets, and the original stats are not
  // removed by generic single-product reconciliation during the migration.
  if (repo === "fongap-labs/delta" && base.name === "main" && eligible) {
    const dsh = refs.find(r => r.name === "engine/dsh");
    const dah = refs.find(r => r.name === "engine/dah");
    if ((dsh && dah) || mirrorOnly) {
      if (!dsh || !dah) throw Error("Missing one or more Delta engine refs");
      const root = api(`repos/${repo}/git/trees/${base.sha}`);
      if (root.truncated) throw Error("Incomplete root tree");
      const entry = root.tree.find((t: {path: string; type: string}) => t.path === "README.md" && t.type === "blob");
      if (!entry) throw Error("Missing Delta README");
      const readme = Buffer.from(api(`repos/${repo}/git/blobs/${entry.sha}`).content, "base64").toString("utf8");
      if (!readme.includes(engineStart) && !readme.includes(engineEnd)) {
        report.skip = "engine status migration not yet accepted";
        return;
      }
      const previous = previousStatus(readme);
      const route = dahPublicationRoute();
      const release = route ? discoverDahRelease(list(`repos/${repo}/releases`), dah.sha, api, route) : null;
      const hasNewRelease = release && (!previous.dah.published || release.date > previous.dah.date || (release.tag === previous.dah.releaseTag && (release.sha !== previous.dah.sha || release.version !== previous.dah.version || release.date !== previous.dah.date)));
      if (mirrorOnly) {
        // No clone or DAH scan when the immutable mirror and product lock
        // have not changed. A scanner upgrade is handled by weekly/manual.
        if (previous.scanner !== version) { report.skip = "await full scan after scanner change"; return; }
        const lock = JSON.parse(Buffer.from(api(`repos/${repo}/contents/engine/lock.json?ref=${base.sha}`).content, "base64").toString("utf8")).engine;
        if (!hasNewRelease && previous.dsh.sha === dsh.sha && previous.lock.version === lock.version && previous.lock.sha === lock.commit) {
          report.skip = "engine publication, mirror and lock unchanged";
          return;
        }
      }
      fetchObjects(dir, repo, [base, dsh, ...(!mirrorOnly || hasNewRelease ? [dah] : []), ...(hasNewRelease && release ? [{name:"published DAH",sha:release.sha}] : []), ...(!mirrorOnly && previous.scanner !== version ? [{name:"displayed DAH",sha:previous.dah.sha}] : [])]);
      const state = await collectStatus({
        dir, main: base.sha, dsh: dsh.sha, dah: dah.sha, previous, mirrorOnly, release, api,
        count: sha => cached(meta, ["engine-language", sha], () => countLanguages(dir, sha)),
      });
      const paths = filesAt(dir, base.sha);
      const svg = paths.some(f => f.path === engineAsset) ? git(dir, ["show", `${base.sha}:${engineAsset}`]) : null;
      const plan = enginePlan(readme, null, svg, state);
      const branch = refs.find(r => r.name === base.name)!;
      branch.files = Object.keys(plan);
      report.products = 1;
      report.multiple = false;
      if (output && branch.files.length) {
        const path = join(output, hash([repo, branch.name]).slice(0, 16));
        mkdirSync(path, { recursive: true });
        branch.preview = path;
        for (const [name, text] of Object.entries(plan))
          if (text !== null) writeFileSync(join(path, name.split("/").at(-1) ?? name), text);
      }
      if (apply && branch.files.length) {
        if (!scope.includes("delta")) throw Error("Missing central PR authorization");
        const fresh = api(`repos/${repo}`);
        const current = branches(repo);
        if (fresh.id !== meta.id || fresh.archived || fresh.fork || fresh.default_branch !== base.name ||
          [base,dsh,...(mirrorOnly && !hasNewRelease ? [] : [dah])].some(r => current.find(x => x.name === r.name)?.sha !== r.sha))
          throw Error("Inventory changed; defer");
        branch.pr = publish(repo, branch, plan);
      }
      return;
    }
  }
  if (mirrorOnly) throw Error("Mirror-only status target is not eligible");
  const candidates = refs.filter((r) => !r.decision);
  let fetched = false;
  function fetchOnce() {
    if (!fetched) {
      fetchObjects(dir, repo, [base!, ...candidates]);
      fetched = true;
    }
  }
  if (candidates.length) {
    const prs: Pull[] = list(`repos/${repo}/pulls?state=all`).filter(
      (p: Pull) => p.head.repo?.full_name === repo,
    );
    for (const r of candidates) {
      r.decision = await cached(
        meta,
        [repo, base, r.name, r.sha, prs.map((p) => [p.number, p.updated_at])],
        () => {
          fetchOnce();
          return classify(dir, base, r, prs);
        },
      );
    }
  }
  const products = refs.filter(
    (r) => r.decision && ["DEFAULT", "PRODUCT"].includes(r.decision[0]),
  );
  report.products = products.length;
  report.multiple = products.length >= 2;
  if (!eligible) {
    report.skip = "archived, fork or outside policy";
    return;
  }
  if (!report.multiple) {
    if (refs.some((r) => !r.decision || r.decision[0] === "UNKNOWN")) {
      report.skip = "classification incomplete";
      return;
    }
    const marker = await cached(meta, [repo, "marker", base.sha], () => {
      const root = api(`repos/${repo}/git/trees/${base.sha}`);
      if (root.truncated) throw Error("Incomplete root tree");
      const file = root.tree.find(
        (t: { path: string; type: string }) =>
          t.path === "README.md" && t.type === "blob",
      );
      return Boolean(
        file &&
          Buffer.from(
            api(`repos/${repo}/git/blobs/${file.sha}`).content,
            "base64",
          ).includes("<!-- BEGIN GENERATED readme-language-stats -->"),
      );
    });
    if (!marker) return;
  }
  const plans: [Branch, Plan][] = [];
  for (const r of products) {
    const result = await cached(
      meta,
      [repo, "plan", r.sha, report.multiple],
      async () => {
        fetchOnce();
        const files = filesAt(dir, r.sha);
        const legacy = files.some(
          (f) => f.path === ".github/workflows/language-stats.yml",
        );
        const source = files.filter(
          (f) => f.path !== asset && f.path !== "README.md",
        );
        const data = report.multiple
          ? await cached(meta, ["bytes", hash(source)], () =>
              countLanguages(dir, r.sha),
            )
          : [];
        const svg = chart(data);
        const plan: Plan = changes(dir, r.sha, svg);
        return { data, plan, legacy };
      },
    );
    r.data = result.data;
    r.files = Object.keys(result.plan);
    if (result.legacy) r.warning = "retire existing workflow first";
    if (output && r.files.length) {
      const path = join(output, hash([repo, r.name]).slice(0, 16));
      mkdirSync(path, { recursive: true });
      r.preview = path;
      for (const [name, text] of Object.entries(result.plan))
        if (text !== null)
          writeFileSync(join(path, name.split("/").at(-1) ?? name), text);
    }
    if (r.files.length && !result.legacy) plans.push([r, result.plan]);
  }
  if (!apply || !plans.length) return;
  if (!scope.includes(repo.split("/")[1] ?? ""))
    throw Error("Missing central PR authorization");
  const fresh = api(`repos/${repo}`);
  if (
    fresh.id !== meta.id ||
    fresh.archived ||
    fresh.fork ||
    fresh.default_branch !== base.name ||
    hash(branches(repo)) !== hash(inventory)
  )
    throw Error("Inventory changed; defer");
  for (const [r, plan] of plans) r.pr = publish(repo, r, plan);
}
/** Deferred reviews are retried by the next intake; only real errors fail the run. */
export function isDeferredReview(message: string): boolean {
  return (
    message === "Inventory changed; defer" ||
    message === "Rate limited; defer to next intake"
  );
}

async function run() {
  if (mirrorOnly && target !== "fongap-labs/delta") throw Error("Mirror-only update requires exact Delta scope");
  if (target) {
    const error = targetRepositoryPolicyError(target, organization, policy);
    if (error) throw Error(error);
  }
  const repos = await discoverOrganizationRepositoryMetadata(
    { get: async (path) => (target ? [api(`repos/${target}`)] : api(path)) },
    organization,
  );
  if (cache && existsSync(cache))
    for (const key of readdirSync(cache)) {
      if (
        /^[a-f0-9]{64}$/.test(key) &&
        Date.now() - statSync(join(cache, key)).mtimeMs > 30 * 86400000
      )
        rmSync(join(cache, key));
    }
  for (const meta of repos) {
    if (apply && !scope.includes(meta.fullName.split("/")[1] ?? "")) continue;
    const dir = mkdtempSync(join(tmpdir(), "aw-language-"));
    const report: Report = { ...meta };
    try {
      await review(meta, dir, report, Boolean(target));
    } catch (error) {
      report.error = error instanceof Error ? error.message : "Unknown error";
      for (const ref of report.branches ?? [])
        ref.decision ??= ["UNKNOWN", report.error];
      if (!isDeferredReview(report.error)) process.exitCode = 1;
    } finally {
      rmSync(dir, { recursive: true, force: true });
      console.log(
        JSON.stringify(
          meta.isPrivate && process.env.GITHUB_ACTIONS
            ? {
                private: true,
                products: report.products,
                failed: Boolean(report.error) && !isDeferredReview(report.error ?? ""),
              }
            : report,
        ),
      );
    }
    if (report.error?.includes("Rate limited")) break;
  }
}
if (import.meta.main) await run();
