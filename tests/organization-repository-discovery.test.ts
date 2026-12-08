import assert from "node:assert/strict";
import { test } from "node:test";
import { discoverOrganizationRepositoryMetadata } from "../scripts/organization-repository-discovery.ts";

function repository(id: number, name: string, fields: Record<string, unknown> = {}) {
  return {
    id,
    full_name: `fongap-labs/${name}`,
    private: id % 2 === 0,
    archived: false,
    default_branch: "main",
    ...fields,
  };
}

test("organization discovery follows pages and preserves stable repository metadata", async () => {
  const calls: string[] = [];
  const firstPage = Array.from({ length: 100 }, (_, index) =>
    repository(index + 1, `repo-${index}`)
  );
  const archived = repository(101, "archived", { archived: true, default_branch: null });
  const reader = {
    async get(path: string): Promise<unknown> {
      calls.push(path);
      if (path.endsWith("page=1&type=all")) return firstPage;
      if (path.endsWith("page=2&type=all")) return [archived];
      throw new Error("Unexpected request");
    },
  };

  const repositories = await discoverOrganizationRepositoryMetadata(reader, "fongap-labs");

  assert.equal(repositories.length, 101);
  assert.deepEqual(calls, [
    "orgs/fongap-labs/repos?per_page=100&page=1&type=all",
    "orgs/fongap-labs/repos?per_page=100&page=2&type=all",
  ]);
  assert.equal(repositories.find((entry) => entry.id === 101)?.isArchived, true);
  assert.equal(repositories.find((entry) => entry.id === 101)?.defaultBranch, null);
  assert.equal(repositories[0]?.fullName, "fongap-labs/archived");
});

test("organization discovery fails closed on invalid or duplicate identities", async () => {
  await assert.rejects(
    discoverOrganizationRepositoryMetadata(
      {
        async get() {
          return [repository(1, "repo", { full_name: "other-org/repo" })];
        },
      },
      "fongap-labs"
    ),
    /metadata is invalid/
  );
  await assert.rejects(
    discoverOrganizationRepositoryMetadata(
      {
        async get() {
          return [repository(1, "repo-a"), repository(1, "repo-b")];
        },
      },
      "fongap-labs"
    ),
    /duplicate identities/
  );
  await assert.rejects(
    discoverOrganizationRepositoryMetadata(
      {
        async get() {
          return { repositories: [] };
        },
      },
      "fongap-labs"
    ),
    /invalid page/
  );
});

test("organization discovery rejects a full final page when more pages may be hidden", async () => {
  let calls = 0;
  const reader = {
    async get(): Promise<unknown> {
      calls += 1;
      return Array.from({ length: 100 }, (_, index) =>
        repository((calls - 1) * 100 + index + 1, `repo-${calls}-${index}`)
      );
    },
  };

  await assert.rejects(
    discoverOrganizationRepositoryMetadata(reader, "fongap-labs"),
    /approved page limit/
  );
  assert.equal(calls, 20);
});
