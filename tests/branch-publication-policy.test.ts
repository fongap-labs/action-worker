import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import {
  assertDeployEnvironment,
  assertDefaultPublicationBranch,
  isSafeBranchName,
  supportsNonDefaultPrCi,
  isQueueBranch,
  assertOrdinaryTarget,
  assertReleaseTag,
  assertReleaseVersion,
  defaultBranch,
  governedBranch,
  governedBranchNames,
  isDefaultBranch,
  mergeQueueRule,
  releaseArtifactName,
  repositoryBranches,
  resolveOrdinaryTargetBranch,
} from "../scripts/branch-publication-policy.ts";

const repository = "fongap-labs/example";
const policy = {
  schema_version: 2,
  repositories: {
    [repository]: {
      release_key: "example",
      default_branch: "trunk",
      governed_branches: {
        trunk: {
          line_id: "trunk",
          release_id: "example",
          channels: ["stable", "beta"],
          ruleset: { name: "Protect trunk", template: "protected" },
        },
        preview: {
          line_id: "preview",
          release_id: "example-preview",
          channels: ["beta"],
          ruleset: { name: "Protect preview", template: "protected" },
        },
      },
    },
    "fongap-labs/other": {
      release_key: "other",
      default_branch: "main",
      governed_branches: {
        main: {
          line_id: "main",
          release_id: "",
          channels: ["stable"],
          ruleset: { name: "Protect Stable Branch", template: "protected" },
        },
        next: {
          line_id: "next",
          release_id: "",
          channels: ["beta"],
          ruleset: { name: "Protect Beta Branch", template: "protected" },
        },
      },
    },
  },
  branch_ruleset_templates: {
    protected: {
      target: "branch",
      enforcement: "active",
      bypass_actors: [],
      conditions: {},
      rules: [],
    },
  },
  rulesets: [],
  merge_queue: {
    public_parameters: { max_entries_to_build: 3, max_entries_to_merge: 5 },
    repository_overrides: {},
    parameters: {
      check_response_timeout_minutes: 30,
      grouping_strategy: "ALLGREEN",
      max_entries_to_build: 1,
      max_entries_to_merge: 1,
      merge_method: "SQUASH",
      min_entries_to_merge: 1,
      min_entries_to_merge_wait_minutes: 0,
    },
  },
  reserved_branch_rulesets: [],
  obsolete_rulesets: [],
};

test("branch records are repository-scoped and default-aware", () => {
  assert.equal(defaultBranch(repository, policy), "trunk");
  assert.equal(isDefaultBranch(repository, "trunk", policy), true);
  assert.equal(isDefaultBranch(repository, "preview", policy), false);
  assert.deepEqual(
    repositoryBranches(repository, policy).map((record) => record.branch),
    ["trunk", "preview"]
  );
  assert.deepEqual(governedBranch(repository, "preview", policy)!.channels, ["beta"]);
  assert.equal(governedBranch(repository, "missing", policy), undefined);
  assert.deepEqual(governedBranchNames(policy).sort(), ["main", "next", "preview", "trunk"]);
  const other = governedBranch("fongap-labs/other", "next", policy)!;
  assert.equal(other.isDefault, false);
  assert.equal(other.releaseId, "");
  // A line id is derived from the branch name only when it is not frozen in policy.
  const derived = structuredClone(policy);
  delete (derived.repositories[repository]!.governed_branches.preview as { line_id?: string })
    .line_id;
  assert.equal(governedBranch(repository, "preview", derived)!.lineId, "preview");
});

test("release version and channel follow the branch record", () => {
  assert.doesNotThrow(() => assertReleaseVersion(repository, "trunk", "1.2.3", false, policy));
  assert.doesNotThrow(() => assertReleaseVersion(repository, "trunk", "1.2.3-beta.1", true, policy));
  assert.throws(() => assertReleaseVersion(repository, "preview", "1.2.3", false, policy));
  assert.doesNotThrow(() => assertReleaseVersion(repository, "preview", "1.2.3-beta.1", true, policy));
  assert.throws(() => assertReleaseVersion(repository, "trunk", "1.2", false, policy));
  assert.doesNotThrow(() =>
    assertReleaseTag(repository, "trunk", "example", "1.2.3", false, "example-v1.2.3", policy)
  );
  assert.throws(() =>
    assertReleaseTag(repository, "trunk", "example", "1.2.3", false, "v1.2.3", policy)
  );
});

