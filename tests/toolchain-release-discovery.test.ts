import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  compareExactVersions,
  discoverToolchainReleases,
  discoverToolchainSecurity,
  selectNodeSecurityPatches,
  selectPreviousSupportedNodeLts,
  selectPythonPatch,
  type FetchLike,
} from "../scripts/toolchain-release-discovery.ts";
import {
  listToolchainDiscoveryCandidateFacts,
  recordToolchainDiscoveryDedupe,
} from "../scripts/toolchain-release-state.ts";
import {
  createEmptyLedger,
  lookupDedupe,
  recordDedupe,
  stateLedgerContentFingerprint,
} from "../scripts/state-ledger.ts";
import {
  type DependencyPolicy,
  parseDependencyPolicy,
} from "../scripts/dependency-version-policy.ts";

const source = JSON.parse(
  readFileSync(new URL("../policies/dependency-versions.json", import.meta.url), "utf8")
) as unknown;
const basePolicy = parseDependencyPolicy(source, "fongap-labs");
const policyHash = "a".repeat(64);
const today = "2026-12-24";

function withVersions(
  values: Readonly<Record<string, string>>
): DependencyPolicy {
  const catalog = new Map(basePolicy.catalog);
  for (const [tool, version] of Object.entries(values)) {
    catalog.set(tool, { class: "toolchain", version });
  }
  return { ...basePolicy, catalog };
}

function response(value: string): Response {
  return new Response(value, { status: 200 });
}

test("version comparison is exact and numeric", () => {
  assert.equal(compareExactVersions("1.100.1", "1.99.9"), 1);
  assert.equal(compareExactVersions("v24.24.0", "24.24.0"), 0);
});

test("Node discovery chooses the previous supported LTS patch", () => {
  const schedules = {
    v22: { codename: "Jod", lts: "2024-10-29", end: "2027-04-30" },
    v24: { codename: "Krypton", lts: "2025-10-28", end: "2028-04-30" },
    v26: { codename: "Lithium", lts: "2026-10-28", end: "2029-04-30" },
    v28: { codename: "Next", lts: "2027-10-28", end: "2031-04-30" },
  };
  const releases = [
    { version: "v26.0.0", lts: "Lithium" },
    { version: "v24.23.0", lts: "Krypton" },
    { version: "v24.24.0", lts: "Krypton" },
    { version: "v24.25.0-rc.1", lts: "Krypton" },
  ];
  assert.equal(selectPreviousSupportedNodeLts(releases, schedules, today), "24.24.0");
});

test("Python discovery stays on the centrally selected minor line", () => {
  const index = '<a href="3.14.9/">3.14.9</a><a href="3.14.11/">3.14.11</a><a href="3.15.0/">3.15.0</a>';
  assert.equal(selectPythonPatch(index, "3.14.10"), "3.14.11");
});

test("Node security checks select only newer marked releases on the current major", () => {
  const releases = [
    { version: "v22.24.0", security: true },
    { version: "v24.23.1", security: false },
    { version: "v24.24.0", security: true },
    { version: "v24.25.0-rc.1", security: true },
    { version: "v26.15.1", security: true },
  ];
  assert.deepEqual(selectNodeSecurityPatches(releases, "24.23.0"), ["24.24.0"]);
  assert.deepEqual(selectNodeSecurityPatches(releases, "24.24.0"), []);
});

