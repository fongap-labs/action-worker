import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, version } from "../governance/readme-badges/languages.ts";
import {
  collectStatus,
  enginePlan,
  engineChart,
  previousStatus,
  discoverDahRelease,
  dahPublicationRoute,
  engineStart,
  engineEnd,
  engineAsset,
} from "../governance/readme-badges/engine-status.ts";
test("current central CI-only DAH branch is not a publication route", () => {
  const route = dahPublicationRoute();
  assert.equal(route?.ciOnly, true);
  assert.equal(route?.releaseId, "");
  assert.deepEqual(route?.channels, []);
  assert.equal(discoverDahRelease([], "a".repeat(40), () => {
    assert.fail("CI-only must not fetch publication provenance");
  }, route), null);
});

const source = "a".repeat(40);
const repo = "deepseek-ai/deepseek-harness";
const legacy =
  'readme unchanged\n\n<!-- BEGIN GENERATED readme-language-stats -->\n<div align="center">\n<img src="docs/assets/language-composition.svg" width="480" alt="仓库语言构成">\n</div>\n<!-- END GENERATED readme-language-stats -->\n';
const langs = [
  { name: "TypeScript", bytes: 200, color: "#3178c6" },
  { name: "Rust", bytes: 100, color: "#dea584" },
];
async function fixture(t: import("node:test").TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "delta-engines-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ["init", "--quiet"]);
  git(dir, ["config", "user.name", "fixture"]);
  git(dir, ["config", "user.email", "fixture"]);
  const write = (p: string, v: string) => {
    mkdirSync(join(dir, p.split("/").slice(0, -1).join("/")), {
      recursive: true,
    });
    writeFileSync(join(dir, p), v);
  };
  const tree = () => {
    git(dir, ["add", "."]);
    return git(dir, ["write-tree"]).trim();
  };
  const commit = (tree: string, msg: string) =>
    git(dir, ["commit-tree", tree, "-m", msg]).trim();
  write("a.ts", "let a=1;");
  const mirrorTree = tree();
  const dsh = commit(
    mirrorTree,
    [
      "Delta DSH engine snapshot",
      "",
      "Snapshot-Format: delta-dsh-engine-v1",
      `Upstream-Repository: ${repo}`,
      "Upstream-Tag: dsh-v0.3.0-rc.5",
      "Upstream-Version: 0.3.0-rc.5",
      `Upstream-Commit: ${source}`,
      `Upstream-Tree: ${mirrorTree}`,
    ].join("\n"),
  );
  write("package.json", '{"name":"delta","version":"0.1.0"}');
  const dah = commit(tree(), "DAH root");
  write(
    "engine/lock.json",
    JSON.stringify({
      engine: {
        repository: `https://github.com/${repo}`,
        version: "0.4.0-rc.1",
        commit: "b".repeat(40),
      },
    }),
  );
  const main = commit(tree(), "main root");
  let calls = 0;
  const api = (p: string) => {
    if (p.endsWith("/git/commits/" + source))
      return { sha: source, tree: { sha: mirrorTree } };
    if (p.endsWith("/git/ref/tags/dsh-v0.3.0-rc.5"))
      return { object: { type: "commit", sha: source } };
    if (p.endsWith("/releases/tags/dsh-v0.3.0-rc.5"))
      return {
        tag_name: "dsh-v0.3.0-rc.5",
        draft: false,
        published_at: "2026-12-23T00:00:00Z",
      };
    throw Error("unexpected " + p);
  };
  const count = async (_sha: string) => {
    calls++;
    return langs;
  };
  const opts = { dir, main, dsh, dah, api, count, mirrorOnly: false };
  const s = await collectStatus(opts);
  return { s, opts, calls: () => calls, mirrorTree };
}
test("bootstrap uses only the exact old region; both versions and colors are distinct; unchanged inputs produce no plan", async (t) => {
  const { s, opts, calls } = await fixture(t);
  assert.equal(s.dsh.version, "0.3.0-rc.5");
  assert.equal(s.dah.version, null);
  assert.equal(s.dah.published, false);
  assert.equal(s.dah.baseline, opts.dah);
  assert.equal(s.lock.version, "0.4.0-rc.1");
  assert.equal(s.scanner, version);
  const p = enginePlan(legacy, null, null, s, true);
  const readme = p["README.md"]!,
    svg = p[engineAsset]!;
  assert.equal(
    readme.slice(0, readme.indexOf("## 内核状态")),
    legacy.slice(0, legacy.indexOf("<!-- BEGIN")),
  );
  assert.equal(previousStatus(readme).dsh.source, source);
  assert.match(svg, /#4D6BFE/);
  assert.match(svg, /#286F78/);
  assert.match(svg, /#3178c6/);
  assert.match(svg, /#dea584/);
  assert.equal((svg.match(/class="card"/g) ?? []).length, 1);
  assert.match(svg, /上游镜像/);
  assert.match(svg, /自研内核/);
  assert.match(svg, /0\.3\.0-rc\.5/);
  assert.match(svg, /0\.4\.0-rc\.1/);
  assert.match(svg, /未发布/);
  assert.match(svg, /未接入/);
  assert.match(svg, /engine\/dsh/);
  assert.match(svg, /engine\/dah/);
  assert.match(svg, /height="614" viewBox="0 0 860 614"/);
  assert.match(svg, /cy="437" r="62".*stroke-width="21"/);
  assert.match(svg, /y="528".*TypeScript/);
  assert.match(svg, /同步日期/);
  assert.match(svg, /基线日期/);
  assert.doesNotMatch(svg, /（UTC）/);
  const firstDash = Number(svg.match(/stroke-dasharray="([\d.]+) /)?.[1]);
  assert.ok(Math.abs(firstDash - (2 / 3) * 2 * Math.PI * 62) < 1e-8);
  assert.doesNotMatch(readme, /\| DSH \| DAH \|/);
  assert.match(readme, /DSH \[版本说明\]/);
  assert.match(
    readme,
    /固定研发基线\]\(https:\/\/github.com\/fongap-labs\/delta\/commit\//,
  );
  assert.equal(calls(), 2);
  const next = await collectStatus({ ...opts, previous: s });
  assert.equal(calls(), 2);
  assert.deepEqual(enginePlan(readme, null, svg, next), {});
  assert.deepEqual(
    enginePlan(
      readme,
      null,
      svg,
      await collectStatus({ ...opts, previous: s, mirrorOnly: true }),
    ),
    {},
  );
  assert.equal(calls(), 2);
  for (let i = 0; i < 20; i++)
    assert.deepEqual(
      await collectStatus({ ...opts, dah: "e".repeat(40), previous: s }),
      s,
    );
  assert.equal(calls(), 2);
});
test("untagged default branch mirror displays verified HEAD, not a fictitious version", async (t) => {
  const { opts, mirrorTree, s } = await fixture(t);
  const dsh = git(opts.dir, ["commit-tree", mirrorTree, "-m", [
    "Delta DSH engine snapshot", "", "Snapshot-Format: delta-dsh-engine-v2",
    `Upstream-Repository: ${repo}`, "Upstream-Ref: refs/heads/master",
    `Upstream-Commit: ${source}`, `Upstream-Tree: ${mirrorTree}`,
  ].join("\n")]).trim();
  const live = "f".repeat(40);
  const api = (path: string) => {
    if (path === `repos/${repo}`) return { default_branch: "master" };
    if (path.endsWith("/git/ref/heads/master")) return { object: { type: "commit", sha: live } };
    if (path.endsWith(`/compare/${source}...${live}`)) return { status: "ahead" };
    assert.doesNotMatch(path, /tags|releases/);
    return opts.api(path);
  };
  const state = await collectStatus({ ...opts, dsh, api, previous: s });
  assert.equal(state.dsh.version, null);
  assert.equal(state.dsh.upstreamRef, "refs/heads/master");
  assert.equal(state.lock.version, s.lock.version);
  const plan = enginePlan(legacy, null, null, state, true);
  assert.match(plan["README.md"]!, /上游快照（master HEAD）/);
  assert.doesNotMatch(plan["README.md"]!, /dsh-vnull/);
  assert.match(plan[engineAsset]!, />HEAD</);
  assert.deepEqual(previousStatus(plan["README.md"]!).dsh, state.dsh);
  await assert.rejects(collectStatus({ ...opts, dsh, api: path =>
    path === `repos/${repo}` ? { default_branch: "other" } : api(path) }), /default branch mismatch/);
  await assert.rejects(collectStatus({ ...opts, dsh, api: path =>
    path.endsWith(`/compare/${source}...${live}`) ? { status: "diverged" } : api(path) }), /ancestry mismatch/);
});

test("missing or duplicated markers, malformed state and unowned SVG fail closed", async (t) => {
  const { s } = await fixture(t);
  const p = enginePlan(legacy, null, null, s, true);
  const readme = p["README.md"]!,
    svg = p[engineAsset]!;
  for (const bad of [
    readme.replace(engineStart, ""),
    readme.replace(engineEnd, ""),
    readme + engineEnd,
    readme.replace(engineStart, engineEnd),
  ])
    assert.throws(() => enginePlan(bad, null, svg, s));
  assert.throws(() => enginePlan(readme, null, svg + "modified", s));
  assert.throws(() =>
    enginePlan(
      legacy.replace('width="480"', 'width="481"'),
      null,
      null,
      s,
      true,
    ),
  );
  assert.throws(() => enginePlan(readme + "\nOops", null, svg, s));
});
test("mirror mismatch and language failure do not return a state or overwrite last good content", async (t) => {
  const { s, opts } = await fixture(t);
  const p = enginePlan(legacy, null, null, s, true);
  await assert.rejects(
    collectStatus({
      ...opts,
      api: () => ({ sha: source, tree: { sha: "c".repeat(40) } }),
    }),
    /mismatch/,
  );
  await assert.rejects(
    collectStatus({
      ...opts,
      count: async () => {
        throw Error("scan failure");
      },
    }),
    /scan failure/,
  );
  assert.equal(previousStatus(p["README.md"]!).dsh.source, source);
  assert.equal(engineChart(s), p[engineAsset]);
});

test("published DAH release alone advances version, draft does not, mismatched commit fails", async (t) => {
  const { s, opts, calls } = await fixture(t);
  const tag = "delta-engine-dah-v0.1.0";
  const route = {
    repository: "fongap-labs/delta",
    branch: "engine/dah",
    releaseKey: "delta",
    defaultBranch: "main",
    lineId: "engine-dah",
    releaseId: "delta-engine-dah",
    channels: ["stable" as const],
    isDefault: false,
    rulesetName: "fixture",
    rulesetTemplate: "protected-branch",
    mergeQueue: false,
  };
  const candidate = {
    tag_name: tag,
    target_commitish: opts.dah,
    published_at: "2026-12-27T00:00:00Z",
    draft: false,
    prerelease: false,
    body: `Route: engine/dah\nSource: https://github.com/fongap-labs/delta/commit/${opts.dah}`,
  };
  const api = (p: string) =>
    p.endsWith("/git/ref/tags/" + tag)
      ? { object: { type: "commit", sha: opts.dah } }
      : opts.api(p);
  const checkTag = (
    _repo: string,
    _branch: string,
    _key: string,
    ver: string,
    pre: boolean,
    actual: string,
  ) => {
    assert.equal(ver, "0.1.0");
    assert.equal(pre, false);
    assert.equal(actual, tag);
  };
  assert.equal(
    discoverDahRelease([candidate], opts.dah, api, undefined, checkTag),
    null,
  );
  assert.equal(
    discoverDahRelease(
      [{ ...candidate, draft: true }],
      opts.dah,
      api,
      route,
      checkTag,
    ),
    null,
  );
  assert.equal(
    discoverDahRelease(
      [{ ...candidate, prerelease: true }],
      opts.dah,
      api,
      route,
      checkTag,
    ),
    null,
  );
  assert.throws(
    () =>
      discoverDahRelease(
        [{ ...candidate, target_commitish: "e".repeat(40) }],
        opts.dah,
        api,
        route,
        checkTag,
      ),
    /mismatch/,
  );
  const release = discoverDahRelease(
    [candidate],
    opts.dah,
    api,
    route,
    checkTag,
  )!;
  const updated = await collectStatus({ ...opts, previous: s, release });
  assert.equal(updated.dah.published, true);
  assert.equal(updated.dah.version, "0.1.0");
  assert.equal(updated.dah.baseline, opts.dah);
  assert.equal(updated.dah.date, release.date);
  assert.deepEqual(
    await collectStatus({ ...opts, previous: updated, release }),
    updated,
  );
  assert.deepEqual(
    await collectStatus({
      ...opts,
      previous: updated,
      release: null,
      dah: "f".repeat(40),
    }),
    updated,
  );
  assert.equal(calls(), 2);
});

test("simultaneous valid DSH and DAH update yields one deterministic main-only plan", async (t) => {
  const { s, opts } = await fixture(t);
  const nextVersion = "0.4.0-rc.1",
    nextSource = "c".repeat(40);
  writeFileSync(join(opts.dir, "a.ts"), "let a=2;");
  git(opts.dir, ["add", "."]);
  const nextTree = git(opts.dir, ["write-tree"]).trim();
  const nextDsh = git(opts.dir, [
    "commit-tree",
    nextTree,
    "-m",
    [
      "Delta DSH engine snapshot",
      "",
      "Snapshot-Format: delta-dsh-engine-v1",
      `Upstream-Repository: ${repo}`,
      `Upstream-Tag: dsh-v${nextVersion}`,
      `Upstream-Version: ${nextVersion}`,
      `Upstream-Commit: ${nextSource}`,
      `Upstream-Tree: ${nextTree}`,
    ].join("\n"),
  ]).trim();
  const api = (p: string) => {
    if (p.endsWith("/git/commits/" + nextSource))
      return { sha: nextSource, tree: { sha: nextTree } };
    if (p.endsWith("/git/ref/tags/dsh-v" + nextVersion))
      return { object: { type: "commit", sha: nextSource } };
    if (p.endsWith("/releases/tags/dsh-v" + nextVersion))
      return {
        tag_name: "dsh-v" + nextVersion,
        draft: false,
        published_at: "2026-12-27T00:00:00Z",
      };
    if (p.includes("/compare/")) return { status: "ahead", ahead_by: 2 };
    return opts.api(p);
  };
  const release = {
    sha: opts.dah,
    version: "0.1.0",
    tag: "delta-engine-dah-v0.1.0",
    date: "2026-12-27T00:00:00Z",
  };
  const first = enginePlan(legacy, null, null, s, true);
  const snapshot = await collectStatus({
    ...opts,
    previous: s,
    dsh: nextDsh,
    release,
    api,
  });
  assert.equal(snapshot.dsh.version, nextVersion);
  assert.equal(snapshot.dsh.previous, source);
  assert.equal(snapshot.dsh.commits, 2);
  assert.equal(snapshot.dah.version, "0.1.0");
  const plan = enginePlan(
    first["README.md"]!,
    null,
    first[engineAsset]!,
    snapshot,
  );
  assert.ok(plan["README.md"]);
  assert.deepEqual(Object.keys(plan).sort(), ["README.md", engineAsset].sort()); // version and date now share the visual card
  assert.match(plan[engineAsset]!, /0\.1\.0/);
  assert.match(plan[engineAsset]!, /发布日期/);
  assert.doesNotMatch(plan[engineAsset]!, /（UTC）/);
  const repeat = await collectStatus({
    ...opts,
    previous: snapshot,
    dsh: nextDsh,
    release,
    api,
  });
  assert.deepEqual(
    enginePlan(plan["README.md"]!, null, plan[engineAsset]!, repeat),
    {},
  );
});
