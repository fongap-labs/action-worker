import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { newUnreleasedLines } from "../scripts/changelog-release-notes.ts";
import {
  assertReleaseVersionOrder,
  assertVerifiedAdfilterTag,
  adfilterSourceIsCurrent,
  buildReleaseTitle,
  mirrorSourceIsCurrent,
  sha256File,
  shouldRollbackDraftRelease,
  validateArchive,
} from "../scripts/publish-release.ts";

test("a mirror source may lag the default branch only while its own pins are unchanged", () => {
  const compare = (status: string, filenames: string[]) => ({
    status,
    files: filenames.map((filename) => ({ filename })),
  });
  // Changelog commits of other releases, and other tools, do not invalidate a mirror.
  assert.equal(
    mirrorSourceIsCurrent(compare("ahead", ["CHANGELOG.md", "tools/rsm/tool.json"]), "doe-base"),
    true
  );
  assert.equal(mirrorSourceIsCurrent(compare("identical", []), "doe-base"), true);
  // Its own directory changed, or the source is not an ancestor, or the file list is unreadable.
  assert.equal(
    mirrorSourceIsCurrent(compare("ahead", ["tools/doe-base/tool.json"]), "doe-base"),
    false
  );
  assert.equal(mirrorSourceIsCurrent(compare("diverged", []), "doe-base"), false);
  assert.equal(mirrorSourceIsCurrent(compare("behind", []), "doe-base"), false);
  assert.equal(mirrorSourceIsCurrent({ status: "ahead" }, "doe-base"), false);
  const truncated = Array.from({ length: 300 }, (_, index) => `docs/${index}.md`);
  assert.equal(mirrorSourceIsCurrent(compare("ahead", truncated), "doe-base"), false);
});

test("published versions are ordered numerically within each source route", () => {
  const releases = [
    { draft: false, tag_name: "v1.9.99", body: "Route: main" },
    { draft: false, tag_name: "v2.0.0", body: "Route: next" },
    { draft: true, tag_name: "v9.0.0", body: "Route: main" },
  ];
  assert.doesNotThrow(() => assertReleaseVersionOrder(releases, "main", "1.10.0-beta.100"));
  assert.throws(() => assertReleaseVersionOrder(releases, "main", "1.9.99-beta.1"));
  assert.throws(() => assertReleaseVersionOrder(releases, "next", "2.0.0"));
  assert.doesNotThrow(() => assertReleaseVersionOrder(releases, "next", "2.0.1"));
  assert.doesNotThrow(() => assertReleaseVersionOrder(releases, "other", "0.1.0"));
  // Historical releases without a route line count against every route.
  assert.throws(() =>
    assertReleaseVersionOrder([{ draft: false, tag_name: "v3.0.0", body: "" }], "main", "2.9.9")
  );
});

test("named release namespaces do not compare versions with unrelated products", () => {
  const releases = [
    { draft: false, tag_name: "algdesign-v1.2.1.2", body: "" },
    { draft: false, tag_name: "other-v3000.1.1", body: "Route: main" },
    { draft: false, tag_name: "adfilter-v2027.1.1", body: "Route: main" },
  ];
  assert.doesNotThrow(() =>
    assertReleaseVersionOrder(releases, "main", "2027.1.2", "adfilter-v2027.1.2")
  );
  assert.throws(() =>
    assertReleaseVersionOrder(releases, "main", "2027.1.1", "adfilter-v2027.1.1")
  );
  assert.throws(() =>
    assertReleaseVersionOrder(
      [...releases, { draft: false, tag_name: "v2027.1.2", body: "" }],
      "main", "2027.1.2", "adfilter-v2027.1.2"
    )
  );
  assert.throws(() =>
    assertReleaseVersionOrder(releases, "main", "2027.1.2", "v2027.1.2")
  );
});

