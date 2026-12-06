import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type ExecutionJob,
  jobsForOperation,
  parseExecutionManifest,
} from "./execution-contract.ts";
import { CliError, handleError, isMain, runCommand } from "./runtime-command.ts";

export type ExecutorInput = {
  repository: string;
  source_sha: string;
  operation: "ci" | "review" | "build" | "release" | "deploy" | "task";
  job: ExecutionJob;
  working_directory: string;
};

export type ExecutorResult = {
  exit_code: number;
  stdout: string;
  stderr: string;
  duration_ms: number;
};

export async function executeOperation(input: ExecutorInput): Promise<ExecutorResult> {
  const start = Date.now();
  const [command = "", ...args] = input.job.command;
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.repository) ||
    !/^[0-9a-f]{40}$/.test(input.source_sha) ||
    !command ||
    !input.working_directory
  ) {
    throw new CliError("Governance execution input is invalid.", 64);
  }
  try {
    const output = await runCommand(command, args, {
      cwd: resolve(input.working_directory),
      env: {
        ...process.env,
        AW_TARGET_REPOSITORY: input.repository,
        AW_SOURCE_SHA: input.source_sha,
        AW_OPERATION: input.operation,
      },
      timeoutMs: input.job.timeout_minutes * 60_000,
    });
    return {
      exit_code: 0,
      stdout: output.toString("utf8"),
      stderr: "",
      duration_ms: Date.now() - start,
    };
  } catch (error) {
    return {
      exit_code: error instanceof CliError ? error.exitCode : 1,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
      duration_ms: Date.now() - start,
    };
  }
}

async function main(): Promise<void> {
  const [
    repository = "",
    sourceSha = "",
    operation = "",
    jobId = "",
    root = "",
    manifestPath = "",
  ] = process.argv.slice(2);
  if (!repository || !sourceSha || !operation || !jobId || !root || !manifestPath) {
    throw new CliError(
      "Usage: governance-operation-engine.ts <repository> <source-sha> <operation> <job-id> <root> <manifest>",
      64
    );
  }
  const manifest = parseExecutionManifest(JSON.parse(await readFile(manifestPath, "utf8")));
  const job = jobsForOperation(manifest, operation as ExecutorInput["operation"]).find(
    (candidate) => candidate.id === jobId
  );
  if (!job) throw new CliError(`Execution job is not declared: ${jobId}.`, 64);
  const result = await executeOperation({
    repository,
    source_sha: sourceSha,
    operation: operation as ExecutorInput["operation"],
    job,
    working_directory: root,
  });
  process.stdout.write(result.stdout);
  if (result.exit_code !== 0) {
    process.stderr.write(`${result.stderr}\n`);
    process.exitCode = result.exit_code;
  }
}

if (isMain(import.meta.url)) main().catch(handleError);
