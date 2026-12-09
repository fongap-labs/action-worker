import { readFile, writeFile } from "node:fs/promises";
import {
  getJsonArray,
  getJsonNumber,
  getJsonString,
  isJsonRecord,
  runGithubCli,
} from "./github-api.ts";
import {
  appendLines,
  CliError,
  handleError,
  isMain,
  runCommand,
  runText,
} from "./runtime-command.ts";

function sleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function requireEnv(name: string): string {
  const value = process.env[name] ?? "";
  if (!value) {
    throw new CliError(`::error::${name} is required.`);
  }
  return value;
}

export function metricIncrementForWorkflow(
  workflow: string,
  hasReview = false
): Record<string, number> {
  if (workflow === "自动 · 任务分发") {
    return { dispatch: 1, pr_governance: 0, ai_review: 0, release_governance: 0 };
  }
  if (workflow === "自动 · PR 分发") {
    return { dispatch: 0, pr_governance: 1, ai_review: hasReview ? 1 : 0, release_governance: 0 };
  }
  if (workflow === "自动 · 发布分发") {
    return { dispatch: 0, pr_governance: 0, ai_review: 0, release_governance: 1 };
  }
  throw new CliError(`::error::Unsupported workflow_run source: ${workflow}`, 65);
}

export function metricsPullRequestBody(metrics: {
  dispatch: string;
  prGovernance: string;
  aiReview: string;
  gate: string;
  releaseGovernance: string;
}): string {
  return [
    "已核验并汇总本次工作指标。",
    "",
    `- 任务分发：${metrics.dispatch}`,
    `- PR 治理：${metrics.prGovernance}`,
    `- AI 审查：${metrics.aiReview}`,
    `- 门禁：${metrics.gate}`,
    `- 发布治理：${metrics.releaseGovernance}`,
  ].join("\n");
}

export function updateMetricsChangelog(content: string, timestamp: string): string {
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(timestamp) ||
    !Number.isFinite(Date.parse(timestamp)) ||
    new Date(timestamp).toISOString() !== timestamp
  ) {
    throw new CliError("::error::Metrics changelog timestamp must use ISO 8601 UTC format.", 65);
  }
  const lines = content.split(/\r?\n/);
  const start = lines.indexOf("## [Unreleased]");
  if (start === -1) {
    throw new CliError("::error::CHANGELOG must contain ## [Unreleased].", 65);
  }
  let end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  if (end === -1) end = lines.length;
  const entry = `- 维护: 更新工作指标数据（${timestamp}）。`;
  if (lines.slice(start + 1, end).includes(entry)) return content;
  let insertion = end;
  while (insertion > start + 1 && lines[insertion - 1]?.trim() === "") insertion -= 1;
  if (insertion === start + 1) {
    lines.splice(start + 1, end - start - 1, "", entry, "");
  } else {
    lines.splice(insertion, end - insertion, entry, "");
  }
  return lines.join("\n");
}

async function prepareIncrement(): Promise<void> {
  const eventName = process.env.EVENT_NAME ?? "";
  if (eventName !== "workflow_run") {
    await appendLines(process.env.GITHUB_OUTPUT, ["json="]);
    return;
  }
  const workflow = process.env.SOURCE_WORKFLOW ?? "";
  let hasReview = false;
  if (workflow === "自动 · PR 分发") {
    const token = requireEnv("GH_TOKEN");
    const repository = requireEnv("GITHUB_REPOSITORY");
    const runId = requireEnv("SOURCE_RUN_ID");
    const text = await runGithubCli(
      ["api", `repos/${repository}/actions/runs/${runId}/jobs?per_page=100`],
      token
    );
    const response = JSON.parse(text) as unknown;
    hasReview = getJsonArray(response, "jobs").some((job) => {
      const steps = isJsonRecord(job) && Array.isArray(job.steps) ? job.steps : [];
      return steps.some(
        (step) =>
          isJsonRecord(step) &&
          getJsonString(step, "name") === "Run AI review" &&
          getJsonString(step, "conclusion") === "success"
      );
    });
  }
  const increment = metricIncrementForWorkflow(workflow, hasReview);
  await appendLines(process.env.GITHUB_OUTPUT, [`json=${JSON.stringify(increment)}`]);
}