test("artifact names are scoped by line and channel", () => {
  const trunk = governedBranch(repository, "trunk", policy)!;
  const preview = governedBranch(repository, "preview", policy)!;
  assert.equal(releaseArtifactName(trunk, "stable", "example", policy), "example");
  assert.equal(releaseArtifactName(trunk, "beta", "example", policy), "trunk-beta-example");
  assert.equal(releaseArtifactName(preview, "beta", "example", policy), "preview-beta-example");
  assert.throws(() => releaseArtifactName(trunk, "stable", "preview-beta-example", policy));
  assert.throws(() => releaseArtifactName(preview, "stable", "example", policy));
});

test("switching the declared default branch keeps frozen release identities and namespaces", () => {
  const switched = structuredClone(policy);
  switched.repositories[repository]!.default_branch = "preview";
  switched.repositories[repository]!.governed_branches.preview!.channels = ["stable", "beta"];
  // The frozen release identities must stay valid and unchanged after the switch.
  const trunk = governedBranch(repository, "trunk", switched)!;
  const preview = governedBranch(repository, "preview", switched)!;
  assert.equal(trunk.releaseId, "example");
  assert.equal(preview.releaseId, "example-preview");
  assert.equal(releaseArtifactName(trunk, "stable", "example", switched), "example");
  assert.equal(releaseArtifactName(preview, "stable", "example", switched), "preview-stable-example");
  assert.doesNotThrow(() =>
    assertReleaseTag(
      repository,
      "preview",
      "example",
      "1.2.3",
      false,
      "example-preview-v1.2.3",
      switched
    )
  );
  // A default switch back and forth does not rewrite either line's namespace.
  switched.repositories[repository]!.default_branch = "trunk";
  assert.equal(
    releaseArtifactName(governedBranch(repository, "preview", switched)!, "stable", "example", switched),
    "preview-stable-example"
  );
});

test("deploy environments follow channel capability", () => {
  assert.doesNotThrow(() => assertDeployEnvironment(repository, "trunk", "production", policy));
  assert.doesNotThrow(() => assertDeployEnvironment(repository, "trunk", "beta", policy));
  assert.throws(() => assertDeployEnvironment(repository, "preview", "production", policy));
  assert.throws(() => assertDeployEnvironment(repository, "trunk", "staging", policy));
});

test("ordinary targets must be governed by their own repository", async () => {
  const reader = async () => {
    throw new Error("stable target must not require a branch lookup");
  };
  await assert.doesNotReject(assertOrdinaryTarget(reader, repository, "trunk", policy));
  await assert.rejects(
    assertOrdinaryTarget(reader, repository, "feature", policy),
    /Ordinary PR target branch is invalid/
  );
  const snapshot = async (path: string) => {
    if (path === `repos/${repository}`) {
      return { full_name: repository, private: false, default_branch: "trunk" };
    }
    assert.equal(path, `repos/${repository}/branches/trunk`);
    return { name: "trunk", commit: { sha: "a".repeat(40), commit: { tree: { sha: "b".repeat(40) } } } };
  };
  assert.deepEqual(await resolveOrdinaryTargetBranch(snapshot, repository, policy), {
    branch: "trunk",
    sha: "a".repeat(40),
    tree: "b".repeat(40),
  });
});

test("beta-only targets require an existing public branch", async () => {
  const publicReader = async (path: string) => {
    if (path === `repos/${repository}`) return { full_name: repository, private: false };
    assert.equal(path, `repos/${repository}/branches/preview`);
    return { name: "preview", commit: { sha: "a".repeat(40) } };
  };
  await assert.doesNotReject(assertOrdinaryTarget(publicReader, repository, "preview", policy));
  await assert.rejects(
    assertOrdinaryTarget(
      async (path) => (path === `repos/${repository}` ? { full_name: repository, private: true } : undefined),
      repository,
      "preview",
      policy
    ),
    /public governed branch/
  );
});

