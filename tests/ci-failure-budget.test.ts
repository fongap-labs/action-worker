import assert from "node:assert/strict";
import { test } from "node:test";
import {
  hasActiveCiEvidenceReservation,
  hasStaleCiEvidenceFailure,
  hasUnresolvedCiEvidenceFailure,
} from "../scripts/ci-failure-budget.ts";
import { isTrustedIntakeCiHandoff, shouldRunMainRefCi } from "../scripts/should-run-central-ci.ts";
import { attestFixtureResponseForPath } from "./attested-status-fixtures.ts";

const repository = "fongap-labs/example";
const controlRepository = "fongap-labs/action-worker";
const sha = "a".repeat(40);
const controlSha = "b".repeat(40);
const statusPath = `repos/${repository}/commits/${sha}/status`;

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
      sha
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
    await hasActiveCiEvidenceReservation(response, reader, controlRepository, repository, sha),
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
        controlSha
      ),
      true,
      conclusion
    );
    assert.equal(
      await shouldRunMainRefCi(response, reader, controlRepository, repository, sha, controlSha),
      false,
      conclusion
    );
    assert.equal(
      await hasUnresolvedCiEvidenceFailure(
        response,
        reader,
        controlRepository,
        repository,
        sha,
        "c".repeat(40)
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
      "c".repeat(40)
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
      controlSha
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
      "c".repeat(40)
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
        "c".repeat(40)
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
      controlSha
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
      controlSha
    ),
    false
  );
});

test("a verified intake handoff is consumed by the actual main-ref CI without waiting out its lease", async () => {
  const response = attestFixtureResponseForPath(statusPath, {
    statuses: [
      {
        context: "CI Evidence",
        state: "pending",
        description: "Central CI queued by central intake",
        target_url: `https://github.com/${controlRepository}/actions/runs/959`,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ],
  });
  const readPaths: string[] = [];
  const reader = {
    async get(path: string): Promise<unknown> {
      readPaths.push(path);
      if (path === `repos/${controlRepository}/actions/runs/959`) {
        return {
          repository: { full_name: controlRepository },
          path: ".github/workflows/intake.yml",
          event: "push",
          head_branch: "main",
          head_sha: controlSha,
          status: "completed",
          conclusion: "success",
        };
      }
      if (path === `repos/${controlRepository}/actions/runs/959/jobs?per_page=100`) {
        return { jobs: [{ name: "Main CI", conclusion: "success" }] };
      }
      throw new Error(`Unexpected read path: ${path}`);
    },
  };

  assert.equal(
    await isTrustedIntakeCiHandoff(
      response,
      reader,
      controlRepository,
      repository,
      sha,
      controlSha
    ),
    true
  );
  assert.equal(
    await shouldRunMainRefCi(response, reader, controlRepository, repository, sha, controlSha),
    false,
    "ordinary retries remain guarded by the signed pending lease"
  );
  assert.equal(
    await shouldRunMainRefCi(
      response,
      reader,
      controlRepository,
      repository,
      sha,
      controlSha,
      Date.now(),
      true
    ),
    true,
    "the centrally dispatched receiver must not skip its own CI"
  );
  assert.ok(readPaths.some((path) => path.endsWith("/jobs?per_page=100")));
});

test("intake handoff rejects unauthorized runs, mismatched control SHAs and failed dispatch jobs", async () => {
  const response = attestFixtureResponseForPath(statusPath, {
    statuses: [
      {
        context: "CI Evidence",
        state: "pending",
        description: "Central CI queued by central intake",
        target_url: `https://github.com/${controlRepository}/actions/runs/960`,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ],
  });

  for (const variant of [
    { path: ".github/workflows/central-ci-dispatch.yml" },
    { head_sha: "c".repeat(40) },
    { status: "in_progress" },
    { conclusion: "failure" },
  ]) {
    const reader = {
      async get(path: string): Promise<unknown> {
        if (path.endsWith("/actions/runs/960")) {
          return {
            repository: { full_name: controlRepository },
            path: ".github/workflows/intake.yml",
            head_branch: "main",
            head_sha: controlSha,
            status: "completed",
            conclusion: "success",
            ...variant,
          };
        }
        return { jobs: [{ name: "Main CI", conclusion: "success" }] };
      },
    };
    assert.equal(
      await isTrustedIntakeCiHandoff(
        response,
        reader,
        controlRepository,
        repository,
        sha,
        controlSha
      ),
      false
    );
  }

  const failingJobs = {
    async get(path: string): Promise<unknown> {
      if (path.endsWith("/actions/runs/960")) {
        return {
          repository: { full_name: controlRepository },
          path: ".github/workflows/intake.yml",
          head_branch: "main",
          head_sha: controlSha,
          status: "completed",
          conclusion: "success",
        };
      }
      return { jobs: [{ name: "Main CI", conclusion: "failure" }] };
    },
  };
  assert.equal(
    await isTrustedIntakeCiHandoff(
      response,
      failingJobs,
      controlRepository,
      repository,
      sha,
      controlSha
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
    await hasActiveCiEvidenceReservation(response, reader, controlRepository, repository, sha, now),
    false
  );
  assert.equal(
    await hasActiveCiEvidenceReservation(
      response,
      reader,
      controlRepository,
      repository,
      sha,
      now,
      "Dev CI Evidence"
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
      controlSha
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
