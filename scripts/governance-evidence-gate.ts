/**
 * Governance evidence gate: verifies signed CI evidence for merge/release/deploy.
 * Reuses existing ci-evidence.ts and gate-contract.ts.
 */

import {
  hasVerifiedCiEvidence,
  type JsonReader,
  type VerifiedCiEvidenceOptions,
} from "./ci-evidence.ts";
import { statusAwareReader } from "./github-api.ts";
import { type GateContract, loadGateContract } from "./governance-gate-contract.ts";
import { CliError, handleError, isMain, runText } from "./runtime-command.ts";

export type GateInput = {
  repository: string;
  source_sha: string;
  target_branch: "main" | "dev" | "next";
  operation: "merge" | "release" | "deploy";
};

export type GateResult = {
  allowed: boolean;
  reason: string;
  evidence_run_id?: number;
};

export async function evaluateGate(
  _contract: GateContract,
  reader: JsonReader,
  input: GateInput
): Promise<GateResult> {
  const { repository, source_sha, target_branch, operation } = input;
  const options: VerifiedCiEvidenceOptions = {
    targetRepository: repository,
    targetSha: source_sha,
  };

  const response = await reader.get(`repos/${repository}/commits/${source_sha}/status`);
  const allowed = await hasVerifiedCiEvidence(reader, response, options);

  return {
    allowed,
    reason: allowed
      ? `Verified CI evidence for ${target_branch} ${operation} gate.`
      : `Missing or invalid CI evidence for ${target_branch} ${operation} gate.`,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length < 4) {
    throw new CliError(
      "Usage: governance-evidence-gate.ts <repository> <source_sha> <target_branch> <operation>",
      64
    );
  }
  const [repository = "", source_sha = "", target_branch = "", operation = ""] = args;

  const contract = loadGateContract();
  const controlToken = process.env.AW_CONTROL_TOKEN ?? "";
  const statusToken = process.env.AW_STATUS_API_TOKEN ?? "";
  if (!controlToken || !statusToken) {
    throw new CliError("AW_CONTROL_TOKEN and AW_STATUS_API_TOKEN are required.", 77);
  }

  const reader = statusAwareReader("https://api.github.com", controlToken, statusToken);

  const result = await evaluateGate(contract, reader, {
    repository,
    source_sha,
    target_branch: target_branch as "main" | "dev" | "next",
    operation: operation as GateInput["operation"],
  });

  await runText("echo", [JSON.stringify(result)]);
  if (!result.allowed) process.exit(1);
}

if (isMain(import.meta.url)) main().catch(handleError);
