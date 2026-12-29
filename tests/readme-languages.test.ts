import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { classify, preliminary } from "../governance/readme-badges/branches.ts";
import {
  asset,
  chart,
  owned,
  rewrite,
} from "../governance/readme-badges/composition.ts";
import { countLanguages, git } from "../governance/readme-badges/languages.ts";
import { changes, isDeferredReview } from "../governance/readme-badges/reconcile.ts";
import { repositoryBranches } from "../scripts/branch-publication-policy.ts";

function fixture(t: import("node:test").TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "languages-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "core.autocrlf", "false"]);
  const write = (name: string, text: string) => {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  };
  const commit = (parent?: string) => {
    git(dir, ["add", "."]);
    const tree = git(dir, ["write-tree"]).trim();
    return git(dir, [
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture",
      "commit-tree",
      tree,
      ...(parent ? ["-p", parent] : []),
      "-m",
      "test",
    ]).trim();
  };
  return { dir, write, commit };
}
test("default overrides patterns and a neutral name alone proves nothing", () => {
  assert.equal(preliminary("gh-pages", "gh-pages")?.[0], "DEFAULT");
  for (const [name, type] of [
    ["archive/v2", "ARCHIVED"],
    ["legacy/v3", "ARCHIVED"],
    ["engine/dsh", "MIRROR"],
    ["aw-state", "STATE"],
    ["gh-pages", "STATE"],
    ["feat/new", "TASK"],
    ["refactor/x", "TASK"],
    ["fix/y", "TASK"],
    ["renovate/js", "TASK"],
  ] as const)
    assert.equal(preliminary(name, "trunk")?.[0], type);
  assert.equal(preliminary("other", "trunk"), null);
});
test("CI-only classification uses the governed branch policy rather than engine naming", () => {
  const ciOnly = new Set(
    repositoryBranches("fongap-labs/delta").filter(branch => branch.ciOnly).map(branch => branch.branch),
  );
  assert.deepEqual(preliminary("engine/dah", "main", ciOnly), ["CI_ONLY", "central governed branch policy: ci_only"]);
  assert.equal(preliminary("engine/dsh", "main", ciOnly)?.[0], "MIRROR");
  assert.equal(preliminary("engine/dah", "main", new Set())?.[0], "MIRROR");
  assert.equal(preliminary("research", "trunk", new Set(["research"]))?.[0], "CI_ONLY");
});
test("real Git history distinguishes orphan projects, related projects, missing objects and cross-line PRs", (t) => {
  const { dir, write, commit } = fixture(t);
  write("README.md", "hello");
  const base = { name: "trunk", sha: commit() };
  write("package.json", "{}");
  const branch = { name: "desktop", sha: commit() };
  assert.equal(classify(dir, base, branch, [])[0], "UNKNOWN");
  write("src/app.ts", "export const v=1");
  branch.sha = commit();
  const pr = {
    head: { ref: branch.name, sha: branch.sha },
    base: { ref: base.name },
    state: "open",
    title: "fix: sync",
  };
  assert.equal(classify(dir, base, branch, [pr])[0], "PRODUCT");
  branch.sha = commit(base.sha);
  assert.equal(classify(dir, base, branch, [])[0], "UNKNOWN");
  write(".github/workflows/release.yml", "name: publish");
  branch.sha = commit(branch.sha);
  const merge = {
    base: { ref: branch.name },
    head: { ref: "feature/x" },
    merged_at: "2026-01-01",
  };
  assert.equal(
    classify(dir, base, branch, [
      { ...merge, number: 1 },
      { ...merge, number: 2 },
    ])[0],
    "PRODUCT",
  );
  assert.throws(() =>
    classify(dir, { ...base, sha: "0".repeat(40) }, branch, []),
  );
});
test("blob bytes, per-ref nested attributes, vendor exceptions, binaries and generated files", async (t) => {
  const { dir, write, commit } = fixture(t);
  write("src/a.ts", "中文");
  write("src/b.ts", "// @generated\nconst x=1");
  write("src/c.ts", "skip");
  write("src/d.ts", "\0skip");
  write("src/.gitattributes", "c.ts linguist-detectable=false\n");
  write("vendor/a.py", "print(1)");
  write("docs/a.js", "skip");
  const one = commit();
  write(
    "src/.gitattributes",
    "a.ts linguist-language=Python\nc.ts linguist-generated=true\n",
  );
  write("vendor/.gitattributes", "*.py -linguist-vendored\n");
  const two = commit(one);
  const counts = async (sha: string) =>
    (await countLanguages(dir, sha)).map((d) => [d.name, d.bytes]);
  assert.deepEqual(await counts(one), [["TypeScript", 6]]);
  assert.deepEqual(await counts(two), [["Python", 14]]);
});
const sample = [
  { name: "A&B", bytes: 9500, color: "#000000" },
  { name: "B", bytes: 500, color: "#ffffff" },
] satisfies import("../governance/readme-badges/languages.ts").Language[];
test("donut geometry, colors, escaping, adaptive height and tiny shares", () => {
  const svg = chart(sample);
  assert.ok(svg);
  assert.equal(chart([]), null);
  assert.equal(svg, chart(sample));
  assert.ok(svg);
  assert.ok(owned(svg));
  assert.match(svg, /480 240/);
  assert.match(svg, /r="90".*stroke-width="30".*0.95 1/);
  assert.match(svg, /A&amp;B/);
  assert.match(svg, /prefers-color-scheme:dark/);
  assert.doesNotMatch(svg, /Languages|<script|<animate/);
  assert.equal(svg.match(/<text[^>]*>[^<]*%<\/text>/g)?.length, 3);
  assert.equal(svg.match(/>5\.0%<\/text>/g)?.length, 1);
  assert.doesNotMatch(svg, /transform="translate\(123/);
  assert.match(
    svg,
    /<g text-anchor="middle">\n<text x="123" y="107" font-size="16">A&amp;B<\/text>\n<text x="123" y="147" font-size="36" font-weight="600"[^>]*>95\.0%<\/text>\n<\/g>/,
  );
  const withTiny = chart([...sample, { name: "tiny", bytes: 1, color: "#cccccc" }]) ?? "";
  assert.match(withTiny, /Other/);
  assert.match(withTiny, /<text[^>]*>[^<]*%<\/text>/);
  assert.doesNotMatch(withTiny, /transform="translate\(123/);
  assert.match(
    chart(
      Array.from({ length: 15 }, (_, i) => ({
        ...sample[0]!,
        name: `${i} very long language name`,
      })),
    ) ?? "",
    /height="384"/,
  );
});
test("migrates only the known top region, preserves manual content and is idempotent", () => {
  const old = `<!-- BEGIN GENERATED readme-language-stats -->\n<img src="${asset}" width="80%" alt="语言构成：abc">\n<!-- END GENERATED readme-language-stats -->`;
  const text = rewrite(`logo\n\n${old}\n\nnav\n`, true);
  assert.ok(text.startsWith("logo\n\nnav\n\n<!-- BEGIN GENERATED readme-language-stats -->"));
  assert.ok(!text.includes("## 仓库语言构成"));
  const legacy = text.replace("<!-- BEGIN GENERATED readme-language-stats -->", "## 仓库语言构成\n\n<!-- BEGIN GENERATED readme-language-stats -->");
  assert.equal(rewrite(legacy, true), text);
  assert.equal(rewrite(legacy, false), "logo\n\nnav\n");
  assert.equal(rewrite(text, true), text);
  assert.equal(rewrite(text, false), "logo\n\nnav\n");
  assert.throws(() => rewrite(old + old, true));
  assert.throws(() =>
    rewrite("<!-- BEGIN GENERATED readme-language-stats -->", true),
  );
  assert.throws(() => rewrite("## 仓库语言构成\nmanual", true));
});
test("single-line cleanup requires intact provenance and never removes referenced or modified assets", (t) => {
  const { dir, write, commit } = fixture(t);
  const svg = chart(sample);
  assert.ok(svg);
  write("README.md", rewrite("body\n", true));
  write(asset, svg);
  const sha = commit();
  assert.deepEqual(changes(dir, sha, svg), {});
  assert.deepEqual(changes(dir, sha, null), {
    "README.md": "body\n",
    [asset]: null,
  });
  write("docs/guide.md", "![chart](assets/language-composition.svg)");
  assert.deepEqual(changes(dir, commit(), null), { "README.md": "body\n" });
  write(asset, svg + "manual");
  assert.deepEqual(changes(dir, commit(), null), {});
});

test("deferred reconciliations retry on a later intake instead of failing the run", () => {
  assert.equal(isDeferredReview("Inventory changed; defer"), true);
  assert.equal(isDeferredReview("Rate limited; defer to next intake"), true);
  assert.equal(isDeferredReview("API unavailable"), false);
});