test("official release discovery is deterministic and does not auto-upgrade non-LTS tools", async () => {
  const policy = withVersions({ "tool:node": "24.23.0", "tool:python": "3.14.10", "tool:python-linux": "3.14.10" });
  const bodies = new Map<string, string>([
    [
      "https://nodejs.org/dist/index.json",
      JSON.stringify([
        { version: "v26.0.0", lts: "Lithium" },
        { version: "v24.24.0", lts: "Krypton", security: true },
      ]),
    ],
    [
      "https://raw.githubusercontent.com/nodejs/Release/main/schedule.json",
      JSON.stringify({
        v24: { codename: "Krypton", lts: "2025-10-28", end: "2028-04-30" },
        v26: { codename: "Lithium", lts: "2026-10-28", end: "2029-04-30" },
      }),
    ],
    ["https://www.python.org/ftp/python/", '<a href="3.14.11/">3.14.11</a>'],
    [
      "https://api.github.com/repos/pnpm/pnpm/releases/latest",
      JSON.stringify({ tag_name: "v12.30.1", prerelease: false, draft: false }),
    ],
    [
      "https://api.github.com/repos/kjanat/actionlint/releases/latest",
      JSON.stringify({ tag_name: "v1.17.1", prerelease: false, draft: false }),
    ],
    ["https://registry.npmjs.org/typescript/latest", JSON.stringify({ name: "typescript", version: "7.1.0" })],
    ["https://registry.npmjs.org/@biomejs%2fbiome/latest", JSON.stringify({ name: "@biomejs/biome", version: "2.6.12" })],
    [
      "https://static.rust-lang.org/dist/channel-rust-stable.toml",
      '[pkg.rustc]\nversion = "1.100.1 (20ddd0171 2026-11-25)"\n',
    ],
    [
      "https://registry.npmjs.org/wrangler/latest",
      JSON.stringify({ name: "wrangler", version: "4.177.0" }),
    ],
  ]);
  const fetcher: FetchLike = async (input) => {
    const body = bodies.get(input);
    if (input.startsWith("https://api.github.com/advisories?")) return response("[]");
    return body === undefined ? new Response("", { status: 404 }) : response(body);
  };
  const first = await discoverToolchainReleases(policy, policyHash, today, fetcher);
  const second = await discoverToolchainReleases(policy, policyHash, today, fetcher);

  assert.equal(first.status, "partial");
  assert.deepEqual(first, second);
  const byTool = new Map(first.observations.map((item) => [item.tool, item]));
  assert.equal(byTool.get("tool:node")?.decision, "candidate");
  assert.equal(byTool.get("tool:node")?.latest_release_version, "24.24.0");
  assert.equal(byTool.get("tool:python")?.decision, "candidate");
  assert.equal(byTool.get("tool:pnpm")?.decision, "observe");
  assert.equal(byTool.get("tool:wrangler")?.decision, "current");
  assert.equal(byTool.get("tool:rust")?.decision, "current");
  assert.equal(byTool.get("tool:actionlint")?.authority, "central_fork");
  assert.equal(byTool.get("npm:typescript")?.latest_release_version, "7.1.0");
  assert.equal(byTool.get("npm:@biomejs/biome")?.decision, "current");
  assert.equal(first.security_checks.find((item) => item.tool === "tool:pnpm")?.status, "clear");
  assert.equal(
    first.security_checks.find((item) => item.tool === "npm:@playwright/mcp")?.current_version,
    "0.0.88",
  );
  assert.equal(
    first.security_checks.find((item) => item.tool === "npm:@types/node")?.current_version,
    "26.6.12",
  );
  const nodeSecurity = first.security_checks.find((item) => item.tool === "tool:node");
  assert.equal(nodeSecurity?.status, "security_release_found");
  assert.deepEqual(nodeSecurity?.patched_versions, ["24.24.0"]);
  assert.match(byTool.get("tool:node")?.candidate_id ?? "", /^[a-f0-9]{64}$/);
});

test("GitHub advisory findings are reported against the exact central version", async () => {
  const bodies = new Map<string, string>([
    [
      "https://nodejs.org/dist/index.json",
      JSON.stringify([{ version: "v26.0.0", lts: "Lithium" }, { version: "v24.24.0", lts: "Krypton" }]),
    ],
    [
      "https://raw.githubusercontent.com/nodejs/Release/main/schedule.json",
      JSON.stringify({
        v24: { codename: "Krypton", lts: "2025-10-28", end: "2028-04-30" },
        v26: { codename: "Lithium", lts: "2026-10-28", end: "2029-04-30" },
      }),
    ],
    ["https://www.python.org/ftp/python/", '<a href="3.14.11/">3.14.11</a>'],
    ["https://api.github.com/repos/pnpm/pnpm/releases/latest", JSON.stringify({ tag_name: "v12.30.1", prerelease: false, draft: false })],
    ["https://api.github.com/repos/kjanat/actionlint/releases/latest", JSON.stringify({ tag_name: "v1.17.1", prerelease: false, draft: false })],
    ["https://registry.npmjs.org/typescript/latest", JSON.stringify({ name: "typescript", version: "7.1.2" })],
    ["https://registry.npmjs.org/@biomejs%2fbiome/latest", JSON.stringify({ name: "@biomejs/biome", version: "2.6.12" })],
    ["https://static.rust-lang.org/dist/channel-rust-stable.toml", '[pkg.rustc]\nversion = "1.100.1 (20ddd0171 2026-11-25)"\n'],
    ["https://registry.npmjs.org/wrangler/latest", JSON.stringify({ name: "wrangler", version: "4.177.0" })],
  ]);
  const fetcher: FetchLike = async (input) => {
    if (input.startsWith("https://api.github.com/advisories?")) {
      return input.includes("pnpm%4011.29.1")
        ? response(
            JSON.stringify([
              {
                ghsa_id: "GHSA-2345-6789-CFGH",
                severity: "high",
                vulnerabilities: [
                  {
                    package: { ecosystem: "npm", name: "pnpm" },
                    vulnerable_version_range: "<11.30.0",
                    first_patched_version: { identifier: "11.30.0" },
                  },
                ],
              },
            ]),
          )
        : response("[]");
    }
    const body = bodies.get(input);
    return body === undefined ? new Response("", { status: 404 }) : response(body);
  };
  const report = await discoverToolchainReleases(basePolicy, policyHash, today, fetcher);
  const pnpm = report.security_checks.find((item) => item.tool === "tool:pnpm");
  assert.equal(pnpm?.status, "advisories_found");
  assert.equal(pnpm?.current_version, "11.29.1");
  assert.deepEqual(pnpm?.advisory_ids, ["GHSA-2345-6789-CFGH"]);
  assert.equal(pnpm?.severity_by_id["GHSA-2345-6789-CFGH"], "high");
  assert.deepEqual(pnpm?.patched_versions, ["11.30.0"]);
  const observation = report.observations.find((item) => item.tool === "tool:pnpm");
  assert.equal(observation?.decision, "candidate");
  assert.equal(observation?.candidate_version, "11.30.0");
  assert.equal(observation?.approval_required, false);
});

