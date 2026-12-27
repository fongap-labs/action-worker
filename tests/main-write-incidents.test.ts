import assert from "node:assert/strict";
import { test } from "node:test";
import { GithubHttpError } from "../scripts/github-api.ts";
import {
  assertNoOpenMainWriteIncidents,
  findActiveIncidents,
  findIncidents,
  IncidentAccessError,
  incidentTitle,
  shouldCreateIncident,
} from "../scripts/main-write-incidents.ts";

const sha = "a".repeat(40);
const repository = "fongap-labs/internal-vault";
const publicRepository = "fongap-labs/ai-gateway";
const largeRepository = "fongap-labs/mcp-hub";
const incident = {
  number: 128,
  state: "open",
  title: "Main write incident: PR #126 merged without verified governance",
  author_association: "MEMBER",
};

test("an unresolved maintainer incident blocks the official main write attestation", async () => {
  await assert.rejects(
    assertNoOpenMainWriteIncidents(
      {
        async get(): Promise<unknown> {
          return [incident];
        },
      },
      repository
    ),
    /Unresolved main write incident\(s\).*#128/
  );
});

test("historical incidents do not expire without explicit resolution", async () => {
  const oldIncident = { ...incident, created_at: "2001-01-01T00:00:00Z" };
  await assert.rejects(
    assertNoOpenMainWriteIncidents(
      {
        async get(path: string): Promise<unknown> {
          return path.includes("/comments?") ? [] : [oldIncident];
        },
      },
      repository
    ),
    /Unresolved main write incident/
  );
});

test("a resolved incident no longer blocks an attestation", async () => {
  await assert.doesNotReject(
    assertNoOpenMainWriteIncidents(
      {
        async get(): Promise<unknown> {
          return [];
        },
      },
      repository
    )
  );
});

test("an untrusted outsider cannot block release by creating a similarly titled public issue", async () => {
  const issues = await findIncidents(
    {
      async get(): Promise<unknown> {
        return [{ ...incident, author_association: "NONE" }];
      },
    },
    publicRepository,
    "open"
  );
  assert.deepEqual(issues, []);
});

test("official Action Worker bot incidents remain blocking even without member association", async () => {
  const botIncident = {
    ...incident,
    number: 129,
    author_association: "NONE",
    user: { login: "fongap-action-worker[bot]", type: "Bot" },
  };
  await assert.rejects(
    assertNoOpenMainWriteIncidents(
      {
        async get(path: string): Promise<unknown> {
          return path.includes("/comments?") ? [] : [botIncident];
        },
      },
      repository
    ),
    /Unresolved main write incident\(s\).*#129/
  );
  assert.equal(
    await shouldCreateIncident(
      {
        async get(): Promise<unknown> {
          return [{ ...botIncident, state: "closed", title: incidentTitle(repository, sha) }];
        },
      },
      repository,
      sha
    ),
    false
  );
});

test("current managed bot incidents remain blocking and are not recreated", async () => {
  for (const login of ["fongap-ops[bot]", "fongap-bot[bot]"]) {
    const botIncident = {
      ...incident,
      number: 482,
      title: incidentTitle(repository, sha),
      author_association: "NONE",
      user: { login, type: "Bot" },
    };
    const reader = {
      async get(path: string): Promise<unknown> {
        return path.includes("/comments?") ? [] : [botIncident];
      },
    };
    assert.equal(await shouldCreateIncident(reader, repository, sha), false);
    await assert.rejects(
      assertNoOpenMainWriteIncidents(reader, repository),
      /Unresolved main write incident\(s\).*#482/
    );
    const untrusted = await findIncidents(
      {
        async get(): Promise<unknown> {
          return [{ ...botIncident, user: { login, type: "User" } }];
        },
      },
      repository,
      "open"
    );
    assert.deepEqual(untrusted, []);
  }
});

test("a user pretending to be the Action Worker bot cannot create a trusted incident", async () => {
  const issues = await findIncidents(
    {
      async get(): Promise<unknown> {
        return [
          {
            ...incident,
            author_association: "NONE",
            user: { login: "fongap-action-worker[bot]", type: "User" },
          },
        ];
      },
    },
    publicRepository,
    "open"
  );
  assert.deepEqual(issues, []);
});

test("incident discovery rejects unexpected API responses", async () => {
  await assert.rejects(
    findIncidents(
      {
        async get(): Promise<unknown> {
          return {};
        },
      },
      repository,
      "open"
    ),
    /Cannot verify main write incidents/
  );
});

test("repeated scans cannot duplicate an already recorded commit incident", async () => {
  assert.equal(incidentTitle(repository, sha), `Main write incident: ${sha.slice(0, 12)}`);
  const shouldCreate = await shouldCreateIncident(
    {
      async get(): Promise<unknown> {
        return [{ ...incident, title: incidentTitle(repository, sha), state: "closed" }];
      },
    },
    repository,
    sha
  );
  assert.equal(shouldCreate, false);
});

test("a private Issues permission failure blocks audit with an actionable credential diagnostic", async () => {
  for (const status of [403, 404]) {
    await assert.rejects(
      assertNoOpenMainWriteIncidents(
        {
          async get(): Promise<unknown> {
            throw new GithubHttpError(status);
          },
        },
        "fongap-labs/internal-vault"
      ),
      (error: unknown) =>
        error instanceof IncidentAccessError &&
        error.message.includes("fongap-labs/internal-vault") &&
        error.message.includes(`HTTP ${status}`) &&
        error.message.includes("AW_CONTROL_TOKEN") &&
        error.message.includes("Issues: read and write")
    );
  }
});

test("transient incident-read errors remain distinguishable from missing permission", async () => {
  await assert.rejects(
    findIncidents(
      {
        async get(): Promise<unknown> {
          throw new GithubHttpError(503);
        },
      },
      "fongap-labs/internal-vault",
      "open"
    ),
    (error: unknown) => error instanceof GithubHttpError && error.status === 503
  );
});

test("large repositories do not lose incidents beyond the first thousand issue rows", async () => {
  const old = { ...incident, title: incidentTitle(largeRepository, sha), state: "closed" };
  let pages = 0;
  const reader = {
    async get(path: string): Promise<unknown> {
      pages++;
      assert.equal(
        path,
        `repos/${largeRepository}/issues?state=all&per_page=100&page=${pages}`
      );
      if (pages === 22) return [old];
      return Array.from({ length: 100 }, (_, index) => ({
        number: pages * 100 + index,
        pull_request: {},
      }));
    },
  };
  assert.equal(await shouldCreateIncident(reader, largeRepository, sha), false);
  assert.equal(pages, 22);
});

test("incident cleanup selects only explicitly resolved incidents of the requested branch", async () => {
  const issues = [
    { ...incident, number: 1, title: incidentTitle(repository, sha) },
    { ...incident, number: 2, title: incidentTitle(repository, sha) },
  ];
  const closed: number[] = [];
  const reader = {
    async get(path: string): Promise<unknown> {
      if (path.includes("/issues/1/comments?")) {
        return [{ body: "/resolve", author_association: "MEMBER" }];
      }
      if (path.includes("/issues/2/comments?")) {
        return [{ body: "/resolve", author_association: "NONE" }];
      }
      return issues;
    },
  };
  const active = await findActiveIncidents(reader, repository, "main", async (number) => {
    closed.push(number);
  });
  assert.deepEqual(closed, [1]);
  assert.deepEqual(active, [issues[1]]);
});
