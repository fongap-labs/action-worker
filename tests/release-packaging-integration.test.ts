import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";
import {
  applePackagingTargets,
  retryTransientOperation,
  runnerExecutesTarget,
} from "../scripts/native-packaging-integration.ts";
import { verifyDmgProbe } from "../scripts/packaging-toolchain-preflight.ts";
import { CliError } from "../scripts/runtime-command.ts";

type ContractRule = {
  properties: {
    type: { const: string };
    platform: { const: string };
    arch: { enum: string[] };
    format: { enum: string[] };
  };
};

type IntegrationJob = {
  "runs-on"?: unknown;
  strategy?: { matrix?: { include?: Array<{ runner?: string; arch?: string }> } };
  steps?: Array<{ name?: string; env?: Record<string, string>; run?: string }>;
};

test("packaging concurrency isolates main commits and cancels only superseded PR revisions", async () => {
  const workflowText = await readFile(".github/workflows/packaging-native-integration.yml", "utf8");
  const workflow = parse(workflowText) as {
    concurrency?: { group?: string; "cancel-in-progress"?: unknown };
  };
  assert.match(
    workflow.concurrency?.group ?? "",
    /packaging-native-integration-\$\{\{ github\.event_name == 'pull_request' && format\('pr-\{0\}', github\.event\.pull_request\.number\) \|\| github\.sha \}\}/
  );
  assert.equal(
    workflow.concurrency?.["cancel-in-progress"],
    "${{ github.event_name == 'pull_request' }}"
  );
});

test("native packaging integration covers every declared format and Linux/Windows architecture", async () => {
  const [contractText, workflowText, integrationScript] = await Promise.all([
    readFile("contracts/release-build.json", "utf8"),
    readFile(".github/workflows/packaging-native-integration.yml", "utf8"),
    readFile("scripts/native-packaging-integration.ts", "utf8"),
  ]);
  const contract = JSON.parse(contractText) as {
    properties: { builds: { items: { properties: { packaging: { oneOf: ContractRule[] } } } } };
  };
  const rules = contract.properties.builds.items.properties.packaging.oneOf;
  const workflow = parse(workflowText) as {
    jobs?: Record<string, IntegrationJob>;
  };
  const jobs = workflow.jobs ?? {};
  const declaredFormats = new Set(rules.flatMap((rule) => rule.properties.format.enum));
  const integrationFormats = new Set(
    Array.from(
      integrationScript.matchAll(
        /(?:targetFor|targetsFor)\(\s*"[^"]+"\s*,\s*"[^"]+"\s*,\s*"([^"]+)"/g
      ),
      (match) => match[1]
    ).filter((format): format is string => typeof format === "string")
  );
  assert.deepEqual([...integrationFormats].sort(), [...declaredFormats].sort());
  assert.equal(declaredFormats.size, 11);

  const architectureMatrices = [
    { platform: "linux", jobId: "linux-native-packages" },
    { platform: "windows", jobId: "windows-native-packages" },
  ];
  for (const { platform, jobId } of architectureMatrices) {
    const expectedArchitectures = new Set(
      rules
        .filter(
          (rule) =>
            rule.properties.platform.const === platform &&
            ["portable", "installer", "cli"].includes(rule.properties.type.const)
        )
        .flatMap((rule) => rule.properties.arch.enum)
    );
    const job = jobs[jobId];
    const matrix = job?.strategy?.matrix?.include ?? [];
    assert.deepEqual(
      [
        ...new Set(matrix.map((entry) => entry.arch).filter((arch): arch is string => !!arch)),
      ].sort(),
      [...expectedArchitectures].sort(),
      `${platform} native integration runners must cover every contract architecture`
    );
    assert.ok(
      job?.steps?.some((step) =>
        Object.hasOwn(step.env ?? {}, "PACKAGING_INTEGRATION_RUNNER_ARCH")
      ),
      `${platform} integration must assert the selected runner architecture`
    );
  }

  const appleJob = jobs["apple-native-packages"];
  assert.equal(appleJob?.["runs-on"], "macos-15-intel");
  assert.equal(appleJob?.strategy?.matrix, undefined);
  assert.equal(
    appleJob?.steps?.find((step) => step.name === "Build and verify real macOS and iOS packages")
      ?.env?.PACKAGING_INTEGRATION_RUNNER_ARCH,
    "x64"
  );
  assert.doesNotMatch(
    workflowText,
    /\bmacos-15(?!-intel)\b/,
    "Apple packaging must not depend on the scarce arm64 macOS runner pool"
  );

  const appleTargets = applePackagingTargets();
  const expectedAppleArchitectures = (
    type: string,
    platform: string,
    format: string
  ): string[] =>
    rules
      .filter(
        (rule) =>
          rule.properties.type.const === type &&
          rule.properties.platform.const === platform &&
          rule.properties.format.enum.includes(format)
      )
      .flatMap((rule) => rule.properties.arch.enum)
      .sort();
  assert.deepEqual(
    appleTargets.portable.map((target) => target.arch).sort(),
    expectedAppleArchitectures("portable", "macos", "zip")
  );
  assert.deepEqual(
    appleTargets.dmg.map((target) => target.arch).sort(),
    expectedAppleArchitectures("installer", "macos", "dmg")
  );
  assert.deepEqual(
    appleTargets.cli.map((target) => target.arch).sort(),
    expectedAppleArchitectures("cli", "macos", "tar.gz")
  );
  assert.deepEqual(
    [appleTargets.ipa.arch],
    expectedAppleArchitectures("installer", "ios", "ipa")
  );
  assert.ok(appleTargets.portable.some((target) => target.arch === "universal"));

  const requiredTargets: Array<[string, string, string]> = [
    ["portable", "macos", "zip"],
    ["installer", "macos", "dmg"],
    ["installer", "ios", "ipa"],
    ["installer", "android", "apk"],
    ["installer", "android", "aab"],
    ["container", "linux", "oci"],
  ];
  for (const [type, platform, format] of requiredTargets) {
    assert.ok(
      rules.some(
        (rule) =>
          rule.properties.type.const === type &&
          rule.properties.platform.const === platform &&
          rule.properties.format.enum.includes(format)
      ),
      `The contract must declare ${type}/${platform}/${format}`
    );
  }
});

