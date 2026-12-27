import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyGithubFailure,
  decodeGithubContent,
  GithubHttpError,
  GithubReader,
  getGithubJsonIfExists,
  isGithubMissing,
  isRetryableStatus,
  parseRetryAfter,
  statusAwareReader,
} from "../scripts/github-api.ts";
import { CliError } from "../scripts/runtime-command.ts";

test("rate limits and permission failures keep distinct retryable exit codes", () => {
  assert.equal(
    new GithubHttpError(403, undefined, { kind: "primary-rate-limit" }).exitCode,
    75
  );
  assert.equal(
    new GithubHttpError(429, undefined, { kind: "secondary-rate-limit" }).exitCode,
    75
  );
  assert.equal(new GithubHttpError(403, undefined, { kind: "permission" }).exitCode, 77);
  assert.equal(new GithubHttpError(404).exitCode, 65);
});

test("GitHub retries only transient HTTP failures", () => {
  assert.equal(isRetryableStatus(408), true);
  assert.equal(isRetryableStatus(429), true);
  assert.equal(isRetryableStatus(500), true);
  assert.equal(isRetryableStatus(404), false);
  assert.equal(isRetryableStatus(422), false);
});

test("Retry-After supports seconds and HTTP dates", () => {
  assert.equal(parseRetryAfter("3", 0), 3000);
  assert.equal(parseRetryAfter("Thu, 01 Jan 1970 00:00:05 GMT", 1000), 4000);
  assert.equal(parseRetryAfter("invalid", 0), undefined);
});

test("existence checks distinguish missing resources from API failures", () => {
  assert.equal(isGithubMissing(new CliError("gh: Not Found (HTTP 404)")), true);
  assert.equal(isGithubMissing(new CliError("GitHub API returned HTTP 500.")), false);
  assert.equal(isGithubMissing(new Error("HTTP 404")), false);
});

test("optional manifest reads use exactly one request and treat only 404 as absent", async () => {
  let calls = 0;
  const manifest = "repos/example/project/contents/.github/task-source.json?ref=abc";
  assert.equal(
    await getGithubJsonIfExists(manifest, async () => {
      calls += 1;
      throw new GithubHttpError(404);
    }),
    undefined
  );
  assert.equal(calls, 1);
  assert.equal(
    await getGithubJsonIfExists(manifest, async () => {
      calls += 1;
      throw new CliError("gh: Not Found (HTTP 404)");
    }),
    undefined
  );
  assert.equal(calls, 2);
  await assert.rejects(
    () =>
      getGithubJsonIfExists(manifest, async () => {
        calls += 1;
        throw new GithubHttpError(403, undefined, { kind: "primary-rate-limit" });
      }),
    /primary API rate limit/
  );
  assert.equal(calls, 3);
});

