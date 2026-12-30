import { spawnSync } from "node:child_process";
import { CliError, handleError, isMain } from "./runtime-command.ts";

export type PreflightMode = "quick" | "full";
export type PreflightStep = { command: string; args: string[] };

export function preflightSteps(mode: PreflightMode): PreflightStep[] {
  if (mode === "quick") {
    return [
      { command: "npm", args: ["run", "typecheck"] },
      { command: "npm", args: ["run", "lint"] },
      {
        command: "node",
        args: [
          "--test",
          "tests/workflow-environments.test.ts",
          "tests/release-build-manifest.test.ts",
          "tests/release-attestation.test.ts",
        ],
      },
    ];
  }
  return [
    { command: "npm", args: ["run", "check"] },
  ];
}

function runStep(step: PreflightStep): void {
  const command =
    process.platform === "win32" && step.command === "python3" ? "python" : step.command;
  console.log(`[preflight] ${command} ${step.args.join(" ")}`);
  const result = spawnSync(command, step.args, {
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.error) {
    throw new Error(`Unable to run ${command}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

const usage = "Usage: npm run preflight [-- [quick|full] [--dry-run]]";

function main(): void {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(
      usage + "\n" +
        "quick: typecheck, lint and focused environment/release contracts\n" +
        "full:  all local typecheck/lint/tests\n" +
        "--dry-run: print the JSON command plan without running checks\n" +
        "Example: npm --silent run preflight -- full --dry-run\n" +
        "Neither mode replaces remote security, GitHub permission, runner isolation or merge checks."
    );
    return;
  }
  let mode: PreflightMode | undefined;
  let dryRun = false;
  for (const arg of args) {
    if ((arg === "quick" || arg === "full") && mode === undefined) {
      mode = arg;
    } else if (arg === "--dry-run" && !dryRun) {
      dryRun = true;
    } else {
      throw new CliError(`Invalid or repeated preflight argument. ${usage}`, 64);
    }
  }
  mode ??= "quick";
  const steps = preflightSteps(mode);
  if (dryRun) {
    console.log(JSON.stringify({ schema_version: 1, mode, dry_run: true, steps }));
    return;
  }
  for (const step of steps) runStep(step);
  console.log("[preflight] Local checks passed; GitHub validate-merge remains authoritative.");
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    handleError(error);
  }
}