test("source failures keep stable fingerprints and preserve existing versions", async () => {
  const fetcher: FetchLike = async () => {
    throw new Error("offline");
  };
  const first = await discoverToolchainReleases(basePolicy, policyHash, today, fetcher);
  const second = await discoverToolchainReleases(basePolicy, policyHash, today, fetcher);
  assert.equal(first.status, "partial");
  assert.deepEqual(first.failures, second.failures);
  assert.equal(first.observations.length, 0);
  assert.ok(first.failures.every((failure) => /^[a-f0-9]{64}$/.test(failure.fingerprint)));
});

test("candidate facts, failure identities, and advisories persist once in the existing ledger", () => {
  const now = "2026-12-24T00:00:00.000Z";
  const report = {
    schema_version: 1 as const,
    policy_sha256: policyHash,
    discovered_on: today,
    status: "partial" as const,
    observations: [
      {
        tool: "tool:node",
        source: "https://nodejs.org/dist/index.json",
        authority: "official" as const,
        current_version: "24.23.0",
        latest_release_version: "24.24.0",
        decision: "candidate" as const,
        candidate_version: "24.24.0",
        candidate_id: "b".repeat(64),
        approval_required: false,
        reason: "candidate",
      },
    ],
    failures: [
      {
        tool: "tool:pnpm",
        source: "https://api.github.com/repos/pnpm/pnpm/releases/latest",
        code: "source_unavailable",
        fingerprint: "c".repeat(64),
      },
    ],
    security_checks: [
      {
        tool: "tool:pnpm",
        current_version: "11.29.1",
        source: "https://api.github.com/advisories",
        status: "advisories_found" as const,
        advisory_ids: ["GHSA-2345-6789-CFGH"],
        severity_by_id: { "GHSA-2345-6789-CFGH": "high" as const },
        patched_versions: ["11.30.0"],
        reason: null,
      },
    ],
  };
  const initial = createEmptyLedger("toolchain-discovery", now);
  const recorded = recordToolchainDiscoveryDedupe(initial, report, now);
  const candidateKey = `toolchain:candidate:tool:node:${"b".repeat(64)}`;
  const failureKey = `toolchain:failure:tool:pnpm:${"c".repeat(64)}`;
  const advisoryKey = `toolchain:advisory:tool:pnpm:GHSA-2345-6789-CFGH:${policyHash}`;
  assert.equal(
    lookupDedupe(recorded, candidateKey, Date.parse(now))?.task_id,
    `tool:node|24.23.0|24.24.0|${policyHash}`,
  );
  assert.deepEqual(listToolchainDiscoveryCandidateFacts(recorded, now), [
    {
      tool: "tool:node",
      current_version: "24.23.0",
      candidate_version: "24.24.0",
      policy_sha256: policyHash,
      candidate_id: "b".repeat(64),
      expires_at: "2027-06-22T00:00:00.000Z",
    },
  ]);
  assert.equal(lookupDedupe(recorded, failureKey, Date.parse(now))?.task_id, "c".repeat(64));
  assert.equal(lookupDedupe(recorded, advisoryKey, Date.parse(now))?.task_id, "tool:pnpm:GHSA-2345-6789-CFGH");

  const repeated = recordToolchainDiscoveryDedupe(
    recorded,
    report,
    "2026-12-25T00:00:00.000Z",
  );
  assert.equal(stateLedgerContentFingerprint(repeated), stateLedgerContentFingerprint(recorded));
});

