import assert from "node:assert";
import { describe, test } from "node:test";
import {
  type DiscoveredRepository,
  repositoriesWithCapability,
  resolveRepositoryNames,
} from "../scripts/governance-discovery-engine.ts";

describe("Governance Discovery Engine", () => {
  test("filters by capability", () => {
    const repos: DiscoveredRepository[] = [
      {
        id: 1,
        full_name: "o/a",
        visibility: "public",
        archived: false,
        default_branch: "main",
        capabilities: { pr: true, task: true },
      },
      {
        id: 2,
        full_name: "o/b",
        visibility: "private",
        archived: false,
        default_branch: "main",
        capabilities: { pr: true, "release-source": true },
      },
      {
        id: 3,
        full_name: "o/c",
        visibility: "public",
        archived: false,
        default_branch: "main",
        capabilities: { task: true },
      },
    ];
    assert.strictEqual(repositoriesWithCapability(repos, "pr").length, 2);
    assert.strictEqual(repositoriesWithCapability(repos, "release-source").length, 1);
    assert.strictEqual(repositoriesWithCapability(repos, "task").length, 2);
  });

  test("resolves repository names sorted", () => {
    const repos: DiscoveredRepository[] = [
      {
        id: 1,
        full_name: "o/z",
        visibility: "public",
        archived: false,
        default_branch: "main",
        capabilities: {},
      },
      {
        id: 2,
        full_name: "o/a",
        visibility: "public",
        archived: false,
        default_branch: "main",
        capabilities: {},
      },
    ];
    assert.deepStrictEqual(resolveRepositoryNames(repos), ["a", "z"]);
  });
});