async function detectChanges(): Promise<void> {
  const status = await runText("git", ["status", "--porcelain", "--", "README.md"]);
  await appendLines(process.env.GITHUB_OUTPUT, [`changed=${status ? "true" : "false"}`]);
}

async function createBranch(): Promise<void> {
  const branch = requireEnv("BRANCH");
  const pushToken = process.env.GIT_PUSH_TOKEN;
  await runCommand("git", ["config", "user.name", "fongap"]);
  await runCommand("git", ["config", "user.email", "26006683+fongap@users.noreply.github.com"]);
  await runCommand("git", ["checkout", "-b", branch]);
  const changelog = await readFile("CHANGELOG.md", "utf8");
  const timestamp = new Date().toISOString();
  await writeFile("CHANGELOG.md", updateMetricsChangelog(changelog, timestamp), "utf8");
  await runCommand("git", ["add", "README.md", "CHANGELOG.md"]);
  await runCommand("git", [
    "commit",
    "-m",
    "chore: update work metrics",
    "-m",
    "根据已核验的中央成功运行记录更新工作指标，保留普通变更记录及合并门禁。",
  ]);
  await runCommand("git", ["fetch", "origin", "main"]);
  await runCommand("git", ["rebase", "origin/main"]);
  await runCommand("git", ["push", "origin", branch], { env: gitPushEnv(pushToken) });
  const sha = await runText("git", ["rev-parse", "HEAD"]);
  await appendLines(process.env.GITHUB_OUTPUT, [`name=${branch}`, `sha=${sha}`]);
}

// The push credential passes through the process environment of this single
// git invocation, never into .git/config: the workflow checks out with
// persist-credentials: false, so no token sits on disk for the rest of the
// job, and each push injects the header for its own process only.
function gitPushEnv(token: string | undefined): NodeJS.ProcessEnv | undefined {
  if (!token) {
    return undefined;
  }
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    ...process.env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}

async function createPull(): Promise<void> {
  const token = requireEnv("GH_TOKEN");
  const repository = requireEnv("GITHUB_REPOSITORY");
  const branch = requireEnv("BRANCH");
  const body = metricsPullRequestBody({
    dispatch: process.env.DISPATCH ?? "0",
    prGovernance: process.env.PR_GOVERNANCE ?? "0",
    aiReview: process.env.AI_REVIEW ?? "0",
    gate: process.env.GATE ?? "0",
    releaseGovernance: process.env.RELEASE_GOVERNANCE ?? "0",
  });
  const text = await runGithubCli(
    [
      "api",
      "--method",
      "POST",
      `repos/${repository}/pulls`,
      "-f",
      "base=main",
      "-f",
      `head=${branch}`,
      "-f",
      "title=chore(metrics): update work metrics",
      "-f",
      `body=${body}`,
    ],
    token
  );
  const pull = JSON.parse(text) as unknown;
  if (!isJsonRecord(pull) || !getJsonString(pull, "html_url") || !getJsonNumber(pull, "number")) {
    throw new CliError("::error::GitHub returned an invalid metrics pull request.");
  }
  await appendLines(process.env.GITHUB_OUTPUT, [
    `url=${getJsonString(pull, "html_url")}`,
    `number=${getJsonNumber(pull, "number")}`,
  ]);
}

