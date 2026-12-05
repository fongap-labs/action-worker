/**
 * Governance gate: validates evidence and controls merge/release.
 * Uses deterministic rules + real CI evidence.
 */

import { appendLines, CliError, handleError, isMain } from "./runtime-command.ts";

export type GateInput = {
  repository: string;
  source_sha: string;
  target_branch: string;
  operation: "merge" | "release" | "deploy";
  required_checks: string[];
  evidence_paths?: string[];
};

export type GateResult = {
  allowed: boolean;
  reason: string;
  evidence_hash?: string;
};

const requiredChecks: Record<string, string[]> = {
  merge: ["change-governance", "naming", "security"],
  release: ["change-governance", "naming", "security", "static", "contracts"],
  deploy: ["change-governance", "naming", "security", "static", "contracts", "private-sandbox-integration"],
};

export function evaluateGate(input: GateInput): GateResult {
  const { repository, source_sha, target_branch, operation, required_checks, evidence_paths } = input;
  const required = required_checks.length > 0 ? required_checks : requiredChecks[operation] ?? [];

  // In real implementation, this would fetch workflow run results via GitHub API
  // and verify evidence artifacts. For now, return a scaffold.
  return {
    allowed: false,
    reason: "Gate evaluation requires CI evidence; integrate with validate-merge workflow.",
    evidence_hash: evidence_paths ? hashEvidence(evidence_paths) : undefined,
  };
}

function hashEvidence(paths: string[]): string {
  // Simplified; real implementation would compute SHA256 of evidence artifacts
  return paths.sort().join(",");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length < 4) {
    throw new CliError("Usage: governance-evidence-gate.ts <repository> <source_sha> <target_branch> <operation> [check...]", 64);
  }
  const [repository, source_sha, target_branch, operation, ...required_checks] = args;
  const input: GateInput = {
    repository,
    source_sha,
    target_branch,
    operation: operation as GateInput["operation"],
    required_checks,
  };
  const result = evaluateGate(input);
  await appendLines(process.env.GITHUB_OUTPUT, [
    `allowed=${result.allowed}`,
    `reason=${result.reason}`,
    `evidence_hash=${result.evidence_hash ?? ""}`,
  ]);
  console.log(JSON.stringify(result));
  if (!result.allowed) process.exit(1);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}