test("cross-compiled Apple targets execute only on compatible runner slices", () => {
  assert.equal(runnerExecutesTarget("macos", "x64", "x64"), true);
  assert.equal(runnerExecutesTarget("macos", "x64", "universal"), true);
  assert.equal(runnerExecutesTarget("macos", "x64", "arm64"), false);
  assert.equal(runnerExecutesTarget("macos", "arm64", "arm64"), true);
  assert.equal(runnerExecutesTarget("macos", "arm64", "universal"), true);
  assert.equal(runnerExecutesTarget("macos", "arm64", "x64"), false);
});

test("transient packaging dependency failures retry with bounded backoff", async () => {
  const transient = new CliError("Received status code 429: Too Many Requests", 75);
  const fatal = new CliError("Packaging target combination is invalid.", 65);
  const waits: number[] = [];
  let attempts = 0;
  const result = await retryTransientOperation(
    async () => {
      attempts += 1;
      if (attempts < 3) throw transient;
      return "ok";
    },
    async (milliseconds) => {
      waits.push(milliseconds);
    },
    3,
    10
  );
  assert.equal(result, "ok");
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [10, 20]);

  let fatalAttempts = 0;
  await assert.rejects(
    retryTransientOperation(
      async () => {
        fatalAttempts += 1;
        throw fatal;
      },
      async () => {},
      3,
      10
    ),
    fatal
  );
  assert.equal(fatalAttempts, 1);

  let exhaustedAttempts = 0;
  await assert.rejects(
    retryTransientOperation(
      async () => {
        exhaustedAttempts += 1;
        throw transient;
      },
      async () => {},
      3,
      10
    ),
    transient
  );
  assert.equal(exhaustedAttempts, 3);
});

test("only a temporarily unavailable DMG probe is verified a second time", async () => {
  const busy = new CliError("hdiutil: verify failed - Resource temporarily unavailable");
  const invalid = new CliError("hdiutil: verify failed - checksum mismatch");
  const calls: string[][] = [];
  await verifyDmgProbe("probe.dmg", async (command, args) => {
    calls.push([command, ...args]);
    if (calls.length === 1) throw busy;
    return Buffer.alloc(0);
  });
  assert.deepEqual(calls, Array(2).fill(["hdiutil", "verify", "probe.dmg"]));
  for (const error of [busy, invalid]) {
    let attempts = 0;
    await assert.rejects(verifyDmgProbe("probe.dmg", async () => {
      attempts++;
      throw error;
    }), error);
    assert.equal(attempts, error === busy ? 2 : 1);
  }
});
