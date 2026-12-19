import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";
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
    { platform: "linux", jobId: "linux-native-packages", excluded: [] as string[] },
    { platform: "windows", jobId: "windows-native-packages", excluded: [] as string[] },
    { platform: "macos", jobId: "apple-native-packages", excluded: ["universal"] },
  ];
  for (const { platform, jobId, excluded } of architectureMatrices) {
    const expectedArchitectures = new Set(
      rules
        .filter(
          (rule) =>
            rule.properties.platform.const === platform &&
            ["portable", "installer", "cli"].includes(rule.properties.type.const)
        )
        .flatMap((rule) => rule.properties.arch.enum)
        .filter((arch) => !excluded.includes(arch))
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