test("immutable SHA reads combine concurrent GETs and revalidate with ETag", async () => {
  const originalFetch = globalThis.fetch;
  const path = `repos/example/project/contents/.github/task-source.json?ref=${"a".repeat(40)}`;
  const headers: string[] = [];
  globalThis.fetch = async (_url, init) => {
    headers.push(new Headers(init?.headers).get("if-none-match") ?? "");
    if (headers.length === 1) {
      return Response.json({ content: "manifest" }, { headers: { etag: '"sha1"' } });
    }
    return new Response(null, { status: 304 });
  };
  try {
    const reader = new GithubReader("https://api.github.test", "token");
    const [first, second] = await Promise.all([reader.get(path), reader.get(path)]);
    assert.deepEqual(first, { content: "manifest" });
    assert.deepEqual(second, first);
    assert.equal(headers.length, 1, "concurrent identical SHA reads must share one request");
    assert.deepEqual(await reader.get(path), first);
    assert.deepEqual(headers, ["", '"sha1"']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("dynamic commit statuses never use cached ETags or in-flight coalescing", async () => {
  const originalFetch = globalThis.fetch;
  const path = `repos/example/project/commits/${"a".repeat(40)}/status`;
  const headers: string[] = [];
  globalThis.fetch = async (_url, init) => {
    headers.push(new Headers(init?.headers).get("if-none-match") ?? "");
    return Response.json(
      { statuses: [{ state: String(headers.length) }] },
      { headers: { etag: '"status"' } }
    );
  };
  try {
    const reader = new GithubReader("https://api.github.test", "token");
    const [first, second] = await Promise.all([reader.get(path), reader.get(path)]);
    assert.equal(headers.length, 2);
    assert.deepEqual(headers, ["", ""]);
    assert.notDeepEqual(first, second);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cached immutable responses are never served after a GitHub API failure", async () => {
  const originalFetch = globalThis.fetch;
  const path = `repos/example/project/commits/${"a".repeat(40)}`;
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts += 1;
    if (attempts === 1) return Response.json({ sha: "a" }, { headers: { etag: '"sha"' } });
    return Response.json(
      { message: "API rate limit exceeded" },
      { status: 403, headers: { "x-ratelimit-remaining": "0" } }
    );
  };
  try {
    const reader = new GithubReader("https://api.github.test", "token");
    assert.deepEqual(await reader.get(path), { sha: "a" });
    await assert.rejects(() => reader.get(path), /primary API rate limit exhausted/);
    assert.equal(attempts, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("GitHub readers fail fast for permanent HTTP errors", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response("not found", { status: 404 });
  };
  try {
    const reader = new GithubReader("https://api.github.test", "", {
      attemptLimit: 4,
      retryDelayMs: 0,
      timeoutMs: 1000,
    });
    await assert.rejects(() => reader.get("repos/example/missing"), /HTTP 404/);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("GitHub readers retry transient HTTP errors", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return calls === 1 ? new Response("unavailable", { status: 503 }) : Response.json({ ok: true });
  };
  try {
    const reader = new GithubReader("https://api.github.test", "", {
      attemptLimit: 2,
      retryDelayMs: 0,
      timeoutMs: 1000,
    });
    assert.deepEqual(await reader.get("rate-limited"), { ok: true });
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("GitHub 403 distinguishes primary quota exhaustion from missing permissions", async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return Response.json(
      { message: "API rate limit exceeded for user ID 12345." },
      {
        status: 403,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": "4102444800",
          "x-github-request-id": "TRACE-123",
        },
      }
    );
  };
  try {
    const reader = new GithubReader("https://api.github.test", "test-placeholder", {
      attemptLimit: 3,
      retryDelayMs: 0,
      timeoutMs: 1000,
    });
    await assert.rejects(
      () => reader.get("repos/example/project?token=not-a-real-token"),
      (error: unknown) => {
        assert.ok(error instanceof GithubHttpError);
        assert.equal(error.kind, "primary-rate-limit");
        assert.match(error.message, /HTTP 403/);
        assert.match(error.message, /repos\/example\/project/);
        assert.match(error.message, /reset at/);
        assert.match(error.message, /TRACE-123/);
        assert.ok(!error.message.includes("not-a-real-token"));
        return true;
      }
    );
    assert.equal(calls.length, 1, "an exhausted primary quota must not be retried immediately");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("GitHub 403 permission failure is not treated as a transient rate limit", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return Response.json(
      { message: "Resource not accessible by personal access token" },
      {
        status: 403,
      }
    );
  };
  try {
    const reader = new GithubReader("https://api.github.test", "test-placeholder", {
      attemptLimit: 4,
      retryDelayMs: 0,
      timeoutMs: 1000,
    });
    await assert.rejects(
      () => reader.get("repos/example/project"),
      (error: unknown) => {
        assert.ok(error instanceof GithubHttpError);
        assert.equal(error.kind, "permission");
        assert.match(error.message, /permissions and SSO/);
        return true;
      }
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("secondary limits remain retryable when GitHub returns a retry-after header", async () => {
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    return attempts === 1
      ? Response.json(
          { message: "You have exceeded a secondary rate limit." },
          {
            status: 403,
            headers: { "retry-after": "0" },
          }
        )
      : Response.json({ ok: true });
  };
  try {
    const reader = new GithubReader("https://api.github.test", "test-placeholder", {
      attemptLimit: 2,
      retryDelayMs: 0,
      timeoutMs: 1000,
    });
    assert.deepEqual(await reader.get("repos/example/project"), { ok: true });
    assert.equal(attempts, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(classifyGithubFailure(403, new Headers(), "Forbidden"), "permission");
});

test("rate-limited readers do not retry before GitHub allows it", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const headers of [
      new Headers({ "retry-after": "120" }),
      new Headers(),
      new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "4102444800" }),
    ]) {
      let calls = 0;
      globalThis.fetch = async () => {
        calls += 1;
        return Response.json(
          { message: "You have exceeded a secondary rate limit." },
          { status: 403, headers }
        );
      };
      const reader = new GithubReader("https://api.github.test", "test-placeholder");
      await assert.rejects(() => reader.get("repos/example/project"), /secondary API rate limit/);
      await assert.rejects(
        () => reader.get("repos/example/project/pulls"),
        /secondary API rate limit/
      );
      assert.equal(calls, 1);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("status-aware reader uses the dedicated status App token for full owner/repo paths", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ path: string; auth: string }> = [];
  globalThis.fetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    calls.push({
      path: String(url).replace("https://api.github.test/", ""),
      auth: headers.get("authorization") ?? "",
    });
    return Response.json({ statuses: [] });
  };
  try {
    const reader = statusAwareReader("https://api.github.test", "control-read", "status-read");
    for (const path of [
      "repos/fongap-labs/internal-vault/commits/abc123/status",
      "repos/fongap-labs/internal-vault/commits/abc123/status?per_page=100",
      "repos/fongap-labs/internal-vault/commits/abc123/statuses?per_page=100&page=2",
      "repos/fongap-labs/internal-vault/statuses/abc123",
    ]) {
      await reader.get(path);
    }
    await reader.get("repos/fongap-labs/internal-vault/commits/main");
    await reader.get("repos/fongap-labs/internal-vault");
    assert.deepEqual(
      calls.map((call) => call.auth),
      [
        "Bearer status-read",
        "Bearer status-read",
        "Bearer status-read",
        "Bearer status-read",
        "Bearer control-read",
        "Bearer control-read",
      ]
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("status-aware reader fails closed when either dedicated token is missing", () => {
  assert.throws(
    () => statusAwareReader("https://api.github.test", "control-read", ""),
    /no token fallback/
  );
  assert.throws(
    () => statusAwareReader("https://api.github.test", "", "status-read"),
    /no token fallback/
  );
});

test("GitHub contents decoder preserves UTF-8 and caller-specific diagnostics", () => {
  const encoded = Buffer.from("shared decoder", "utf8").toString("base64");
  assert.equal(decodeGithubContent({ encoding: "base64", content: encoded }), "shared decoder");
  assert.equal(
    decodeGithubContent({
      encoding: "base64",
      content: `${encoded.slice(0, 4)}\n${encoded.slice(4)}`,
    }),
    "shared decoder"
  );
  assert.throws(
    () => decodeGithubContent({ encoding: "utf8", content: encoded }),
    /GitHub contents response is invalid/
  );
  assert.throws(
    () => decodeGithubContent({ encoding: "base64", content: 123 }, "Custom contents error."),
    /Custom contents error/
  );
});

test("plan capability rejection is distinct from permission and rate limits", () => {
  const message = "Upgrade to GitHub Pro or make this repository public to enable this feature.";
  assert.equal(classifyGithubFailure(403, new Headers(), message), "plan-restriction");
  assert.equal(classifyGithubFailure(404, new Headers(), message), "http");
  assert.equal(
    classifyGithubFailure(403, new Headers({ "x-ratelimit-remaining": "0" }), message),
    "primary-rate-limit"
  );
  assert.equal(classifyGithubFailure(403, new Headers(), "Forbidden"), "permission");
});

test("native repository reads preserve credential boundaries and switch only on primary exhaustion", async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  let responseKind = "success";
  globalThis.fetch = async (_url, init) => {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    calls.push(auth);
    if (auth === "Bearer native" && responseKind === "quota") {
      return Response.json(
        { message: "API rate limit exceeded" },
        {
          status: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "4102444800" },
        }
      );
    }
    if (auth === "Bearer native" && responseKind === "last") {
      return Response.json(
        { ok: true },
        {
          headers: {
            "x-ratelimit-resource": "core",
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": "4102444800",
          },
        }
      );
    }
    if (auth === "Bearer native" && responseKind === "permission") {
      return Response.json({ message: "Resource not accessible" }, { status: 403 });
    }
    return Response.json({});
  };
  try {
    const reader = statusAwareReader("https://api.github.test", "control", "status", {
      repository: "example/control",
      token: "native",
    });
    await reader.get("repos/example/control/actions/runs/12");
    await reader.get("repos/example/control/commits/abc/status");
    await reader.get("repos/example/other/commits/abc/status");
    await reader.get("repos/example/other/pulls");
    await reader.get("repos/example/control/rules/branches/main");
    await reader.get("repos/example/control/../other/pulls");
    await reader.get("repos/example/control/%2e%2e/other/pulls");
    responseKind = "permission";
    await assert.rejects(() => reader.get("repos/example/control/pulls"), /access forbidden/);
    responseKind = "quota";
    await reader.get("repos/example/control/pulls");
    await reader.get("repos/example/control/commits/abc/status");
    assert.deepEqual(calls, [
      "Bearer native",
      "Bearer native",
      "Bearer status",
      "Bearer control",
      "Bearer control",
      "Bearer control",
      "Bearer control",
      "Bearer native",
      "Bearer native",
      "Bearer control",
      "Bearer status",
    ]);
    calls.length = 0;
    responseKind = "last";
    const nextReader = statusAwareReader("https://api.github.test", "control", "status", {
      repository: "example/control",
      token: "native",
    });
    assert.deepEqual(await nextReader.get("repos/example/control/pulls"), { ok: true });
    await nextReader.get("repos/example/control/commits/abc/status");
    await nextReader.get("repos/example/control/pulls");
    assert.deepEqual(calls, ["Bearer native", "Bearer status", "Bearer control"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("scoped App reads share primary cooldown and native reads share secondary cooldown", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  try {
    for (const kind of ["primary", "secondary", "last"]) {
      calls = 0;
      globalThis.fetch = async () => {
        calls += 1;
        return Response.json(
          kind === "last"
            ? { ok: true }
            : { message: kind === "primary" ? "API rate limit exceeded" : "secondary rate limit" },
          {
            status: kind === "last" ? 200 : 403,
            headers: new Headers(
              kind === "secondary"
                ? { "retry-after": "120" }
                : {
                    "x-ratelimit-resource": "core",
                    "x-ratelimit-remaining": "0",
                    "x-ratelimit-reset": "4102444800",
                  }
            ),
          }
        );
      };
      const reader = statusAwareReader("https://api.github.test", "control", "status", {
        repository: "example/control",
        token: "native",
      });
      const path =
        kind === "secondary" ? "repos/example/control/pulls" : "repos/example/other/pulls";
      if (kind === "last") {
        assert.deepEqual(await reader.get(path), { ok: true });
      } else {
        await assert.rejects(() => reader.get(path), /API rate limit/);
      }
      await assert.rejects(
        () => reader.get("repos/example/other/commits/abc/status"),
        /API rate limit/
      );
      assert.equal(calls, 1);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("primary and secondary REST/GraphQL cooldowns respect the later bound and malformed headers fail closed", async () => {
  const originalFetch = globalThis.fetch;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const exhausted = { "x-ratelimit-remaining": "0" };
  const cases = [
    // The reset has passed, but a longer Retry-After still governs.
    { kind: "primary-rate-limit", headers: { ...exhausted, "x-ratelimit-reset": String(nowSeconds), "retry-after": "120" } },
    { kind: "primary-rate-limit", headers: { ...exhausted, "x-ratelimit-reset": String(nowSeconds + 120), "retry-after": "1" } },
    // Missing / malformed primary reset cannot create a retry opportunity.
    { kind: "primary-rate-limit", headers: { ...exhausted, "retry-after": "0" } },
    { kind: "primary-rate-limit", headers: { ...exhausted, "x-ratelimit-reset": "not-a-time", "retry-after": "0" } },
    // Safe integer milliseconds, but outside the JavaScript Date range.
    { kind: "primary-rate-limit", headers: { ...exhausted, "x-ratelimit-reset": "9000000000000", "retry-after": "0" } },
    { kind: "secondary-rate-limit", headers: { "retry-after": "120" } },
    { kind: "secondary-rate-limit", headers: { ...exhausted, "x-ratelimit-reset": String(nowSeconds + 120), "retry-after": "0" } },
    { kind: "secondary-rate-limit", headers: {} },
    { kind: "secondary-rate-limit", headers: { "retry-after": "not-a-time" } },
  ];
  try {
    for (const channel of ["REST", "GraphQL"]) {
      for (const fixture of cases) {
        let calls = 0;
        globalThis.fetch = async () => {
          calls += 1;
          if (calls > 1) return Response.json({ ok: true, data: { ok: true } });
          return Response.json(
            { message: fixture.kind === "primary-rate-limit" ? "API rate limit exceeded" : "secondary rate limit" },
            { status: 403, headers: new Headers(fixture.headers as Record<string, string>) }
          );
        };
        const reader = new GithubReader("https://api.github.test", "", {
          attemptLimit: 2, retryDelayMs: 0, timeoutMs: 1000,
        });
        const invoke = () => channel === "REST"
          ? reader.get("repos/example/project")
          : reader.graphql("{ viewer { login } }");
        const verifyRateError = (error: unknown) => {
          assert.ok(error instanceof GithubHttpError);
          assert.equal(error.kind, fixture.kind);
          assert.equal(error.exitCode, 75);
          return true;
        };
        await assert.rejects(invoke, verifyRateError);
        await assert.rejects(invoke, verifyRateError);
        assert.equal(calls, 1, `${channel} ${JSON.stringify(fixture)} must defer without re-requesting`);
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

for (const channel of ["REST", "GraphQL"] as const) {
  for (const fixture of [
    { kind: "primary", resetSeconds: 2, retryAfter: "30", expectMs: 30_000, jitter: 0.999 },
    { kind: "primary", resetSeconds: 6, retryAfter: "1", expectMs: 6250, jitter: 0 },
    { kind: "secondary", resetSeconds: 2, retryAfter: "30", expectMs: 30_000, jitter: 0.999 },
    { kind: "secondary", resetSeconds: 6, retryAfter: "1", expectMs: 6000, jitter: 0 },
  ]) {
    test(`${channel} ${fixture.kind} retries at the later bound without exceeding the 30-second wait budget (${fixture.expectMs}ms)`, async (t) => {
      const now = 1_700_000_000_000;
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
      t.mock.method(Math, "random", () => fixture.jitter);
      const originalFetch = globalThis.fetch;
      let calls = 0;
      globalThis.fetch = async () => {
        calls += 1;
        if (calls > 1) return Response.json({ ok: true, data: { ok: true } });
        return Response.json(
          { message: fixture.kind === "primary" ? "API rate limit exceeded" : "secondary rate limit" },
          {
            status: 403,
            headers: {
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String(now / 1000 + fixture.resetSeconds),
              "retry-after": fixture.retryAfter,
            },
          }
        );
      };
      try {
        const reader = new GithubReader("https://api.github.test", "", {
          attemptLimit: 2, retryDelayMs: 0, timeoutMs: 60_000,
        });
        const invoke = channel === "REST"
          ? reader.get("repos/example/project")
          : reader.graphql("{ viewer { login } }");
        // Flush response parsing so the wait (not the fetch timeout) is armed.
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(calls, 1);
        t.mock.timers.tick(fixture.expectMs - 1);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(calls, 1, "must not retry early");
        t.mock.timers.tick(1);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(calls, 2, "must not add jitter outside the allowed wait budget");
        const result = await invoke;
        assert.deepEqual(result, channel === "REST" ? { ok: true, data: { ok: true } } : { ok: true });
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  }
}
