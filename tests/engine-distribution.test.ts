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
  // The draft is created through the API so its ID comes from the response;
  // a second lookup is unnecessary and can miss a just-created release.
  assert.match(workflow, /--method POST "repos\/\$REPOSITORY\/releases"/);
  assert.match(workflow, /release_id="\$\(jq -r '\.id' <<< "\$created"\)"/);
  assert.doesNotMatch(workflow, /gh release create/);
  // Draft releases are not addressable by tag, so assets are uploaded,
  // verified and published by release ID instead.
  assert.match(workflow, /releases\/\$release_id\/assets\?name=/);
  assert.match(workflow, /releases\/\$release_id/);
  assert.match(workflow, /-F draft=false/);
  assert.doesNotMatch(workflow, /gh release (upload|edit) "\$tag"/);
  assert.doesNotMatch(workflow, /releases\/tags\/\$tag/);
  assert.match(workflow, /cargo build --locked --release/);
  assert.match(workflow, /node scripts\/engine-fingerprint\.ts/);
  assert.match(workflow, /node scripts\/write-engine-manifest\.ts/);
});

test("engine fetch verifies before use and never falls back to an older engine", () => {
  const action = read(".github/actions/fetch-engine/action.yml");
  assert.match(action, /scripts\/engine-fingerprint\.ts/);
  assert.match(action, /aw-engine-v1-\$\{\{ steps\.inputs\.outputs\.fingerprint \}\}/);
  assert.match(action, /--cached-dir/);
  assert.match(action, /source_repository/);
  assert.match(action, /source_sha/);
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
