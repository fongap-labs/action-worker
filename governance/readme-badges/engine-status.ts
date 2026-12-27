import { createHash } from "node:crypto";
import {
  governedBranch,
  assertReleaseTag,
  type GovernedBranch,
} from "../../scripts/branch-publication-policy.ts";
import { chartRows, asset, owned } from "./composition.ts";
import type { Language } from "./languages.ts";
import { git, version } from "./languages.ts";

export const engineAsset = "docs/assets/engine-status.svg";
export const engineStart = "<!-- DELTA_ENGINE_STATUS_START -->";
export const engineEnd = "<!-- DELTA_ENGINE_STATUS_END -->";
const heading = "## 内核状态";
const legacyStart = "<!-- BEGIN GENERATED readme-language-stats -->";
const legacyEnd = "<!-- END GENERATED readme-language-stats -->";
const shaPattern = /^[a-f0-9]{40}$/;
const semver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const upstream = "deepseek-ai/deepseek-harness";
const delta = "fongap-labs/delta";
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const validSha = (v: unknown): v is string =>
  typeof v === "string" && shaPattern.test(v);
const validVersion = (v: unknown): v is string =>
  typeof v === "string" && semver.test(v);
const validDate = (v: unknown): v is string =>
  typeof v === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(v) &&
  Number.isFinite(Date.parse(v));
