/**
 * Governance executor: runs the operation (ci, review, build, release, deploy, task)
 * with manifest-based commands. Stateless; workflow provides inputs.
 */

import { appendLines, CliError, handleError, isMain, runCommand } from "./runtime-command.ts";

export type ExecutorInput = {
  repository: string;
  source_sha: string;
  operation: "ci" | "review" | "build" | "release" | "deploy" | "task";
  capability_requests?: string[];
  working_directory?: string;
};

export type ExecutorResult = {
  exit_code: number;
  stdout: string;
  stderr: string;
  duration_ms: number;
};

export async function executeOperation(input: ExecutorInput): Promise<ExecutorResult> {
  const start = Date.now();
  const { repository, source_sha, operation, working_directory } = input;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AW_TARGET_REPOSITORY: repository,
    AW_SOURCE_SHA: source_sha,
    AW_OPERATION: operation,
  };

  const command = ["--help"]; // Placeholder for actual execution logic
  try {
    const result = await runCommand("echo", command, {
      cwd: working_directory,
      env,
      timeoutMs: 30_000,
    });
    return {
      exit_code: 0,
      stdout: result.toString("utf8"),
      stderr: "",
      duration_ms: Date.now() - start,
    };
  } catch (error) {
    return {
      exit_code: 1,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
      duration_ms: Date.now() - start,
    };
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length < 6) {
    throw new CliError("Usage: governance-operation-engine.ts <repository> <source_sha> <operation> [capability...]", 64);
  }
  const [repository, source_sha, operation, ...capability_requests] = args;
  const input: ExecutorInput = {
    repository,
    source_sha,
    operation: operation as ExecutorInput["operation"],
    capability_requests,
  };
  const result = await executeOperation(input);
  await appendLines(process.env.GITHUB_OUTPUT, [
    `exit_code=${result.exit_code}`,
    `duration_ms=${result.duration_ms}`,
  ]);
  console.log(result.stdout);
  if (result.exit_code !== 0) {
    console.error(result.stderr);
    process.exit(result.exit_code);
  }
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}