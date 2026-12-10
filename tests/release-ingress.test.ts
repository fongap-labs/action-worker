import assert from "node:assert/strict";
import { test } from "node:test";
import { GithubHttpError } from "../scripts/github-api.ts";
import {
  enforcePluginsManualVersion,
  resolveManualReleaseBuild,
  sourceRepositoryVisibility,
} from "../scripts/resolve-release-build-ingress.ts";
import { normalizeReleaseVersion } from "../scripts/validate-release-build-request.ts";

const sha = "a".repeat(40);
const head = "b".repeat(40);

function manifestJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema_version: 1,
    artifact_name: "example-release",
    target_repository: "fongap-labs/example",
    release_key: "example",
    release_name: "Example",
    release_notes: "Example release.",
    license_expression: "Apache-2.0",
    node_version_file: "",
    python_version_file: "",
    sbom_asset: "",
    builds: [
      {
        id: "linux",
        runner_profile: "linux-standard",
        target: "x86_64-linux-gnu",
        script: ".github/scripts/build.ps1",
        assets: ["example.zip"],
        attest_asset: "example.zip",
      },
    ],
    ...overrides,
  });
}

function base64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

// A reader that answers the paths a root-layout release needs and fails on anything else.
function rootLayoutReader(manifest: string, responses: Record<string, unknown> = {}, ref = head) {
  const calls: string[] = [];
  return {
    calls,
    async get(path: string): Promise<unknown> {
      calls.push(path);
      if (path in responses) {
        return responses[path];
      }
      if (path === `repos/fongap-labs/example/contents/projects?ref=${ref}`) {
        throw new GithubHttpError(404);
      }
      if (path === `repos/fongap-labs/example/contents/.github?ref=${ref}`) {
        return [{ name: "release.manifest.json", type: "file", size: manifest.length }];
      }
      if (path === `repos/fongap-labs/example/contents/.github/release.manifest.json?ref=${ref}`) {
        return { encoding: "base64", content: base64(manifest) };
      }
      throw new Error(`unexpected path: ${path}`);
    },
  };
}

function policy(): unknown {
  return { "fongap-labs/example": ["release-source", "release-target"] };
}

test("manual release ingress resolves the current default-branch head", async () => {
  const reader = rootLayoutReader(
    manifestJson(),
    {
      "repos/fongap-labs/example": { default_branch: "main" },
      "repos/fongap-labs/example/commits/main": { sha },
      "repos/fongap-labs/example/tags?per_page=100&page=1": [],
      "repos/fongap-labs/example/commits?sha=main&per_page=100&page=1": [
        { sha: head, commit: { message: "fix: a change" } },
      ],
    },
    sha
  );
  const request = await resolveManualReleaseBuild(
    "fongap-labs/example",
    "v1.2.3",
    policy(),
    reader,
    "123",
    "1"
  );

  assert.deepEqual(request, {
    schema_version: "1",
    request_id: "manual:fongap-labs-example:123:1",
    source_repository: "fongap-labs/example",
    source_sha: sha,
    requested_version: "1.2.3",
  });
});

test("release visibility is strictly validated, not inferred from repository names", () => {
  assert.equal(sourceRepositoryVisibility({ private: true }), true);
  assert.equal(sourceRepositoryVisibility({ private: false }), false);
  for (const response of [null, {}, { private: "false" }, { private: 0 }]) {
    assert.throws(() => sourceRepositoryVisibility(response), /visibility is unavailable/);
  }
});

test("manual release ingress emits visibility from its existing repository metadata read", async () => {
  for (const isPrivate of [true, false]) {
    const reader = rootLayoutReader(
      manifestJson(),
      {
        "repos/fongap-labs/example": { default_branch: "main", private: isPrivate },
        "repos/fongap-labs/example/commits/main": { sha },
      },
      sha
    );
    let visibility: boolean | undefined;
    await resolveManualReleaseBuild(
      "fongap-labs/example",
      "1.2.3",
      policy(),
      reader,
      "123",
      "1",
      "",
      (value) => {
        visibility = value;
      }
    );
    assert.equal(visibility, isPrivate);
    assert.equal(
      reader.calls.filter((path) => path === "repos/fongap-labs/example").length,
      1,
      "release source visibility must not cause another repository API request"
    );
  }
});