const xml = (v: string) =>
  v
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
type Api = (path: string) => {
  sha?: string;
  tree?: { sha: string };
  object?: { type: string; sha: string };
  status?: string;
  ahead_by?: number;
  tag_name?: string;
  draft?: boolean;
  published_at?: string;
};
export type Kernel = {
  ref: string;
  sha: string;
  tree: string;
  version: string | null;
  date: string;
  source: string;
  previous: string | null;
  commits: number | null;
  languages: Language[];
  hasReleaseNotes?: boolean;
};
export type DahKernel = Kernel & {
  baseline: string;
  published: boolean;
  releaseTag: string | null;
};
export type DahRelease = {
  sha: string;
  version: string;
  tag: string;
  date: string;
};
export type ReleaseRecord = {
  tag_name?: string;
  target_commitish?: string;
  published_at?: string;
  draft?: boolean;
  prerelease?: boolean;
  body?: string;
};
export type EngineStatus = {
  schema: 1;
  scanner: string;
  dsh: Kernel;
  dah: DahKernel;
  lock: { version: string; sha: string };
};
type Plan = Record<string, string | null>;
function requireKernel(k: Kernel, ref: string) {
  if (
    !k ||
    k.ref !== ref ||
    !validSha(k.sha) ||
    !validSha(k.tree) ||
    !validSha(k.source) ||
    (k.version !== null && !validVersion(k.version)) ||
    !validDate(k.date) ||
    (k.previous !== null && !validSha(k.previous)) ||
    (k.commits !== null &&
      (!Number.isSafeInteger(k.commits) || k.commits < 0)) ||
    !Array.isArray(k.languages) ||
    !k.languages.length ||
    k.languages.some(
      (l) =>
        !l ||
        typeof l.name !== "string" ||
        !/^[\w .+/#()-]{1,80}$/.test(l.name) ||
        !Number.isSafeInteger(l.bytes) ||
        l.bytes <= 0 ||
        !/^#[\da-f]{6}$/i.test(l.color),
    )
  )
    throw Error("Invalid kernel state");
}
function validate(s: EngineStatus) {
  if (
    s?.schema !== 1 ||
    typeof s.scanner !== "string" ||
    !validVersion(s.lock?.version) ||
    !validSha(s.lock?.sha)
  )
    throw Error("Invalid engine status");
  requireKernel(s.dsh, "engine/dsh");
  requireKernel(s.dah, "engine/dah");
  if (
    s.dah.source !== s.dah.sha ||
    !s.dsh.version ||
    !validSha(s.dah.baseline) ||
    typeof s.dah.published !== "boolean" ||
    (s.dah.published
      ? !validVersion(s.dah.version) ||
        !s.dah.releaseTag ||
        !/^[a-z0-9-]+-v[0-9.]+$/.test(s.dah.releaseTag)
      : s.dah.version !== null ||
        s.dah.releaseTag !== null ||
        s.dah.sha !== s.dah.baseline)
  )
    throw Error("Invalid engine identity");
  return s;
}
function bounded(readme: string, start: string, end: string) {
  if (
    readme.split(start).length !== 2 ||
    readme.split(end).length !== 2 ||
    readme.indexOf(start) >= readme.indexOf(end)
  )
    throw Error("Missing or ambiguous engine status markers");
  return {
    first: readme.indexOf(start),
    last: readme.indexOf(end) + end.length,
  };
}
export function previousStatus(readme: string): EngineStatus {
  const { first, last } = bounded(readme, engineStart, engineEnd);
  const region = readme.slice(first, last);
  if (
    readme.slice(last).trim() ||
    !readme
      .slice(0, first)
      .replaceAll("\r\n", "\n")
      .endsWith(heading + "\n\n") ||
    readme.split(heading).length !== 2 ||
    region.split("<!-- AW_ENGINE_STATUS_V1 ").length !== 2
  )
    throw Error("Invalid generated engine region");
  const payload = /<!-- AW_ENGINE_STATUS_V1 ([A-Za-z0-9+/=]+) -->/.exec(
    region,
  )?.[1];
  if (!payload) throw Error("Missing generated engine status data");
  return validate(JSON.parse(Buffer.from(payload, "base64").toString("utf8")));
}
function lockAt(dir: string, main: string) {
  const engine = JSON.parse(
    git(dir, ["show", `${main}:engine/lock.json`]),
  ).engine;
  if (
    !validVersion(engine?.version) ||
    !validSha(engine?.commit) ||
    engine.repository !== `https://github.com/${upstream}`
  )
    throw Error("Invalid actual Delta runtime lock");
  return { version: engine.version, sha: engine.commit };
}
function mirrorIdentity(dir: string, snapshot: string, api: Api) {
  const message = git(dir, ["show", "-s", "--format=%B", snapshot]);
  const field = (key: string) => {
    const matches = message
      .split("\n")
      .filter((line) => line.startsWith(key + ": "));
    if (matches.length !== 1) throw Error("Invalid mirror snapshot metadata");
    return matches[0]!.slice(key.length + 2);
  };
  const tree = git(dir, ["rev-parse", `${snapshot}^{tree}`]).trim();
  const version = field("Upstream-Version"),
    tag = field("Upstream-Tag"),
    source = field("Upstream-Commit");
  if (
    field("Snapshot-Format") !== "delta-dsh-engine-v1" ||
    field("Upstream-Repository") !== upstream ||
    !validVersion(version) ||
    tag !== "dsh-v" + version ||
    !validSha(source) ||
    field("Upstream-Tree") !== tree
  )
    throw Error("Invalid mirror source identity");
  const official = api(`repos/${upstream}/git/commits/${source}`);
  let tagRef = api(`repos/${upstream}/git/ref/tags/${tag}`).object;
  for (let i = 0; tagRef?.type === "tag" && i < 4; i++) {
    if (!validSha(tagRef.sha)) throw Error("Invalid upstream tag object");
    tagRef = api(`repos/${upstream}/git/tags/${tagRef.sha}`).object;
  }
  if (
    official.sha !== source ||
    official.tree?.sha !== tree ||
    tagRef?.type !== "commit" ||
    tagRef.sha !== source
  )
    throw Error("Upstream mirror tree/tag mismatch");
  let hasReleaseNotes = false;
  try {
    const release = api(`repos/${upstream}/releases/tags/${tag}`);
    hasReleaseNotes =
      release.tag_name === tag &&
      release.draft === false &&
      validDate(release.published_at);
  } catch (error) {
    if (!(error instanceof Error) || !/HTTP 404|Not Found/i.test(error.message))
      throw error;
  }
  return { tree, version, source, hasReleaseNotes };
}
function dateAt(dir: string, sha: string) {
  const date = new Date(git(dir, ["show", "-s", "--format=%cI", sha]).trim())
    .toISOString()
    .replace(".000Z", "Z");
  if (!validDate(date)) throw Error("Invalid commit date");
  return date;
}
function comparison(
  api: Api,
  repo: string,
  previous: Kernel | undefined,
  source: string,
) {
  if (!previous) return { previous: null, commits: null };
  if (previous.source === source)
    return { previous: previous.previous, commits: previous.commits };
  const result = api(`repos/${repo}/compare/${previous.source}...${source}`);
  if (
    result.status !== "ahead" ||
    !Number.isSafeInteger(result.ahead_by) ||
    (result.ahead_by ?? 0) <= 0
  )
    return { previous: previous.source, commits: null };
  return { previous: previous.source, commits: result.ahead_by as number };
}
/** Only a published stable Release with the centrally governed DAH route,
 * exact immutable tag, provenance source, and branch ancestry is admissible.
 * No current DAH publication route exists; do not invent one or infer it from
 * ordinary commits, manifest versions, draft releases or the product tag. */
export function dahPublicationRoute() {
  return governedBranch(delta, "engine/dah");
}
export function discoverDahRelease(
  releases: ReleaseRecord[],
  head: string,
  api: Api,
  route: GovernedBranch | undefined,
  checkTag = assertReleaseTag,
): DahRelease | null {
  if (
    !route ||
    route.branch !== "engine/dah" ||
    route.repository !== delta ||
    !route.releaseId ||
    !route.channels.includes("stable")
  )
    return null;
  const prefix = route.releaseId + "-v";
  const candidates = releases
    .filter(
      (r) =>
        r.draft === false &&
        r.prerelease === false &&
        validDate(r.published_at) &&
        r.tag_name?.startsWith(prefix),
    )
    .sort((a, b) => b.published_at!.localeCompare(a.published_at!));
  const release = candidates[0];
  if (!release) return null;
  const tag = release.tag_name!;
  const version = tag.slice(prefix.length);
  checkTag(delta, route.branch, route.releaseKey, version, false, tag);
  const lines = (release.body ?? "").split(/\r?\n/);
  const routeLines = lines.filter((l) => l.startsWith("Route: "));
  const sourceLines = lines.filter((l) => l.startsWith("Source: "));
  if (
    routeLines.length !== 1 ||
    routeLines[0] !== "Route: engine/dah" ||
    sourceLines.length !== 1
  )
    throw Error("DAH release provenance missing or ambiguous");
  const source = sourceLines[0]!.match(
    /^Source: https:\/\/github\.com\/fongap-labs\/delta\/commit\/([a-f0-9]{40})$/,
  )?.[1];
  let ref = api(`repos/${delta}/git/ref/tags/${tag}`).object;
  for (let depth = 0; ref?.type === "tag" && depth < 4; depth++) {
    if (!validSha(ref.sha)) throw Error("Invalid DAH tag object");
    ref = api(`repos/${delta}/git/tags/${ref.sha}`).object;
  }
  if (
    !validSha(source) ||
    ref?.type !== "commit" ||
    ref.sha !== source ||
    release.target_commitish !== source
  )
    throw Error("DAH release version/commit mismatch");
  if (source !== head) {
    const ancestry = api(`repos/${delta}/compare/${source}...${head}`);
    if (ancestry.status !== "ahead")
      throw Error("DAH release is not on the engine/dah line");
  }
  return { sha: source, version, tag, date: release.published_at! };
}
export async function collectStatus(opts: {
  dir: string;
  main: string;
  dsh: string;
  dah: string;
  previous?: EngineStatus;
  mirrorOnly: boolean;
  release?: DahRelease | null;
  api: Api;
  count: (sha: string) => Promise<Language[]>;
}): Promise<EngineStatus> {
  const { dir, main, dsh, dah, previous, mirrorOnly, api, count } = opts;
  if (![main, dsh, dah].every(validSha)) throw Error("Invalid engine refs");
  if (mirrorOnly && (!previous || previous.scanner !== version))
    throw Error("Mirror-only update requires matching scanner baseline");
  const lock = lockAt(dir, main);
  const identity = mirrorIdentity(dir, dsh, api);
  const dshState: Kernel = {
    ref: "engine/dsh",
    sha: dsh,
    ...identity,
    date: dateAt(dir, dsh),
    ...comparison(api, upstream, previous?.dsh, identity.source),
    languages:
      previous?.dsh.sha === dsh && previous.scanner === version
        ? previous.dsh.languages
        : await count(dsh),
  };
  const release = opts.release ?? null;
  const existing = previous?.dah;
  if (
    release &&
    (!validSha(release.sha) ||
      !validVersion(release.version) ||
      !validDate(release.date))
  )
    throw Error("Invalid DAH release snapshot");
  // A previously accepted release is never rolled back by a missing/draft
  // release, a normal branch commit, or an older publication event.
  if (
    release &&
    existing?.published &&
    release.tag === existing.releaseTag &&
    (release.sha !== existing.sha ||
      release.version !== existing.version ||
      release.date !== existing.date)
  )
    throw Error("DAH release identity changed");
  const newer =
    release && (!existing?.published || release.date > existing.date);
  const effectiveRelease = newer ? release : null;
  const baseline = existing?.baseline ?? dah;
  const sha = effectiveRelease?.sha ?? existing?.sha ?? baseline;
  const dahState: DahKernel =
    !effectiveRelease && existing && previous?.scanner === version
      ? existing
      : {
          ref: "engine/dah",
          sha,
          source: sha,
          tree: git(dir, ["rev-parse", `${sha}^{tree}`]).trim(),
          version: effectiveRelease?.version ?? existing?.version ?? null,
          baseline,
          published: Boolean(effectiveRelease || existing?.published),
          releaseTag: effectiveRelease?.tag ?? existing?.releaseTag ?? null,
          date:
            effectiveRelease?.date ?? existing?.date ?? dateAt(dir, baseline),
          ...comparison(api, delta, existing, sha),
          languages:
            existing?.sha === sha && previous?.scanner === version
              ? existing.languages
              : await count(sha),
        };
  return validate({
    schema: 1,
    scanner: version,
    dsh: dshState,
    dah: dahState,
    lock,
  });
}
export function engineChart(s: EngineStatus) {
  validate(s);
  const groups = [chartRows(s.dsh.languages)!, chartRows(s.dah.languages)!];
  const height = 228 + Math.max(...groups.map((g) => g.rows.length)) * 23 + 14;
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="660" height="${height}" viewBox="0 0 660 ${height}" role="img" aria-label="DSH and DAH language composition">`,
    "<style>svg{font-family:system-ui,sans-serif;fill:#1f2328;font-variant-numeric:tabular-nums} .card{fill:#fff;stroke:#d0d7de} .muted{fill:#57606a}.dsh{fill:#4D6BFE}.dah{fill:#286F78}@media(prefers-color-scheme:dark){svg{fill:#f0f6fc}.card{fill:#161b22;stroke:#30363d}.muted{fill:#b1bac4}.dsh,.dah{fill:#f0f6fc}}</style>",
  ];
  for (const [i, group] of groups.entries()) {
    const x = i * 330 + 8,
      cx = x + 157,
      cy = 130;
    const name =
      i === 0 ? "DSH · DeepSeek Harness" : "DAH · Delta Agent Harness";
    const brand = i === 0 ? "#4D6BFE" : "#286F78";
    parts.push(
      `<rect class="card" x="${x}" y="8" width="314" height="${height - 16}" rx="10"/>`,
      `<rect x="${x + 16}" y="25" width="5" height="19" rx="2" fill="${brand}"/>`,
      `<text x="${x + 29}" y="40" font-size="17" font-weight="bold" class="${i === 0 ? "dsh" : "dah"}">${name}</text>`,
    );
    let start = 0;
    for (const row of group.rows) {
      const share = row.bytes / group.total;
      parts.push(
        `<circle cx="${cx}" cy="${cy}" r="63" fill="none" stroke="${row.color}" stroke-width="23" pathLength="1" stroke-dasharray="${share} 1" transform="rotate(${(360 * start) / group.total - 90} ${cx} ${cy})"/>`,
      );
      start += row.bytes;
    }
    const first = group.rows[0]!;
    parts.push(
      `<text x="${cx}" y="${cy - 8}" text-anchor="middle" font-size="13">${xml(first.name)}</text>`,
      `<text x="${cx}" y="${cy + 20}" text-anchor="middle" font-size="24" font-weight="bold">${((100 * first.bytes) / group.total).toFixed(1)}%</text>`,
    );
    for (const [index, row] of group.rows.entries()) {
      const y = 222 + index * 23;
      parts.push(
        `<circle cx="${x + 22}" cy="${y}" r="5" fill="${row.color}"/><text x="${x + 35}" y="${y + 4}" font-size="13">${xml(row.name)}</text><text x="${x + 294}" y="${y + 4}" font-size="13" text-anchor="end">${((100 * row.bytes) / group.total).toFixed(1)}%</text>`,
      );
    }
  }
  parts.push("</svg>", "");
  const body = parts.join("\n");
  return `<!-- action-worker engine-status ${digest(body)} -->\n${body}`;
}
function engineOwned(svg: string | null) {
  return (
    !!svg &&
    svg.startsWith(
      `<!-- action-worker engine-status ${digest(svg.slice(svg.indexOf("\n") + 1))} -->\n`,
    )
  );
}
function diffCell(k: Kernel, repository: string) {
  if (!k.previous) return "暂无数据（首次展示）";
  const link = `https://github.com/${repository}/compare/${k.previous}...${k.source}`;
  return k.commits === null
    ? `[查看 Git 差异](${link})`
    : `[${k.commits} 个提交](${link})`;
}
export function renderRegion(s: EngineStatus, eol = "\n") {
  const { dsh, dah, lock } = validate(s);
  const region = [
    engineStart,
    "<!-- Automatically maintained by Action Worker. -->",
    `<!-- AW_ENGINE_STATUS_V1 ${Buffer.from(JSON.stringify(s)).toString("base64")} -->`,
    "",
    '<div align="center">',
    `<img src="${engineAsset}" width="660" alt="DSH 与 DAH 内核语言构成圆环图">`,
    "</div>",
    "",
    "| 状态 | DSH | DAH |",
    "| :--- | :--- | :--- |",
    `| 版本 | [${dsh.version}](https://github.com/${upstream}/${dsh.hasReleaseNotes ? "releases/tag" : "tree"}/dsh-v${dsh.version})（镜像） | ${dah.published ? `[${dah.version}](https://github.com/${delta}/releases/tag/${dah.releaseTag})` : "未发布"} |`,
    `| 锁定 / 接入 | [${lock.version}](https://github.com/${upstream}/commit/${lock.sha})（主线锁定） | 未接入 |`,
    `| 日期（UTC） | ${dsh.date.slice(0, 10)}（镜像快照提交） | ${dah.date.slice(0, 10)}（${dah.published ? "正式发布" : "研发基线"}） |`,
    `| Commit | [${dsh.source.slice(0, 12)}](https://github.com/${upstream}/commit/${dsh.source})（上游） | [${dah.sha.slice(0, 12)}](https://github.com/${delta}/commit/${dah.sha}) |`,
    `| 变更 | ${diffCell(dsh, upstream)} | ${dah.published ? diffCell(dah, delta) : "首次建立研发基线；暂无正式版本变更"} |`,
    `| 源码入口 | [engine/dsh](https://github.com/${delta}/tree/engine/dsh) | [engine/dah](https://github.com/${delta}/tree/engine/dah) |`,
    "",
    "锁定版本以 [engine/lock.json](engine/lock.json) 为准，不代表实际发行。DAH 未发布期间展示固定研发基线。语言占比按中央统计规则计算，低于 0.1% 合并为 Other。",
    "",
    engineEnd,
  ];
  return region.join(eol);
}
export function enginePlan(
  readme: string,
  old: string | null,
  svg: string | null,
  s: EngineStatus,
  bootstrap = false,
): Plan {
  const eol = readme.includes("\r\n") ? "\r\n" : "\n";
  const bounds = bootstrap
    ? bounded(readme, legacyStart, legacyEnd)
    : bounded(readme, engineStart, engineEnd);
  if (readme.slice(bounds.last).trim())
    throw Error("Engine status must remain at README end");
  if (bootstrap) {
    if (
      readme.includes(engineStart) ||
      readme.includes(engineEnd) ||
      readme.includes(heading)
    )
      throw Error("Existing engine status markers");
    const legacy = [
      legacyStart,
      '<div align="center">',
      `<img src="${asset}" width="480" alt="仓库语言构成">`,
      "</div>",
      legacyEnd,
    ].join(eol);
    if (
      readme.slice(bounds.first, bounds.last) !== legacy ||
      (old && !owned(old))
    )
      throw Error("Unrecognized old generated region");
  } else {
    previousStatus(readme);
    if (!engineOwned(svg)) throw Error("Unmanaged or missing engine SVG");
  }
  const text =
    readme.slice(0, bounds.first) +
    (bootstrap ? heading + eol + eol : "") +
    renderRegion(s, eol) +
    readme.slice(bounds.last);
  const next = engineChart(s);
  const plan: Plan = {};
  if (text !== readme) plan["README.md"] = text;
  if (next !== svg) plan[engineAsset] = next;
  // The old asset is already absent in the reviewed main. Preserve a present asset
  // unless the caller has separately verified no other consumers.
  return plan;
}
