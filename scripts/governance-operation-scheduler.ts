/**
 * Central scheduler: dispatch, concurrency, priority, deduplication.
 * Reuses execution-contract.ts manifest and verifies declared jobs.
 */

import { createHash } from "node:crypto";
import {
  type ExecutionJob,
  type ExecutionManifest,
  type ExecutionRequest,
  jobsForOperation,
  parseExecutionManifest,
  parseExecutionRequest,
} from "./execution-contract.ts";
import { appendLines, CliError, handleError, isMain, parseJson } from "./runtime-command.ts";

export type SchedulerInput = ExecutionRequest & { priority?: "low" | "normal" | "high" };

export type SchedulerOutput = {
  request_id: string;
  jobs: ExecutionJob[];
  concurrency_group: string;
  deduplication_key: string;
};

function identity(input: SchedulerInput): string {
  return `${input.repository}:${input.operation}:${input.source_sha}`;
}

export function buildSchedulerInput(input: SchedulerInput): SchedulerInput {
  return parseExecutionRequest({
    schema_version: "1",
    request_id: input.request_id,
    repository: input.repository,
    operation: input.operation,
    source_sha: input.source_sha,
  }) as SchedulerInput;
}

export function scheduleOperation(input: SchedulerInput, manifestValue: unknown): SchedulerOutput {
  const request = buildSchedulerInput(input);
  const manifest: ExecutionManifest = parseExecutionManifest(manifestValue);
  const jobs = jobsForOperation(manifest, request.operation);
  const key = createHash("sha256").update(identity(request)).digest("hex");
  return {
    request_id: request.request_id,
    jobs,
    concurrency_group: `governance-${key.slice(0, 32)}`,
    deduplication_key: key,
  };
}

async function main(): Promise<void> {
  const [requestJson = "", manifestJson = ""] = process.argv.slice(2);
  if (!requestJson || !manifestJson) {
    throw new CliError(
      "Usage: governance-operation-scheduler.ts <request-json> <execution-manifest-json>",
      64
    );
  }
  const output = scheduleOperation(
    buildSchedulerInput(parseJson(requestJson, "Execution Request is invalid.") as SchedulerInput),
    parseJson(manifestJson, "Execution Manifest is invalid.")
  );
  await appendLines(process.env.GITHUB_OUTPUT, [
    `request_id=${output.request_id}`,
    `jobs=${JSON.stringify(output.jobs)}`,
    `concurrency_group=${output.concurrency_group}`,
    `deduplication_key=${output.deduplication_key}`,
  ]);
  console.log(JSON.stringify(output));
}

if (isMain(import.meta.url)) main().catch(handleError);