test("manual release ingress rejects unmanaged repositories and unstable versions", async () => {
  const reader = rootLayoutReader(manifestJson());
  await assert.rejects(
    resolveManualReleaseBuild(
      "fongap-labs/unmanaged",
      "1.2.3",
      { "fongap-labs/example": ["release-source"] },
      reader,
      "123",
      "1"
    ),
    /not allowed for release-source/
  );

  assert.throws(() => normalizeReleaseVersion("v1.2.3-rc.1"), /X\.Y\.Z/);
});

test("manual release ingress rejects unstable versions before touching the manifest", async () => {
  const reader = rootLayoutReader(manifestJson(), {
    "repos/fongap-labs/example": { default_branch: "main" },
    "repos/fongap-labs/example/commits/main": { sha },
  });
  await assert.rejects(
    resolveManualReleaseBuild("fongap-labs/example", "1.2.3-rc.1", policy(), reader, "123", "1"),
    /X\.Y\.Z/
  );
});

test("an empty requested version proposes the next version from the commit span", async () => {
  const reader = rootLayoutReader(manifestJson(), {
    "repos/fongap-labs/example": { default_branch: "main" },
    "repos/fongap-labs/example/commits/main": { sha: head },
    "repos/fongap-labs/example/tags?per_page=100&page=1": [
      { name: "example-v1.2.3", commit: { sha } },
    ],
    [`repos/fongap-labs/example/commits/${encodeURIComponent("example-v1.2.3")}`]: { sha },
    [`repos/fongap-labs/example/compare/${sha}...${head}`]: {
      total_commits: 2,
      commits: [
        { sha: head, commit: { message: "feat: the wide lane" } },
        { sha: "c".repeat(40), commit: { message: "fix: the narrow lane" } },
      ],
    },
  });
  const request = await resolveManualReleaseBuild(
    "fongap-labs/example",
    "",
    policy(),
    reader,
    "123",
    "1"
  );
  assert.equal(request.requested_version, "1.3.0");
  // The curated manifest notes stay the authority, so the request carries no notes.
  assert.equal(request.release_notes, undefined);
});

test("an empty requested version refuses a span without release-worthy changes", async () => {
  const reader = rootLayoutReader(manifestJson(), {
    "repos/fongap-labs/example": { default_branch: "main" },
    "repos/fongap-labs/example/commits/main": { sha: head },
    "repos/fongap-labs/example/tags?per_page=100&page=1": [],
    "repos/fongap-labs/example/commits?sha=main&per_page=100&page=1": [
      { sha: head, commit: { message: "chore: update the readme" } },
    ],
  });
  await assert.rejects(
    resolveManualReleaseBuild("fongap-labs/example", "", policy(), reader, "123", "1"),
    /No release-worthy Conventional Commits/
  );
});

test("an entered version never reads the commit span", async () => {
  // Only the repository, its head and the manifest are served: any read of the tags, the compare or
  // the commit list would fail the reader, as a span of more than 50 commits fails the real one.
  for (const entered of ["1.2.3", "v0.1.1"]) {
    const reader = rootLayoutReader(
      manifestJson(),
      {
        "repos/fongap-labs/example": { default_branch: "main" },
        "repos/fongap-labs/example/commits/main": { sha },
      },
      sha
    );
    const request = await resolveManualReleaseBuild(
      "fongap-labs/example",
      entered,
      policy(),
      reader,
      "123",
      "1"
    );
    assert.equal(request.requested_version, normalizeReleaseVersion(entered));
    assert.equal(
      reader.calls.some((path) => /\/tags|\/compare\/|commits\?sha=/.test(path)),
      false,
      `${entered} read the commit span`
    );
  }
});

