import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import {
  parseDeployManifest,
  parseDeployPlan,
} from "../scripts/deploy-manifest.ts";
import { parseDeployRequest } from "../scripts/validate-deploy-source.ts";
import { validateRelease } from "../scripts/validate-release-request.ts";

const sha = "0123456789abcdef0123456789abcdef01234567";
const ajv = new Ajv2020({ strict: false });

function contract(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(`contracts/${name}`, "utf8")) as Record<string, unknown>;
}

function requiredKeys(name: string): string[] {
  return (contract(name).required as string[] | undefined) ?? [];
}

function rustExactKeys(source: string, functionName: string): string[] {
  const start = source.indexOf(`pub fn ${functionName}(`);
  assert.notEqual(start, -1, `Rust function ${functionName} is missing`);
  const call = source.indexOf("exact_keys(", start);
  assert.notEqual(call, -1, `exact_keys call in ${functionName} is missing`);
  const end = source.indexOf(");", call);
  const [, required = ""] = source.slice(call, end).split("&[", 2);
  return [...required.matchAll(/"([a-z_][a-z0-9_]*)"/g)].map((match) => match[1] ?? "");
}

function releaseRequest(version: string): Record<string, unknown> {
  return {
    schema_version: "2",
    request_id: "release:1",
    requested_version: version,
    source_repository: "fongap-labs/delta",
    source_branch: "main",
    source_sha: sha,
    artifact_repository: "fongap-labs/action-worker",
    artifact_run_id: 123,
    artifact_name: "source-release",
  };
}

const releasePolicy = { "fongap-labs/delta": ["release-source"] };

test("deploy dispatch contract accepts an empty environment for a single-environment manifest", () => {
  const keys = requiredKeys("deploy-dispatch.json");
  const request = Object.fromEntries(
    keys.map((key) => [
      key,
      key === "source_sha"
        ? sha
        : key === "schema_version"
          ? "1"
          : key === "source_repository"
            ? "fongap-labs/ai-gateway"
            : key,
    ])
  );
  assert.doesNotThrow(() => parseDeployRequest(request));
  assert.deepEqual(parseDeployRequest({ ...request, environment: "" }), {
    ...request,
    environment: "",
  });
  assert.throws(() => parseDeployRequest({ ...request, unexpected: true }));
});

test("release dispatch contract, TypeScript validator and Rust validator agree on required keys", () => {
  const keys = requiredKeys("release-dispatch.json").sort();
  const rust = readFileSync("rust-engine/src/release.rs", "utf8");
  assert.deepEqual(rustExactKeys(rust, "validate_release").sort(), keys);
  const request = releaseRequest("1.2.3");
  assert.doesNotThrow(() => validateRelease(request, undefined, releasePolicy));
  assert.throws(() => validateRelease({ ...request, extra: true }, undefined, releasePolicy));
});

test("release dispatch version syntax agrees across contract, TypeScript and Rust", () => {
  const validateContract = ajv.compile(contract("release-dispatch.json"));
  const rust = readFileSync("rust-engine/src/release.rs", "utf8");
  const patternMatch = /pub const RELEASE_VERSION_PATTERN: &str =\s*r"(.+)";/.exec(rust);
  assert.ok(patternMatch, "Rust release version pattern is missing");
  const rustPattern = new RegExp(patternMatch[1] ?? "");
  const samples = [
    ["1.2.3", true],
    ["v1.2.3", true],
    ["1.2.3-beta.1", true],
    ["v1.2.3-beta.12", true],
    ["1.2.3-rc.1", false],
    ["1.2.3+build", false],
    ["01.2.3", false],
    ["1.2.3.4", false],
    ["1.2.3-beta.0", false],
  ] as const;
  for (const [version, expected] of samples) {
    const request = releaseRequest(version);
    const contractOk = validateContract(request) === true;
    let tsOk = false;
    try {
      validateRelease(request, undefined, releasePolicy);
      tsOk = true;
    } catch {
      tsOk = false;
    }
    const rustOk = rustPattern.test(version.replace(/^v/, ""));
    assert.equal(contractOk, expected, `contract: ${version}`);
    assert.equal(rustOk, expected, `rust: ${version}`);
    assert.equal(
      tsOk,
      expected && !version.includes("-beta."),
      `typescript (main supports stable only): ${version}`
    );
  }
});

test("release build contract declares changelog_entries enforced by both validators", () => {
  const properties = (contract("release-build.json").properties ?? {}) as Record<string, unknown>;
  const schema = properties.changelog_entries;
  assert.ok(schema, "release-build.json must declare changelog_entries");
  const validateEntries = ajv.compile({ type: "object", properties: { changelog_entries: schema } });
  assert.equal(validateEntries({ changelog_entries: ["新增: 示例。"] }), true);
  assert.equal(validateEntries({ changelog_entries: [] }), false);
  assert.equal(validateEntries({ changelog_entries: ["含\n换行"] }), false);
  assert.equal(validateEntries({ changelog_entries: ["x".repeat(301)] }), false);
  const rust = readFileSync("rust-engine/src/release.rs", "utf8");
  assert.match(rust, /"changelog_entries"/);
});

test("deploy manifest contract examples are parsed identically", () => {
  const oneOf = contract("deploy-manifest.json").oneOf as Array<Record<string, unknown>>;
  assert.equal(oneOf.length, 2);
  assert.equal(
    parseDeployManifest({
      schema_version: "1",
      adapter: "source-script",
      automatic: false,
      ignore_docs_only: true,
      runner_profile: "production-deploy",
      environment: "production",
      entrypoint: "scripts/deploy.sh",
    }).schema_version,
    "1"
  );
  assert.equal(parseDeployPlan(JSON.stringify({
    schema_version: "2",
    adapter: "source-script",
    root: "",
    entrypoint: "scripts/deploy.sh",
    runner_profile: "production-deploy",
    ignore_docs_only: true,
    environments: { production: {} },
  }), "fongap-labs/example").environments[0]?.environment, "production");
});