test("AdFilter only accepts the verified product tag and exact public distribution route", () => {
  const repository = "fongap-labs/external-vault";
  assert.doesNotThrow(() => assertVerifiedAdfilterTag(
    repository, "main", repository, "adfilter", "2027.1.2", false, "adfilter-v2027.1.2"
  ));
  for (const [source, branch, target, key, pre, tag] of [
    ["fongap-labs/internal-vault", "main", repository, "adfilter", false, "adfilter-v2027.1.2"],
    [repository, "next", repository, "adfilter", false, "adfilter-v2027.1.2"],
    [repository, "main", "fongap-labs/delta", "adfilter", false, "adfilter-v2027.1.2"],
    [repository, "main", repository, "other", false, "adfilter-v2027.1.2"],
    [repository, "main", repository, "adfilter", true, "adfilter-v2027.1.2"],
    [repository, "main", repository, "adfilter", false, "v2027.1.2"],
  ] as const) {
    assert.throws(() => assertVerifiedAdfilterTag(source, branch, target, key, "2027.1.2", pre, tag));
  }
});

test("AdFilter source remains eligible only while its public data and attribution are unchanged", () => {
  assert.equal(adfilterSourceIsCurrent({status:"identical"}), true);
  assert.equal(adfilterSourceIsCurrent({status:"ahead",files:[{filename:"output/market/manifest.json"}]}), true);
  for (const filename of ["output/adfilter/release.json", "output/adfilter/LICENSE",
    "tools/adfilter/tool.json", "tools/catalog.json", "THIRD_PARTY_NOTICES.md"]) {
    assert.equal(adfilterSourceIsCurrent({status:"ahead",files:[{filename}]}), false);
  }
  assert.equal(adfilterSourceIsCurrent({status:"ahead",files:[{filename:"elsewhere.txt",previous_filename:"output/adfilter/adfilter.txt"}]}), false);
  assert.equal(adfilterSourceIsCurrent({status:"diverged",files:[]}), false);
  assert.equal(adfilterSourceIsCurrent({status:"ahead"}), false);
});

test("release titles are the product name followed by the version", () => {
  assert.equal(buildReleaseTitle("Delta", "0.1.0"), "Delta v0.1.0");
  assert.equal(buildReleaseTitle(undefined, "0.1.0"), "v0.1.0");
  assert.equal(buildReleaseTitle("", "0.1.0"), "v0.1.0");
});

test("an ambiguous final publish never auto-deletes a possibly published Release", () => {
  assert.equal(shouldRollbackDraftRelease(true, "123", false), true);
  assert.equal(shouldRollbackDraftRelease(false, "123", false), false);
  assert.equal(shouldRollbackDraftRelease(true, "", false), false);
  // A final publish request may have succeeded while its response was lost.
  assert.equal(shouldRollbackDraftRelease(true, "123", true), false);
  assert.equal(shouldRollbackDraftRelease(false, "123", true), false);
});

test("release assets use SHA256 digests", async () => {
  const directory = await mkdtemp(join(tmpdir(), "action-worker-test-"));
  try {
    const path = join(directory, "asset.txt");
    await writeFile(path, "action-worker\n", "utf8");
    assert.equal(
      await sha256File(path),
      "85cac77fc7fc9304c5de9f4e80b1c0f69f590e4f7f66f376ec8435b01d9fa6d2"
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("release archives allow only unique root-level files", () => {
  assert.deepEqual(validateArchive("release-manifest.json\nasset.tar.gz\n"), [
    "release-manifest.json",
    "asset.tar.gz",
  ]);
  assert.throws(() => validateArchive("release-manifest.json\nnested/asset.tar.gz\n"));
  assert.throws(() => validateArchive("release-manifest.json\nrelease-manifest.json\n"));
  assert.throws(() => validateArchive(""));
});

test("release notes include only entries added after the last published tag", () => {
  const older =
    "# Changelog\n\n## [Unreleased]\n\n- 修复: 已发布。\n\n## [0.1.0](https://example.org) - 2026-10-01\n";
  const current =
    "# Changelog\n\n## [Unreleased]\n\n- 修复: 已发布。\n- 新增: 本次发布。\n\n## [0.1.0](https://example.org) - 2026-10-01\n";
  assert.deepEqual(newUnreleasedLines(current, older), ["- 新增: 本次发布。"]);
  assert.deepEqual(newUnreleasedLines(current, null), ["- 修复: 已发布。", "- 新增: 本次发布。"]);
});
