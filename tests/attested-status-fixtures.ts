import {
  originalStatusDescription,
  signedStatusDescription,
} from "../scripts/status-attestation.ts";

const fixtureSigningKey = Buffer.alloc(32, 7).toString("base64url");
process.env.AW_STATUS_KEYRING = JSON.stringify({
  schema_version: 1,
  active: "test",
  keys: { test: fixtureSigningKey },
  legacy_tokens: [],
});

/** Keep signed fixtures independent of the GitHub Actions rerun that executes the tests. */
function signFixtureStatus(
  status: Parameters<typeof signedStatusDescription>[0],
  runAttempt: number
): string {
  if (!Number.isSafeInteger(runAttempt) || runAttempt < 1 || runAttempt > 999999) {
    throw new RangeError("Fixture run attempt must be a positive integer.");
  }
  const previousAttempt = process.env.GITHUB_RUN_ATTEMPT;
  process.env.GITHUB_RUN_ATTEMPT = String(runAttempt);
  try {
    return signedStatusDescription(status);
  } finally {
    if (previousAttempt === undefined) delete process.env.GITHUB_RUN_ATTEMPT;
    else process.env.GITHUB_RUN_ATTEMPT = previousAttempt;
  }
}

export function attestFixtureStatus(
  status: Record<string, unknown>,
  repository: string,
  sha: string,
  runAttempt = 1
): Record<string, unknown> {
  const context = status.context;
  const state = status.state;
  if (
    typeof context !== "string" ||
    !["pending", "success", "failure", "error"].includes(String(state)) ||
    !/^[0-9a-f]{40}$/.test(sha)
  )
    return status;
  const rawDescription =
    typeof status.description === "string" ? status.description : `Fixture ${context}`;
  const description = originalStatusDescription(status) || rawDescription;
  const targetUrl = typeof status.target_url === "string" ? status.target_url : "";
  return {
    ...status,
    description: signFixtureStatus(
      {
        repository,
        sha,
        context,
        state: state as "pending" | "success" | "failure" | "error",
        description,
        targetUrl,
      },
      runAttempt
    ),
  };
}

export function attestFixtureStatuses<T>(
  value: T,
  repository: string,
  sha: string,
  runAttempt = 1
): T {
  if (Array.isArray(value)) {
    return value.map((item) =>
      item !== null && typeof item === "object" && !Array.isArray(item)
        ? attestFixtureStatus(item as Record<string, unknown>, repository, sha, runAttempt)
        : item
    ) as T;
  }
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.statuses)) {
    return {
      ...record,
      statuses: attestFixtureStatuses(record.statuses, repository, sha, runAttempt),
    } as T;
  }
  return attestFixtureStatus(record, repository, sha, runAttempt) as T;
}

export function attestFixtureResponseForPath<T>(path: string, value: T, runAttempt = 1): T {
  const match =
    /^repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(?:commits\/([0-9a-f]{40})\/status(?:es)?|statuses\/([0-9a-f]{40}))(?:\?|$)/.exec(
      path
    );
  if (!match) return value;
  return attestFixtureStatuses(value, match[1]!, (match[2] ?? match[3])!, runAttempt);
}