test("an empty manifest release_notes stays empty; publication fills it from the changelog", async () => {
  const reader = rootLayoutReader(manifestJson({ release_notes: "" }), {
    "repos/fongap-labs/example": { default_branch: "main" },
    "repos/fongap-labs/example/commits/main": { sha: head },
    "repos/fongap-labs/example/tags?per_page=100&page=1": [],
    "repos/fongap-labs/example/commits?sha=main&per_page=100&page=1": [
      { sha: head, commit: { message: "feat: the wide lane" } },
      { sha: "c".repeat(40), commit: { message: "chore: update the readme" } },
    ],
  });
  const request = await resolveManualReleaseBuild(
    "fongap-labs/example",
    "1.2.3",
    policy(),
    reader,
    "123",
    "1"
  );
  assert.equal(request.release_notes ?? "", "");
});

test("manual release ingress passes the product only when one is entered", async () => {
  const webManifest = manifestJson({
    release_key: "web",
    artifact_name: "web-release",
    target_repository: "fongap-labs/example",
    root: "projects/web",
  });
  const apiManifest = manifestJson({
    release_key: "api",
    artifact_name: "api-release",
    root: "projects/api",
  });
  const calls: string[] = [];
  const reader = {
    calls,
    async get(path: string): Promise<unknown> {
      calls.push(path);
      if (path === `repos/fongap-labs/example/contents/projects?ref=${head}`) {
        return [
          { name: "web", type: "dir", size: 0 },
          { name: "api", type: "dir", size: 0 },
        ];
      }
      if (path === `repos/fongap-labs/example/contents/.github?ref=${head}`) {
        return [];
      }
      for (const [product, text] of [
        ["web", webManifest],
        ["api", apiManifest],
      ] as const) {
        if (path === `repos/fongap-labs/example/contents/projects/${product}?ref=${head}`) {
          return [{ name: "release.manifest.json", type: "file", size: text.length }];
        }
        if (
          path ===
          `repos/fongap-labs/example/contents/projects/${product}/release.manifest.json?ref=${head}`
        ) {
          return { encoding: "base64", content: base64(text) };
        }
      }
      if (path === "repos/fongap-labs/example") {
        return { default_branch: "main" };
      }
      if (path === "repos/fongap-labs/example/commits/main") {
        return { sha: head };
      }
      if (path.startsWith("repos/fongap-labs/example/commits/")) {
        return { files: [{ filename: "projects/web/form.ts" }] };
      }
      if (path === "repos/fongap-labs/example/tags?per_page=100&page=1") {
        return [];
      }
      if (path.startsWith("repos/fongap-labs/example/commits?sha=main")) {
        return [{ sha: head, commit: { message: "fix: a change" } }];
      }
      throw new Error(`unexpected path: ${path}`);
    },
  };
  const policyValue = { "fongap-labs/example": ["release-source", "release-target"] };

  const request = await resolveManualReleaseBuild(
    "fongap-labs/example",
    "1.2.3",
    policyValue,
    reader,
    "123",
    "1",
    "web"
  );
  assert.equal(request.product, "web");

  await assert.rejects(
    resolveManualReleaseBuild(
      "fongap-labs/example",
      "1.2.3",
      policyValue,
      reader,
      "123",
      "1",
      "../web"
    ),
    /Product name is invalid/
  );
});

test("explicit next Beta ingress selects next for public sources", async () => {
  const reader = rootLayoutReader(
    manifestJson(),
    {
      "repos/fongap-labs/example": { default_branch: "main", private: false },
      "repos/fongap-labs/example/commits/next": { sha },
    },
    sha
  );
  const request = await resolveManualReleaseBuild(
    "fongap-labs/example",
    "1.2.3-beta.1",
    policy(),
    reader,
    "123",
    "1",
    "",
    undefined,
    "next"
  );
  assert.equal(request.source_branch, "next");
  assert.equal(request.source_sha, sha);
  assert.ok(!reader.calls.includes("repos/fongap-labs/example/commits/main"));
});

