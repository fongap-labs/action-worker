import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string): string => readFileSync(path, "utf8");

test("engine distribution is fingerprint-addressed, never version- or latest-addressed", () => {
  const workflow = read(".github/workflows/engine-distribution.yml");
  assert.match(workflow, /tag="engine-\$FINGERPRINT"/);
  assert.doesNotMatch(workflow, /tag="engine-\$GITHUB_SHA"/);
  assert.doesNotMatch(workflow, /releases\/latest/);
  assert.doesNotMatch(workflow, /--clobber/);
  // Draft releases are not addressable by tag and the release list can lag
  // behind a fresh write, so assets are uploaded, verified and published by
  // the ID returned from the release creation response.
  assert.match(workflow, /gh_api_retry --method POST "repos\/\$REPOSITORY\/releases"/);
  assert.match(workflow, /-F draft=true/);
  assert.match(workflow, /-F prerelease=true/);
  assert.match(workflow, /release_id="\$\(jq -r '\.id' <<< "\$release"\)"/);
  assert.doesNotMatch(workflow, /gh release create/);
  assert.match(workflow, /uploads\.github\.com\/repos\/\$REPOSITORY\/releases\/\$release_id\/assets\?name=/);
  assert.match(workflow, /releases\/\$release_id/);
  assert.match(workflow, /releases\/assets\/\$asset_id/);
  assert.match(workflow, /sha256sum "\$RUNNER_TEMP\/engine-check-\$target"/);
  assert.doesNotMatch(workflow, /\.digest/);
  assert.match(workflow, /-F draft=false/);
  assert.doesNotMatch(workflow, /gh release (upload|edit) "\$tag"/);
  assert.doesNotMatch(workflow, /releases\/tags\/\$tag/);
  assert.match(workflow, /cargo build --locked --release/);
  assert.match(workflow, /node scripts\/engine-fingerprint\.ts/);
  assert.match(workflow, /node scripts\/write-engine-manifest\.ts/);
  assert.match(workflow, /sha256sum "\$manifest"/);
  assert.match(workflow, /engine-manifest-\$target\.json/);
  assert.match(
    workflow,
    /manifest_actual="\$\(sha256sum "\$RUNNER_TEMP\/engine-manifest-\$target\.json"/
  );
  assert.match(workflow, /for _ in \{1\.\.30\}; do/);
  assert.match(
    workflow,
    /tag_sha="\$\(gh api "repos\/\$REPOSITORY\/git\/ref\/tags\/\$tag" --jq '\.object\.sha' 2>\/dev\/null\)"/
  );
  assert.match(workflow, /Engine release tag was not found/);
  assert.match(workflow, /sleep 2/);
});

test("an already published engine fingerprint is still verified", () => {
  const workflow = read(".github/workflows/engine-distribution.yml");
  assert.match(workflow, /published: \$\{\{ steps\.existing\.outputs\.published \}\}/);
  assert.match(
    workflow,
    /if: \$\{\{ always\(\) && !cancelled\(\) && needs\.fingerprint\.result == 'success' && \(needs\.publish\.result == 'success' \|\| needs\.fingerprint\.outputs\.published == 'true'\) \}\}/
  );
  assert.doesNotMatch(
    workflow,
    /if: needs\.publish\.result == 'success' \|\| needs\.fingerprint\.outputs\.published == 'true'/
  );
});

test("engine fetch verifies before use and never falls back to an older engine", () => {
  const action = read(".github/actions/fetch-engine/action.yml");
  assert.match(action, /scripts\/engine-fingerprint\.ts/);
  assert.match(action, /aw-engine-v1-\$\{\{ steps\.inputs\.outputs\.fingerprint \}\}/);
  assert.match(action, /--cached-dir/);
  assert.match(action, /source_repository/);
  assert.match(action, /source_sha/);
  assert.match(action, /Unsupported runner platform for the trusted engine: \$\{platform\}/);
  assert.match(action, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.doesNotMatch(action, /latest/);
});

test("central code identity never comes from caller inputs", () => {
  for (const name of [
    "private-source-ci.yml",
    "private-ref-ci.yml",
    "private-release-preflight.yml",
  ]) {
    const source = read(`.github/workflows/${name}`);
    assert.match(source, /WORKFLOW_SHA: \$\{\{ job\.workflow_sha \}\}/, name);
    assert.match(source, /WORKFLOW_REPOSITORY: \$\{\{ job\.workflow_repository \}\}/, name);
    assert.match(source, /Resolve central workflow identity/, name);
    assert.doesNotMatch(source, /ref: \$\{\{ inputs\.action_worker_sha \}\}/, name);
  }
});

test("downstream caller templates carry no central version", () => {
  for (const name of [
    "private-source-ci.yml",
    "private-ref-ci.yml",
    "private-release-preflight.yml",
  ]) {
    const source = read(`templates/bridge/${name}`);
    assert.match(
      source,
      /fongap-labs\/action-worker\/\.github\/workflows\/[a-z-]+\.yml@main/,
      name
    );
    assert.doesNotMatch(source, /@[0-9a-f]{40}|action_worker_sha/, name);
  }
});

test("private release preflight exposes the resolved central commit to its caller run", () => {
  const source = read(".github/workflows/private-release-preflight.yml");
  assert.match(source, /central_sha: \$\{\{ steps\.central\.outputs\.sha \}\}/);
  assert.match(source, /value: \$\{\{ jobs\.preflight\.outputs\.central_sha \}\}/);
});
