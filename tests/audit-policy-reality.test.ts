import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import {
  auditPolicyReality,
  callerFileHash,
  declaredRealitySnapshot,
  fetchActualReality,
  isNotFoundStderr,
  type RealitySnapshot,
} from "../scripts/audit-policy-reality.ts";

test("policy reality audit is informational and reports declared-but-missing items", () => {
  const declared: RealitySnapshot = {
    repositories: ["fongap-labs/delta", "fongap-labs/app-source"],
    branches: {
      "fongap-labs/delta": ["custom", "main", "next"],
      "fongap-labs/app-source": ["main", "next"],
    },
    caller_files: {
      "fongap-labs/internal-vault:.github/workflows/private-ref-ci.yml": "abc",
      "fongap-labs/app-source:.github/workflows/private-ref-ci.yml": "abc",
    },
  };
  const actual: RealitySnapshot = {
    repositories: ["fongap-labs/delta", "fongap-labs/app-source", "fongap-labs/new"],
    branches: {
      "fongap-labs/delta": ["custom", "main"],
      "fongap-labs/app-source": ["main"],
    },
    caller_files: {
      "fongap-labs/internal-vault:.github/workflows/private-ref-ci.yml": "abc",
      "fongap-labs/app-source:.github/workflows/private-ref-ci.yml": null,
    },
  };
  assert.deepEqual(auditPolicyReality(declared, declared), {
    missing_repositories: [],
    extra_repositories: [],
    missing_branches: [],
    missing_caller_files: [],
    drift: false,
  });
  assert.deepEqual(auditPolicyReality(declared, actual), {
    missing_repositories: [],
    extra_repositories: ["fongap-labs/new"],
    missing_branches: [
      { repository: "fongap-labs/app-source", branch: "next" },
      { repository: "fongap-labs/delta", branch: "next" },
    ],
    missing_caller_files: ["fongap-labs/app-source:.github/workflows/private-ref-ci.yml"],
    drift: true,
  });
});

test("declared policy snapshot reads governed branches and private-ref callers", () => {
  const declared = declaredRealitySnapshot();
  const callers = JSON.parse(readFileSync("policies/private-ref-callers.json", "utf8")) as {
    callers: Array<{ repository: string; path: string }>;
  };
  assert.ok(declared.repositories.includes("fongap-labs/action-worker"));
  assert.ok(declared.branches["fongap-labs/app-source"]?.includes("next"));
  assert.deepEqual(
    Object.keys(declared.caller_files).sort(),
    callers.callers.map((caller) => `${caller.repository}:${caller.path}`).sort()
  );
});

test("caller hash normalizes CRLF and 404 detection stays exact", () => {
  const original = "name: Private ref CI\r\njobs: {}\r\n";
  const expected = createHash("sha256").update("name: Private ref CI\njobs: {}\n").digest("hex");
  assert.equal(callerFileHash(Buffer.from(original).toString("base64")), expected);
  assert.equal(isNotFoundStderr("gh: Not Found (HTTP 404)"), true);
  assert.equal(isNotFoundStderr("error: 4040 is invalid"), false);
  assert.equal(isNotFoundStderr("HTTP 404"), true);
});

test("live reality reader paginates, uses policy default branch and fails closed without token", () => {
  assert.throws(() => fetchActualReality("", "https://api.github.com"), /GITHUB_TOKEN or GH_TOKEN/);
  const calls: Array<{ args: string[]; host?: string }> = [];
  const template = readFileSync("templates/bridge/private-ref-ci.yml", "utf8");
  const callerHash = createHash("sha256").update(template.replace(/\r\n/g, "\n")).digest("hex");
  const snapshot = fetchActualReality("test-token", "https://ghes.example.com/api/v3", (args, env) => {
    calls.push({ args, host: env.GH_HOST });
    if (args[2]?.startsWith("orgs/")) {
      return JSON.stringify([{ full_name: "fongap-labs/internal-vault" }]);
    }
    if (args[2]?.includes("/branches?")) {
      return JSON.stringify([{ name: "main" }]);
    }
    if (args[2]?.includes("/contents/")) {
      return JSON.stringify({ content: Buffer.from(template).toString("base64") });
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  });
  assert.equal(calls[0]?.args[1], "--paginate");
  assert.equal(calls[0]?.host, "ghes.example.com");
  assert.deepEqual(snapshot.repositories, ["fongap-labs/internal-vault"]);
  assert.deepEqual(snapshot.branches, { "fongap-labs/internal-vault": ["main"] });
  assert.equal(
    snapshot.caller_files["fongap-labs/internal-vault:.github/workflows/private-ref-ci.yml"],
    callerHash
  );
});
