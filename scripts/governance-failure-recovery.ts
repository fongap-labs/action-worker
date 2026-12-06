/**
 * Governance recovery: failure diagnosis, targeted repair, state restoration.
 * Stateless utilities for workflow integration.
 */

import { appendLines, CliError, handleError, isMain, runCommand } from "./runtime-command.ts";

export type FailureFingerprint = {
  workflow: string;
  job: string;
  step: string;
  error_signature: string;
  occurrence_count: number;
};

export type RepairAction = {
  type: "retry" | "skip" | "fix_dependency" | "fix_permission" | "reset_state";
  target: string;
  command?: string[];
  description: string;
};

export type RecoveryPlan = {
  fingerprint: FailureFingerprint;
  actions: RepairAction[];
  max_retries: number;
  backoff_base_ms: number;
};

const knownPatterns: Array<{ pattern: RegExp; action: RepairAction }> = [
  {
    pattern: /npm ERR! code E404/,
    action: {
      type: "fix_dependency",
      target: "package-lock.json",
      description: "Missing dependency in lockfile",
    },
  },
  {
    pattern: /Permission denied/,
    action: { type: "fix_permission", target: "workflow", description: "Insufficient token scope" },
  },
  {
    pattern: /timeout/i,
    action: { type: "retry", target: "job", description: "Transient timeout" },
  },
  {
    pattern: /ENOENT/,
    action: { type: "fix_dependency", target: "path", description: "Missing file or directory" },
  },
];

export function analyzeFailure(log: string): FailureFingerprint {
  const lines = log.split("\n");
  const errorLines = lines.filter((l) => /error|fail|exception/i.test(l));
  const error_signature = errorLines.slice(0, 5).join(" | ").substring(0, 512);
  return {
    workflow: "",
    job: "",
    step: "",
    error_signature,
    occurrence_count: 1,
  };
}

export function diagnoseFailure(fingerprint: FailureFingerprint): RepairAction[] {
  for (const { pattern, action } of knownPatterns) {
    if (pattern.test(fingerprint.error_signature)) {
      return [action];
    }
  }
  return [{ type: "retry", target: "job", description: "Unknown failure; retry with backoff" }];
}

export function buildRecoveryPlan(fingerprint: FailureFingerprint): RecoveryPlan {
  const actions = diagnoseFailure(fingerprint);
  return {
    fingerprint,
    actions,
    max_retries: 3,
    backoff_base_ms: 30_000,
  };
}

export async function executeRecovery(plan: RecoveryPlan): Promise<boolean> {
  for (const action of plan.actions) {
    switch (action.type) {
      case "retry":
        console.log(`Retrying ${action.target}: ${action.description}`);
        break;
      case "fix_dependency":
        if (action.command) {
          console.log(`Fixing dependency: ${action.command.join(" ")}`);
          try {
            const [command = "", ...commandArgs] = action.command;
            await runCommand(command, commandArgs);
          } catch {
            return false;
          }
        }
        break;
      case "fix_permission":
        console.log(`Permission fix needed: ${action.target}`);
        break;
      case "reset_state":
        console.log(`Resetting state for ${action.target}`);
        break;
      case "skip":
        console.log(`Skipping ${action.target}: ${action.description}`);
        break;
    }
  }
  return true;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length < 1) {
    throw new CliError(
      "Usage: governance-failure-recovery.ts <log_file> | --plan <fingerprint_json>",
      64
    );
  }
  if (args[0] === "--plan") {
    const fingerprint = JSON.parse(args[1] ?? "{}");
    const plan = buildRecoveryPlan(fingerprint);
    await appendLines(process.env.GITHUB_OUTPUT, [`plan=${JSON.stringify(plan)}`]);
    console.log(JSON.stringify(plan));
    return;
  }
  const log = await runCommand("cat", [args[0] ?? ""]);
  const fingerprint = analyzeFailure(log.toString("utf8"));
  const plan = buildRecoveryPlan(fingerprint);
  const success = await executeRecovery(plan);
  if (!success) process.exit(1);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