async function cleanupMetricsUpdate(): Promise<void> {
  const token = requireEnv("GH_TOKEN");
  const repository = requireEnv("GITHUB_REPOSITORY");
  const branch = requireEnv("BRANCH");
  const prNumber = process.env.PR_NUMBER ?? "";

  if (prNumber) {
    try {
      await runGithubCli(
        ["api", "--method", "PATCH", `repos/${repository}/pulls/${prNumber}`, "-f", "state=closed"],
        token
      );
    } catch (error) {
      console.error(
        `::warning::Failed to close metrics pull request: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  try {
    await runGithubCli(
      ["api", "--method", "DELETE", `repos/${repository}/git/refs/heads/${branch}`],
      token
    );
  } catch (error) {
    console.error(
      `::warning::Failed to clean metrics branch: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

async function runMetricsCi(): Promise<void> {
  const token = requireEnv("GH_TOKEN");
  const branch = requireEnv("BRANCH");
  const headSha = requireEnv("HEAD_SHA");
  const prNumber = requireEnv("PR_NUMBER");
  const repository = requireEnv("GITHUB_REPOSITORY");
  let runId = 0;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const text = await runGithubCli(
      [
        "run",
        "list",
        "--workflow",
        "validate-ci.yml",
        "--branch",
        branch,
        "--event",
        "pull_request",
        "--limit",
        "10",
        "--json",
        "databaseId,headSha",
      ],
      token
    );
    const runs = JSON.parse(text) as unknown;
    const matched = Array.isArray(runs)
      ? runs.find((run) => isJsonRecord(run) && getJsonString(run, "headSha") === headSha)
      : undefined;
    runId = isJsonRecord(matched) ? getJsonNumber(matched, "databaseId") : 0;
    if (runId) {
      break;
    }
    await sleep(2000);
  }
  if (!runId) {
    throw new CliError("::error::No pull-request CI run was found for the metrics branch.");
  }
  await runGithubCli(["run", "watch", String(runId), "--exit-status"], token);
  // validate-ci owns the merge after its full deterministic gate succeeds.
  // Never issue another merge request from metrics; reconcile the exact PR head.
  const raw = await runGithubCli(["api", `repos/${repository}/pulls/${prNumber}`], token);
  const pull = JSON.parse(raw) as unknown;
  const head = isJsonRecord(pull) && isJsonRecord(pull.head) ? pull.head : null;
  const base = isJsonRecord(pull) && isJsonRecord(pull.base) ? pull.base : null;
  if (
    !isJsonRecord(pull) ||
    pull.merged !== true ||
    !head ||
    getJsonString(head, "sha") !== headSha ||
    !base ||
    getJsonString(base, "ref") !== "main" ||
    !/^[0-9a-f]{40}$/.test(getJsonString(pull, "merge_commit_sha"))
  ) {
    throw new CliError(
      "::error::Metrics PR was not automatically merged from its verified CI head."
    );
  }
  await appendLines(process.env.GITHUB_OUTPUT, [`run_id=${runId}`]);
}

async function sweepMetricsBranches(): Promise<void> {
  const token = requireEnv("GH_TOKEN");
  const repository = requireEnv("GITHUB_REPOSITORY");
  const currentBranch = process.env.BRANCH ?? "";

  const refsRaw = await runGithubCli(
    ["api", `repos/${repository}/git/matching-refs/heads/metrics/`, "--paginate"],
    token
  );
  const refs = JSON.parse(refsRaw) as Array<{ ref?: string }>;

  const openPullsRaw = await runGithubCli(
    [
      "api",
      "--method",
      "GET",
      `repos/${repository}/pulls`,
      "-f",
      "state=open",
      "-f",
      "per_page=100",
      "--paginate",
    ],
    token
  );
  const openPulls = JSON.parse(openPullsRaw) as Array<{ head?: { ref?: string } }>;
  const openBranches = new Set(openPulls.map((pull) => pull.head?.ref ?? "").filter(Boolean));

  let deleted = 0;
  for (const entry of refs) {
    const fullRef = entry.ref ?? "";
    const branch = fullRef.replace(/^refs\/heads\//, "");
    if (!branch.startsWith("metrics/") || branch === currentBranch || openBranches.has(branch))
      continue;
    await runGithubCli(
      ["api", "--method", "DELETE", `repos/${repository}/git/refs/heads/${branch}`],
      token
    );
    deleted += 1;
  }

  console.log(`Stale metrics branches deleted: ${deleted}`);
}

async function main(): Promise<void> {
  switch (process.argv[2]) {
    case "increment":
      await prepareIncrement();
      break;
    case "changes":
      await detectChanges();
      break;
    case "branch":
      await createBranch();
      break;
    case "pull":
      await createPull();
      break;
    case "cleanup":
      await cleanupMetricsUpdate();
      break;
    case "sweep":
      await sweepMetricsBranches();
      break;
    case "ci":
      await runMetricsCi();
      break;
    default:
      throw new CliError(
        "Usage: manage-work-metrics.ts <increment|changes|branch|pull|cleanup|sweep|ci>",
        64
      );
  }
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
