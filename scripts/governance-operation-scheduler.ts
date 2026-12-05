/**
 * Central scheduler: dispatch, concurrency, priority, deduplication.
 * Stateless; designed for use from workflows via typed inputs/outputs.
 */

import { appendLines, CliError, handleError, isMain } from "./runtime-command.ts";

export type SchedulerInput = {
  request_id: string;
  repository: string;
  operation: "ci" | "review" | "build" | "release" | "deploy" | "task";
  priority?: "low" | "normal" | "high";
  capability_requests?: string[];
  source_sha: string;
};

export type ScheduledJob = {
  id: string;
  runner_profile: string;
  command: string[];
  timeout_minutes: number;
  depends_on?: string[];
  capability_requests: string[];
  matrix?: Record<string, string[]>;
  environment?: string;
};

export type SchedulerOutput = {
  request_id: string;
  jobs: ScheduledJob[];
  concurrency_group: string;
  deduplication_key: string;
};

const runnerProfiles: Record<string, string> = {
  ci: "ubuntu-24.04",
  review: "ubuntu-24.04",
  build: "ubuntu-24.04",
  release: "ubuntu-24.04",
  deploy: "ubuntu-24.04",
  task: "ubuntu-24.04",
};

const defaultTimeouts: Record<string, number> = {
  ci: 30,
  review: 15,
  build: 45,
  release: 60,
  deploy: 60,
  task: 30,
};

export function buildSchedulerInput(input: SchedulerInput): SchedulerInput {
  return {
    request_id: input.request_id,
    repository: input.repository,
    operation: input.operation,
    priority: input.priority ?? "normal",
    capability_requests: input.capability_requests ?? [],
    source_sha: input.source_sha,
  };
}

export function scheduleOperation(input: SchedulerInput): SchedulerOutput {
  const { request_id, repository, operation, priority, capability_requests, source_sha } = input;

  const runner_profile = runnerProfiles[operation] ?? "ubuntu-24.04";
  const timeout_minutes = defaultTimeouts[operation] ?? 30;

  const job: ScheduledJob = {
    id: `${operation}-${request_id}`,
    runner_profile,
    command: buildCommand(operation, repository, source_sha),
    timeout_minutes,
    capability_requests,
    environment: operation === "deploy" || operation === "release" ? "production" : undefined,
  };

  const concurrency_group = `governance-${repository}-${operation}`;
  const deduplication_key = `${repository}-${operation}-${source_sha}`;

  return {
    request_id,
    jobs: [job],
    concurrency_group,
    deduplication_key,
  };
}

function buildCommand(operation: string, repository: string, source_sha: string): string[] {
  const base = ["node", "scripts/governance-operation-engine.ts"];
  switch (operation) {
    case "ci":
      return [...base, "ci", "--repository", repository, "--sha", source_sha];
    case "review":
      return [...base, "review", "--repository", repository, "--sha", source_sha];
    case "build":
      return [...base, "build", "--repository", repository, "--sha", source_sha];
    case "release":
      return [...base, "release", "--repository", repository, "--sha", source_sha];
    case "deploy":
      return [...base, "deploy", "--repository", repository, "--sha", source_sha];
    case "task":
      return [...base, "task", "--repository", repository, "--sha", source_sha];
    default:
      return [...base, "run", "--operation", operation, "--repository", repository, "--sha", source_sha];
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length < 5) {
    throw new CliError("Usage: governance-operation-scheduler.ts <request_id> <repository> <operation> <source_sha> [priority] [capability...]", 64);
  }
  const [request_id, repository, operation, source_sha, ...rest] = args;
  const priority = rest[0] === "low" || rest[0] === "normal" || rest[0] === "high" ? rest.shift() : "normal";
  const capability_requests = rest;

  const input = buildSchedulerInput({ request_id, repository, operation: operation as SchedulerInput["operation"], priority: priority as SchedulerInput["priority"], capability_requests, source_sha });
  const output = scheduleOperation(input);

  await appendLines(process.env.GITHUB_OUTPUT, [
    `request_id=${output.request_id}`,
    `jobs=${JSON.stringify(output.jobs)}`,
    `concurrency_group=${output.concurrency_group}`,
    `deduplication_key=${output.deduplication_key}`,
  ]);
  console.log(JSON.stringify(output));
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}