test("merge queues are capability-driven per governed branch", () => {
  const grants = { [repository]: ["pr", "merge-queue"] };
  assert.equal(mergeQueueRule(policy, repository, "trunk", grants, "public")?.type, "merge_queue");
  assert.equal(mergeQueueRule(policy, repository, "preview", grants, "public")?.type, "merge_queue");
  assert.equal(mergeQueueRule(policy, repository, "missing", grants, "public"), undefined);
  assert.equal(
    mergeQueueRule(policy, repository, "trunk", { [repository]: ["pr"] }, "public"),
    undefined
  );
});

test("invalid records fail closed", () => {
  const invalid = (mutate: (value: typeof policy) => void) => {
    const copy = structuredClone(policy);
    mutate(copy);
    assert.throws(() => repositoryBranches(repository, copy));
  };
  invalid((value) => {
    value.repositories[repository]!.default_branch = "missing";
  });
  invalid((value) => {
    value.repositories[repository]!.governed_branches.preview!.line_id = "trunk";
  });
  invalid((value) => {
    value.repositories[repository]!.governed_branches.preview!.release_id = "example-trunk";
  });
  invalid((value) => {
    value.repositories[repository]!.governed_branches.preview!.channels = [];
  });
  invalid((value) => {
    value.repositories[repository]!.governed_branches.preview!.channels = ["canary" as "stable"];
  });
  invalid((value) => {
    const branches = value.repositories[repository]!.governed_branches as Record<
      string,
      unknown
    >;
    branches["bad/branch"] = branches.preview;
  });
  invalid((value) => {
    value.schema_version = 1;
  });
});

test("CI-only lines admit scoped PRs but no publication, default, queue or release namespace", () => {
  const sample = structuredClone(policy);
  const branches = sample.repositories[repository].governed_branches as Record<string, unknown>;
  const ciBranch = "engine/research";
  const record = {
    line_id: "research", release_id: "", ci_only: true, channels: [],
    ruleset: { name: "Protect research", template: "protected" },
  };
  branches[ciBranch] = record;
  const parsed = governedBranch(repository, ciBranch, sample)!;
  assert.equal(parsed.ciOnly, true);
  assert.deepEqual(parsed.channels, []);
  assert.equal(supportsNonDefaultPrCi(repository, ciBranch, sample), true);
  assert.equal(isQueueBranch(repository, ciBranch, sample), false);
  assert.equal(isQueueBranch(repository, "trunk", sample), true);
  assert.equal(supportsNonDefaultPrCi("fongap-labs/other", ciBranch, sample), false);
  for (const [version, prerelease] of [["1.0.0", false], ["1.0.0-beta.1", true]] as const) {
    assert.throws(() => assertReleaseVersion(repository, ciBranch, version, prerelease, sample));
  }
  for (const environment of ["production", "beta"]) {
    assert.throws(() => assertDeployEnvironment(repository, ciBranch, environment, sample));
  }
  assert.throws(() => assertDefaultPublicationBranch(repository, ciBranch, sample));
  assert.throws(() => releaseArtifactName(parsed, "stable", "artifact.zip", sample));
  assert.equal(mergeQueueRule(sample, repository, ciBranch, { [repository]: ["pr", "merge-queue"] }, "public"), undefined);
  for (const patch of [
    { channels: ["beta"] }, { ci_only: false }, { release_id: "example-research" }, { merge_queue: true },
  ]) {
    branches[ciBranch] = { ...record, ...patch };
    assert.throws(() => governedBranch(repository, ciBranch, sample));
  }
  branches[ciBranch] = record;
  sample.repositories[repository].default_branch = ciBranch;
  assert.throws(() => governedBranch(repository, ciBranch, sample));
});

test("branch grammar rejects traversal, unsafe characters, and dangling separators", () => {
  assert.equal(isSafeBranchName("engine/research"), true);
  const schema = JSON.parse(readFileSync(new URL("../contracts/pr-task.json", import.meta.url), "utf8"));
  const grammar = new RegExp(schema.properties.target_branch.pattern);
  assert.equal(grammar.test("engine/research"), true);
  for (const name of ["", "/", "/engine/research", "engine//research", "engine/research/", "engine/../research",
    "engine/.hidden", "engine/research.lock", "engine/research.", "-engine/research", "engine/research\n", "engine/$research", "engine/research@{"]) {
    assert.equal(isSafeBranchName(name), false, name);
    assert.equal(grammar.test(name), false, name);
  }
});
