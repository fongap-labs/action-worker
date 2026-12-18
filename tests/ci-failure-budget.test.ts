import assert from "node:assert/strict";
import { test } from "node:test";
import {
  hasActiveCiEvidenceReservation,
  hasStaleCiEvidenceFailure,
  hasUnresolvedCiEvidenceFailure,
} from "../scripts/ci-failure-budget.ts";
import { attestFixtureResponseForPath } from "./attested-status-fixtures.ts";

const repository = "fongap-labs/example";
const controlRepository = "fongap-labs/action-worker";
const sha = "a".repeat(40);
const controlSha = "b".repeat(40);
const statusPath = `repos/${repository}/commits/${sha}/status`;
const context = "CI Evidence";

test("a signed active central run deduplicates another same-SHA dispatch", async () => {
  const response = attestFixtureResponseForPath(statusPath, {
    statuses: [
      {
        context: "CI Evidence",
        state: "pending",
        description: "Central CI running",
        target_url: `https://github.com/${controlRepository}/actions/runs/950`,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ],
  });
  const activeReader = {
    async get(path: string): Promise<unknown> {
      assert.equal(path, `repos/${controlRepository}/actions/runs/950`);
      return {
        repository: { full_name: controlRepository },
        path: ".github/workflows/central-ci-dispatch.yml",
        event: "repository_dispatch",
        head_branch: "main",
        status: "in_progress",
      };
    },
  };
  assert.equal(
    await hasActiveCiEvidenceReservation(
      response,
      activeReader,
      controlRepository,
      repository,
      sha,
      context
    ),
    true
  );
});

test("a completed old reservation expires and does not block a fresh dispatch", async () => {
  const old = new Date(Date.now() - 5 * 60_000).toISOString();
  const response = attestFixtureResponseForPath(statusPath, {
    statuses: [
      {
        context: "CI Evidence",
        state: "pending",
        description: "Central CI queued",
        target_url: `https://github.com/${controlRepository}/actions/runs/951`,
        created_at: old,
        updated_at: old,
      },
    ],
  });
  const reader = {
    async get(): Promise<unknown> {
      return {
        repository: { full_name: controlRepository },
        path: ".github/workflows/central-ci-dispatch.yml",
        head_branch: "main",
        status: "completed",
        conclusion: "cancelled",
      };
    },
  };
  assert.equal(
    await hasActiveCiEvidenceReservation(response, reader, controlRepository, repository, sha, context),
    false
  );
});

test("completed CI without a final verdict cannot loop on the same control revision", async () => {
  const at = new Date(Date.now() - 5 * 60_000).toISOString();
  for (const conclusion of ["failure", "cancelled", "timed_out", "startup_failure", "success"]) {
    const response = attestFixtureResponseForPath(statusPath, {
      statuses: [
        {
          context: "CI Evidence",
          state: "pending",
          description: "Central CI running; awaiting test verdict",
          target_url: `https://github.com/${controlRepository}/actions/runs/952`,
          created_at: at,
          updated_at: at,
        },
      ],
    });
    const reader = {
      async get(path: string): Promise<unknown> {
        assert.equal(path, `repos/${controlRepository}/actions/runs/952`);
        return {
          repository: { full_name: controlRepository },
          path: ".github/workflows/central-ci-dispatch.yml",
          event: "repository_dispatch",
          head_branch: "main",
          head_sha: controlSha,
          status: "completed",
          conclusion,
        };
      },
    };
    assert.equal(
      await hasUnresolvedCiEvidenceFailure(
        response,
        reader,
        controlRepository,
        repository,
        sha,
        controlSha,
        context
      ),
      true,
      conclusion
    );
    assert.equal(
      await hasUnresolvedCiEvidenceFailure(
        response,
        reader,
        controlRepository,
        repository,
        sha,
        "c".repeat(40),
        context
      ),
      false,
      conclusion
    );
  }
});

test("only legacy failures permit fresh validation after a control revision change", async () => {
  const response = attestFixtureResponseForPath(statusPath, {
    statuses: [
      {
        context: "CI Evidence",
        state: "failure",
        description: "Central CI failed",
        target_url: `https://github.com/${controlRepository}/actions/runs/954`,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ],
  });
  const runPath = `repos/${controlRepository}/actions/runs/954`;
  let rerun = false;
  const reader = {
    async get(path: string): Promise<unknown> {
      assert.ok(path === runPath || (rerun && path === `${runPath}/attempts/1`));
      const isRerun = rerun && path === runPath;
      return {
        id: 954,
        run_attempt: isRerun ? 2 : 1,
        repository: { full_name: controlRepository },
        path: ".github/workflows/central-ci-dispatch.yml",
        event: "repository_dispatch",
        head_branch: "main",
        head_sha: controlSha,
        status: "completed",
        conclusion: isRerun ? "success" : "failure",
      };
    },
  };
  assert.equal(
    await hasStaleCiEvidenceFailure(
      response,
      reader,
      controlRepository,
      repository,
      sha,
      "c".repeat(40),
      context
    ),
    true
  );
  assert.equal(
    await hasStaleCiEvidenceFailure(
      response,
      reader,
      controlRepository,
      repository,
      sha,
      controlSha,
      context
    ),
    false
  );
  rerun = true;
  assert.equal(
    await hasStaleCiEvidenceFailure(
      response,
      reader,
      controlRepository,
      repository,
      sha,
      "c".repeat(40),
      context
    ),
    true
  );
  for (const description of [`R0:${"a".repeat(62)}`, `N:${"a".repeat(62)}`]) {
    const marked = attestFixtureResponseForPath(statusPath, {
      statuses: [{ ...response.statuses[0], description }],
    });
    assert.equal(
      await hasStaleCiEvidenceFailure(
        marked,
        reader,
        controlRepository,
        repository,
        sha,
        "c".repeat(40),
        context
      ),
      false
    );
  }
});

test("an intake failure blocks retry only when its Main CI job failed", async () => {
  const response = attestFixtureResponseForPath(statusPath, {
    statuses: [
      {
        context: "CI Evidence",
        state: "pending",
        description: "Central CI queued by central intake",
        target_url: `https://github.com/${controlRepository}/actions/runs/953`,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ],
  });
  const reader = (conclusion: string) => ({
    async get(path: string): Promise<unknown> {
      if (path === `repos/${controlRepository}/actions/runs/953`) {
        return {
          repository: { full_name: controlRepository },
          path: ".github/workflows/intake.yml",
          head_branch: "main",
          head_sha: controlSha,
          status: "completed",
          conclusion: "failure",
        };
      }
      if (path === `repos/${controlRepository}/actions/runs/953/jobs?per_page=100`) {
        return { jobs: [{ name: "Main CI", conclusion }] };
      }
      throw new Error(`unexpected API path: ${path}`);
    },
  });
  assert.equal(
    await hasUnresolvedCiEvidenceFailure(
      response,
      reader("failure"),
      controlRepository,
      repository,
      sha,
      controlSha,
      context
    ),
    true
  );
  assert.equal(
    await hasUnresolvedCiEvidenceFailure(
      response,
      reader("success"),
      controlRepository,
      repository,
      sha,
      controlSha,
      context
    ),
    false
  );
});

test("dev reservations and failed publishers never consume main status at the same SHA", async () => {
  const now = Date.now();
  const status = {
    context: "Dev CI Evidence",
    state: "pending",
    description: "Central CI running",
    target_url: `https://github.com/${controlRepository}/actions/runs/955`,
    created_at: new Date(now).toISOString(),
    updated_at: new Date(now).toISOString(),
  };
  const response = attestFixtureResponseForPath(statusPath, { statuses: [status] });
  const reader = {
    async get(): Promise<unknown> {
      return {
        repository: { full_name: controlRepository },
        path: ".github/workflows/central-ci-dispatch.yml",
        event: "repository_dispatch",
        head_branch: "main",
        head_sha: controlSha,
        status: "completed",
        conclusion: "failure",
      };
    },
  };
  assert.equal(
    await hasActiveCiEvidenceReservation(
      response,
      reader,
      controlRepository,
      repository,
      sha,
      context,
      now
    ),
    false
  );
  assert.equal(
    await hasActiveCiEvidenceReservation(
      response,
      reader,
      controlRepository,
      repository,
      sha,
      "Dev CI Evidence",
      now
    ),
    true
  );
  assert.equal(
    await hasUnresolvedCiEvidenceFailure(
      response,
      reader,
      controlRepository,
      repository,
      sha,
      controlSha,
      context
    ),
    false
  );
  assert.equal(
    await hasUnresolvedCiEvidenceFailure(
      response,
      reader,
      controlRepository,
      repository,
      sha,
      controlSha,
      "Dev CI Evidence"
    ),
    true
  );
});