test("durable candidate fact reads fail closed on an incomplete candidate record", () => {
  const now = "2026-12-24T00:00:00.000Z";
  const initial = createEmptyLedger("toolchain-discovery", now);
  const invalid = recordToolchainDiscoveryDedupe(
    initial,
    {
      schema_version: 1,
      policy_sha256: policyHash,
      discovered_on: today,
      status: "partial",
      observations: [],
      failures: [],
      security_checks: [],
    },
    now,
  );
  const legacy = recordDedupe(
    invalid,
    `toolchain:candidate:tool:node:${"b".repeat(64)}`,
    "b".repeat(64),
    "2027-06-22T00:00:00.000Z",
    Date.parse(now),
  );
  assert.throws(
    () => listToolchainDiscoveryCandidateFacts(legacy, now),
    /Durable toolchain candidate facts are invalid/,
  );
});

function pythonFinding(id: string, tag = "v3.14.11") {
  return {
    id,
    affected: [{
      versions: [tag],
      ranges: [{ type: "GIT", repo: "https://github.com/python/cpython", events: [{ introduced: "0" }] }],
    }],
  };
}

test("CPython PSF security evidence is exact, deduped across platform pins, and paginated", async () => {
  const policy = withVersions({ "tool:python": "3.14.11", "tool:python-linux": "3.14.11" });
  const calls: unknown[] = [];
  const fetcher: FetchLike = async (input, init) => {
    if (input !== "https://api.osv.dev/v1/query") return response("[]");
    assert.equal(init?.method, "POST");
    const payload = JSON.parse(String(init?.body));
    calls.push(payload);
    return response(JSON.stringify(payload.page_token
      ? { vulns: [pythonFinding("PSF-2026-56"), pythonFinding("PSF-2026-54")] }
      : { vulns: [pythonFinding("PSF-2026-54")], next_page_token: "second" }));
  };
  const report = await discoverToolchainSecurity(policy, policyHash, today, fetcher);
  assert.deepEqual(calls, [
    { package: { name: "https://github.com/python/cpython", ecosystem: "GIT" }, version: "v3.14.11" },
    { package: { name: "https://github.com/python/cpython", ecosystem: "GIT" }, version: "v3.14.11", page_token: "second" },
  ]);
  for (const tool of ["tool:python", "tool:python-linux"]) {
    const check = report.security_checks.find((item) => item.tool === tool);
    assert.equal(check?.status, "advisories_found");
    assert.deepEqual(check?.advisory_ids, ["PSF-2026-54", "PSF-2026-56"]);
    assert.deepEqual(check?.patched_versions, []);
    assert.deepEqual(check?.severity_by_id, { "PSF-2026-54": "unknown", "PSF-2026-56": "unknown" });
  }
  assert.equal(report.security_checks.find((item) => item.tool === "tool:rust")?.status, "uncovered");
});

test("CPython no match, incompatible tag, failed or incomplete source never yields false clear", async () => {
  const policy = withVersions({ "tool:python": "3.14.11", "tool:python-linux": "3.14.11" });
  const scenarios = [
    { body: {}, status: "uncovered" },
    { body: { vulns: [pythonFinding("PSF-2026-54", "v3.14.10")] }, status: "unavailable" },
    { body: { vulns: [pythonFinding("PSF-2026-54")], next_page_token: "repeat" }, status: "unavailable" },
    { body: { unexpected: true }, status: "unavailable" },
  ];
  for (const { body, status } of scenarios) {
    const fetcher: FetchLike = async (input) => response(input === "https://api.osv.dev/v1/query" ? JSON.stringify(body) : "[]");
    const report = await discoverToolchainSecurity(policy, policyHash, today, fetcher);
    assert.equal(report.security_checks.find((item) => item.tool === "tool:python")?.status, status);
    assert.equal(report.status, "partial");
  }
});

test("pinned npm engineering dependencies missing from the old scan are checked", async () => {
  const names = new Set<string>();
  const fetcher: FetchLike = async (input) => {
    if (input.startsWith("https://api.github.com/advisories?")) {
      const affects = new URL(input).searchParams.get("affects");
      if (affects) names.add(affects);
    }
    return response(input === "https://api.osv.dev/v1/query" ? "{}" : "[]");
  };
  await discoverToolchainSecurity(basePolicy, policyHash, today, fetcher);
  for (const pkg of ["ajv", "ajv-formats", "linguist-js", "vite"]) {
    assert.ok(names.has(`${pkg}@${basePolicy.catalog.get(`npm:${pkg}`)?.version}`));
  }
});
