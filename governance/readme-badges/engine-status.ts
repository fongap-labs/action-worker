import { createHash } from "node:crypto";
import {
  governedBranch,
  assertReleaseTag,
  type GovernedBranch,
} from "../../scripts/branch-publication-policy.ts";
import { chartRows, asset, owned } from "./composition.ts";
import { isDshHeadRef, parseMirrorSnapshot } from "../../scripts/dsh-mirror-identity.ts";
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
  default_branch?: string;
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
  upstreamRef?: string;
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
    (s.dsh.upstreamRef === undefined
      ? !validVersion(s.dsh.version)
      : !isDshHeadRef(s.dsh.upstreamRef) || s.dsh.version !== null || s.dsh.hasReleaseNotes === true) ||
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
  const tree = git(dir, ["rev-parse", `${snapshot}^{tree}`]).trim();
  const parents = git(dir, ["show", "-s", "--format=%P", snapshot]).trim().split(/\s+/u).filter(Boolean);
  const identity = parseMirrorSnapshot({ sha: snapshot, parents, commit: { message, tree: { sha: tree } } });
  const source = identity.sha;
  const official = api(`repos/${upstream}/git/commits/${source}`);
  if (official.sha !== source || official.tree?.sha !== tree) throw Error("Upstream mirror tree mismatch");
  if ("ref" in identity) {
    const branch = identity.ref.slice("refs/heads/".length);
    if (api(`repos/${upstream}`).default_branch !== branch) throw Error("Upstream mirror default branch mismatch");
    const current = api(`repos/${upstream}/git/ref/${identity.ref.slice("refs/".length)}`).object;
    if (current?.type !== "commit" || !validSha(current.sha)) throw Error("Upstream mirror HEAD unavailable");
    if (current.sha !== source && api(`repos/${upstream}/compare/${source}...${current.sha}`).status !== "ahead") {
      throw Error("Upstream mirror HEAD ancestry mismatch");
    }
    return { tree, version: null, source, hasReleaseNotes: false, upstreamRef: identity.ref };
  }
  const { tag, version } = identity;
  let tagRef = api(`repos/${upstream}/git/ref/tags/${tag}`).object;
  for (let i = 0; tagRef?.type === "tag" && i < 4; i++) {
    if (!validSha(tagRef.sha)) throw Error("Invalid upstream tag object");
    tagRef = api(`repos/${upstream}/git/tags/${tagRef.sha}`).object;
  }
  if (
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
  const { dsh, dah, lock } = validate(s);
  const kernels = [dsh, dah];
  const groups = kernels.map((k) => chartRows(k.languages)!);
  const width = 860;
  const height = 534 + Math.max(...groups.map((g) => g.rows.length)) * 29 + 22;
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="DSH and DAH engine status and language composition">`,
    "<style>svg{font-family:system-ui,sans-serif;fill:#1f2328;font-variant-numeric:tabular-nums}.card{fill:#fff;stroke:#d0d7de}.muted{fill:#57606a}.rule{fill:#d0d7de}.dsh{fill:#4D6BFE}.dah{fill:#286F78}@media(prefers-color-scheme:dark){svg{fill:#f0f6fc}.card{fill:#0d1117;stroke:#30363d}.muted{fill:#b1bac4}.rule{fill:#30363d}.dsh{fill:#92a5ff}.dah{fill:#79bbc1}}</style>",
    `<rect class="card" x="1" y="1" width="${width - 2}" height="${height - 2}" rx="14"/>`,
  ];
  for (const [i, group] of groups.entries()) {
    const k = kernels[i]!;
    const x = 18 + i * 421,
      right = x + 403,
      cx = x + 201.5,
      cy = 437;
    const name = i === 0 ? "DSH" : "DAH";
    const brand = i === 0 ? "#4D6BFE" : "#286F78";
    const brandClass = i === 0 ? "dsh" : "dah";
    const label = (
      y: number,
      value: string,
      size = 16,
      klass = "",
      bold = false,
      at = x,
      align = "start",
    ) =>
      `<text x="${at}" y="${y}" font-size="${size}" text-anchor="${align}"${klass ? ` class="${klass}"` : ""}${bold ? ' font-weight="bold"' : ""}>${xml(value)}</text>`;
    const rule = (y: number) =>
      `<rect class="rule" x="${x}" y="${y}" width="403" height="1"/>`;
    const field = (y: number, key: string, value: string) => [
      label(y, key, 15, "muted"),
      label(y, value, 15, "", false, right, "end"),
    ];
    parts.push(
      `<rect x="${x}" y="18" width="403" height="5" rx="2.5" fill="${brand}"/>`,
      label(53, name, 25, brandClass, true),
      label(
        78,
        i === 0 ? "DeepSeek Harness" : "Delta Agent Harness",
        17,
        "muted",
      ),
      label(101, i === 0 ? "上游镜像" : "自研内核", 15, "muted"),
      rule(115),
      label(138, i === 0 ? (dsh.upstreamRef ? "上游快照" : "镜像版本") : "研发版本", 15, "muted"),
      label(172, k.version ?? (i === 0 ? "HEAD" : "未发布"), 29, "", true),
      ...field(
        199,
        i === 0 ? "锁定版本" : "产品接入",
        i === 0 ? lock.version : "未接入",
      ),
      ...field(
        224,
        i === 0
          ? "同步日期"
          : dah.published
            ? "发布日期"
            : "基线日期",
        k.date.slice(0, 10),
      ),
      ...field(249, "Commit", k.source.slice(0, 12)),
      rule(264),
      label(289, "版本变更", 19, "", true),
    );
    if (i === 1 && !dah.published) {
      parts.push(
        label(313, "首次建立研发基线"),
        label(335, "暂无正式版本变更", 15, "muted"),
      );
    } else {
      const summary = !k.previous
        ? "暂无数据（首次展示）"
        : k.commits === null
          ? "查看 Git 差异"
          : `${k.commits} 个提交`;
      parts.push(
        label(313, summary),
        label(
          335,
          (i === 0 && dsh.hasReleaseNotes) || (i === 1 && dah.published)
            ? "版本说明见下方链接"
            : k.previous
              ? "源码差异见下方链接"
              : "上游版本见下方链接",
          15,
          "muted",
        ),
      );
    }
    parts.push(rule(350));
    const circumference = 2 * Math.PI * 62;
    let start = 0;
    for (const row of group.rows) {
      const share = row.bytes / group.total;
      parts.push(
        `<circle cx="${cx}" cy="${cy}" r="62" fill="none" stroke="${row.color}" stroke-width="21" stroke-dasharray="${share * circumference} ${circumference}" transform="rotate(${(360 * start) / group.total - 90} ${cx} ${cy})"/>`,
      );
      start += row.bytes;
    }
    parts.push(
      label(cy - 1, name, 23, brandClass, true, cx, "middle"),
      label(cy + 19, k.ref, 13, "", false, cx, "middle"),
    );
    for (const [index, row] of group.rows.entries()) {
      const y = 528 + index * 29;
      parts.push(
        `<circle cx="${x + 6}" cy="${y - 5}" r="5.5" fill="${row.color}"/>`,
        label(y, row.name, 16, "", false, x + 20),
        label(
          y,
          (100 * row.bytes) / group.total < 0.1
            ? "<0.1%"
            : `${((100 * row.bytes) / group.total).toFixed(1)}%`,
          16,
          "",
          false,
          right,
          "end",
        ),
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
    `<img src="${engineAsset}" width="860" alt="${xml(`DSH 镜像 ${dsh.version ?? `${dsh.upstreamRef!.slice("refs/heads/".length)} HEAD`}，锁定 ${lock.version}，同步日期 ${dsh.date.slice(0, 10)}；DAH ${dah.version ?? "未发布"}，未接入，${dah.published ? "发布" : "基线"}日期 ${dah.date.slice(0, 10)}。两内核语言构成。`)}">`,
    "</div>",
    "",
    `锁定版本以 [engine/lock.json](engine/lock.json) 为准，不代表实际发行。DSH ${dsh.upstreamRef ? `[上游快照（${dsh.upstreamRef.slice("refs/heads/".length)} HEAD）](https://github.com/${upstream}/commit/${dsh.source})` : `[${dsh.hasReleaseNotes ? "版本说明" : "上游版本"}](https://github.com/${upstream}/${dsh.hasReleaseNotes ? "releases/tag" : "tree"}/dsh-v${dsh.version}) · [提交](https://github.com/${upstream}/commit/${dsh.source})`}${dsh.previous ? ` · ${diffCell(dsh, upstream)}` : ""}；DAH ${dah.published ? `[版本说明](https://github.com/${delta}/releases/tag/${dah.releaseTag}) · [提交](https://github.com/${delta}/commit/${dah.sha})${dah.previous ? ` · ${diffCell(dah, delta)}` : ""}` : `未发布期间展示[固定研发基线](https://github.com/${delta}/commit/${dah.sha})`}。语言占比按中央统计规则计算，低于 0.1% 合并为 Other。`,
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