test("plugins repository refuses automatic release versions and non-manual dispatches", async () => {
  const repo = "fongap-labs/plugins";
  const calls: string[] = [];
  const reader = {
    async get(path: string): Promise<unknown> {
      calls.push(path);
      throw new Error("must reject before GitHub reads");
    },
  };
  const allowed = { [repo]: ["release-source", "release-target"] };
  await assert.rejects(
    resolveManualReleaseBuild(repo, "", allowed, reader, "123", "1", "dsh-theme-delta"),
    /requested_version is required/
  );
  assert.deepEqual(calls, [], "no source or release tag should be read for an absent version");
  assert.throws(
    () => enforcePluginsManualVersion(repo, "1.2.3", "repository_dispatch"),
    /require manual workflow_dispatch/
  );
  assert.doesNotThrow(() => enforcePluginsManualVersion(repo, "1.2.3-beta.2", "workflow_dispatch"));
  assert.doesNotThrow(() =>
    enforcePluginsManualVersion("fongap-labs/example", "", "repository_dispatch")
  );
});

test("main release ingress rejects Beta and a changed default branch before reading source", async () => {
  for (const [branch, version, expected] of [
    ["main", "1.2.3-beta.1", /Release channel mismatch/],
    ["dev", "1.2.3", /requires the managed main branch/],
  ] as const) {
    const reader = rootLayoutReader(manifestJson(), {
      "repos/fongap-labs/example": { default_branch: branch },
    });
    await assert.rejects(
      resolveManualReleaseBuild("fongap-labs/example", version, policy(), reader, "123", "1"),
      expected
    );
    assert.deepEqual(reader.calls, ["repos/fongap-labs/example"]);
  }
});

test("explicit dev Beta ingress selects only dev for public and private sources", async () => {
  const reader = rootLayoutReader(
    manifestJson(),
    {
      "repos/fongap-labs/example": { default_branch: "main", private: false },
      "repos/fongap-labs/example/commits/dev": { sha },
    },
    sha
  );
  const request = await resolveManualReleaseBuild(
    "fongap-labs/example",
    "1.2.3-beta.1",
    policy(),
    reader,
    "123",
    "1",
    "",
    undefined,
    "dev"
  );
  assert.equal(request.source_branch, "dev");
  assert.equal(request.source_sha, sha);
  assert.ok(!reader.calls.includes("repos/fongap-labs/example/commits/main"));
  const privateReader = rootLayoutReader(
    manifestJson(),
    {
      "repos/fongap-labs/example": { default_branch: "main", private: true },
      "repos/fongap-labs/example/commits/dev": { sha },
    },
    sha
  );
  const privateRequest = await resolveManualReleaseBuild(
    "fongap-labs/example",
    "1.2.3-beta.1",
    policy(),
    privateReader,
    "123",
    "1",
    "",
    undefined,
    "dev"
  );
  assert.equal(privateRequest.source_sha, sha);
  assert.equal(privateRequest.source_branch, "dev");
  for (const [isPrivate, version] of [
    [undefined, "1.2.3-beta.1"],
    [true, ""],
    [false, ""],
    [false, "1.2.3"],
  ] as const) {
    const denied = rootLayoutReader(manifestJson(), {
      "repos/fongap-labs/example": { default_branch: "main", private: isPrivate },
    });
    await assert.rejects(
      resolveManualReleaseBuild(
        "fongap-labs/example",
        version,
        policy(),
        denied,
        "123",
        "1",
        "",
        undefined,
        "dev"
      )
    );
    assert.deepEqual(denied.calls, ["repos/fongap-labs/example"]);
  }
});
