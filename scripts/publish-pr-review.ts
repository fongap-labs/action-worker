import { readFile } from "node:fs/promises";
import {
  hasTrustedSuccessfulCiEvidence,
  latestCiStatus,
  trustedControlRunId,
} from "./ci-evidence.ts";
import { requireToken } from "./control-token.ts";
import {
  getGithubJson,
  getJsonArray,
  getJsonString,
  githubExists,
  isJsonRecord,
  runGithubCli,
} from "./github-api.ts";
import { loadGateContract, requiredGateContexts } from "./governance-gate-contract.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";

function isReviewComplete(value: unknown): boolean {
  if (
    !isJsonRecord(value) ||
    (value.comments !== undefined && !Array.isArray(value.comments))
  ) {
    return false;
  }
  const manifest = isJsonRecord(value.manifest) ? value.manifest : undefined;
  const terminal = manifest?.terminal_state;
  return terminal !== undefined
    ? terminal === "complete"
    : value.status === "complete" || value.status === "success";
}

const marker = "<!-- action-worker-pr-governance -->";
const gateContract = loadGateContract();
const gateContexts = requiredGateContexts(gateContract);
const mergeBlockedLabel = gateContract.advisory.merge_blocked_label;

export function requiresMergeBlockedLabel(status: string): boolean {
  return status !== "success";
}

export type MergeDisplayGate = {
  current: boolean;
  status: "success" | "failure";
};

// The label and comment are advisory and must follow the current PR head rather than a stale
// workflow's claimed verdict. The authoritative merge guard independently verifies each run.
export function evaluateMergeDisplayGate(
  pull: unknown,
  combinedStatus: unknown,
  expectedHeadSha: string,
  controlRepository: string,
  targetRepository: string
): MergeDisplayGate {
  const currentHead =
    isJsonRecord(pull) && isJsonRecord(pull.head) ? getJsonString(pull.head, "sha") : "";
  if (!/^[0-9a-f]{40}$/.test(expectedHeadSha) || currentHead !== expectedHeadSha) {
    return { current: false, status: "failure" };
  }

  const allGatesPassed = gateContexts.every((context) =>
    hasTrustedSuccessfulCiEvidence(
      combinedStatus,
      context,
      controlRepository,
      targetRepository,
      expectedHeadSha
    )
  );
  return { current: true, status: allGatesPassed ? "success" : "failure" };
}

/** Advisory diagnosis of the current head; cannot change the merge verdict. */
export function blockedGateDiagnostics(
  combinedStatus: unknown,
  controlRepository: string,
  targetRepository: string,
  targetSha: string
): string[] {
  const lines: string[] = [];
  for (const context of gateContexts) {
    if (
      hasTrustedSuccessfulCiEvidence(
        combinedStatus,
        context,
        controlRepository,
        targetRepository,
        targetSha
      )
    ) {
      continue;
    }
    const latest = latestCiStatus(combinedStatus, context);
    const reported = getJsonString(latest, "state");
    const state = ["success", "failure", "error", "pending"].includes(reported)
      ? reported
      : "not-reported";
    const url = getJsonString(latest, "target_url");
    const runId = trustedControlRunId(url, controlRepository);
    const link = runId === null ? "" : ` · [Inspect control run](${url})`;
    lines.push(`- \`${context}\`: reported \`${state}\`, not a verified passing gate${link}`);
  }
  return lines;
}

async function syncMergeBlockedLabel(
  repository: string,
  prNumber: string,
  status: string,
  token: string
): Promise<void> {
  const issueLabel = `repos/${repository}/issues/${prNumber}/labels/${mergeBlockedLabel}`;
  if (!requiresMergeBlockedLabel(status)) {
    if (await githubExists(issueLabel, token)) {
      await runGithubCli(["api", "--method", "DELETE", issueLabel], token);
    }
    return;
  }

  const repositoryLabel = `repos/${repository}/labels/${mergeBlockedLabel}`;
  if (!(await githubExists(repositoryLabel, token))) {
    await runGithubCli(
      [
        "api",
        "--method",
        "POST",
        `repos/${repository}/labels`,
        "-f",
        `name=${mergeBlockedLabel}`,
        "-f",
        "color=B60205",
        "-f",
        "description=Central merge gate is not yet successful",
      ],
      token
    );
  }
  if (!(await githubExists(issueLabel, token))) {
    await runGithubCli(
      [
        "api",
        "--method",
        "POST",
        `repos/${repository}/issues/${prNumber}/labels`,
        "-f",
        `labels[]=${mergeBlockedLabel}`,
      ],
      token
    );
  }
}

async function optionalJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

export function buildReview(
  status: string,
  runUrl: string,
  planValue: unknown,
  resultValue: unknown,
  isReviewQueued = false,
  deployGapHint = "",
  isReviewFinished = false,
  gateDiagnostics: readonly string[] = []
): string {
  const gate = status === "success" ? "PASS" : "FAIL";
  const lines = [
    marker,
    `## ${gateContract.branch_status_contexts.stable.pr_governance}`,
    "",
    `- Gate: **${gate}**`,
  ];
  if (requiresMergeBlockedLabel(status)) {
    lines.push(
      `- **DO NOT MERGE:** The current PR head is not authorized for merging. Wait until ${gateContexts.map((context) => `\`${context}\``).join(", ")} are all successful on the exact current commit. GitHub may still show the Merge button for private repositories without enforceable branch protection.`
    );
  }
  if (status === "failure" && gateDiagnostics.length > 0) {
    lines.push("### Deterministic gate diagnostics", "", ...gateDiagnostics);
    lines.push(
      "",
      "Use linked CI/Action Worker job annotations and logs to locate exact file and line references; AI Review cannot override the gate."
    );
  }
  lines.push("- AI Review role: advisory only; findings do not determine the gate.");
  if (isJsonRecord(planValue)) {
    const context = isJsonRecord(planValue.context) ? planValue.context : {};
    const triage = isJsonRecord(planValue.triage) ? planValue.triage : {};
    lines.push(`- Risk: \`${getJsonString(context, "risk") || "unknown"}\``);
    lines.push(
      `- Triage: \`${getJsonString(triage, "status") || "not-run"} / ${getJsonString(triage, "action") || "keep"}\``
    );
    lines.push(`- Review: \`${getJsonString(planValue, "review_agent") || "none"}\``);
    const model = getJsonString(planValue, "review_model");
    if (model) {
      lines.push(`- Model: \`${model}\``);
    }
  }
  if (isReviewComplete(resultValue) && isJsonRecord(resultValue)) {
    const comments = Array.isArray(resultValue.comments)
      ? resultValue.comments.filter(isJsonRecord)
      : [];
    const countSeverity = (severity: string): number =>
      comments.filter((item) => getJsonString(item, "severity").toLowerCase() === severity).length;
    lines.push(
      `- AI Review: **COMPLETE**`,
      `- Findings: ${comments.length} (critical ${countSeverity("critical")} · high ${countSeverity("high")} · medium ${countSeverity("medium")} · low ${countSeverity("low")})`
    );
    lines.push("");
    if (comments.length > 0) {
      lines.push("### Findings", "");
      for (const comment of comments.slice(0, 40)) {
        const severity = (getJsonString(comment, "severity") || "unknown").toUpperCase();
        const path = getJsonString(comment, "path") || "?";
        const line =
          typeof comment.start_line === "number"
            ? comment.start_line
            : typeof comment.end_line === "number"
              ? comment.end_line
              : 0;
        const category = getJsonString(comment, "category") || "other";
        const content = getJsonString(comment, "content")
          .replace(/[\r\n]+/g, " ")
          .slice(0, 600);
        lines.push(`- **${severity}** \`${path}:${line}\` [${category}] — ${content}`);
      }
      if (comments.length > 40) {
        lines.push(
          "",
          "_Only the first 40 findings are shown; see the Action Worker run for the complete result._"
        );
      }
    } else {
      lines.push("AI Review found no issues.");
    }
  } else if (isReviewQueued) {
    lines.push(
      "- AI Review: queued; this comment is updated when it finishes and it does not affect the merge gate."
    );
  } else if (isReviewFinished || (isJsonRecord(planValue) && planValue.review_required === true)) {
    lines.push(
      "- AI Review: **FAILED or incomplete**; no successful AI assessment is available. Check the linked review run. The merge gate is unaffected."
    );
  }
  if (deployGapHint?.trim()) {
    lines.push(deployGapHint.trim());
  }
  lines.push("", `[Action Worker run](${runUrl})`);
  return `${lines.join("\n")}\n`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length < 6 || args.length > 8) {
    throw new CliError(
      "Usage: publish-pr-review.ts <repository> <pr-number> <status> <run-url> <plan-file> <result-file> [queued] [deploy-gap-hint]",
      64
    );
  }
  const [
    repository = "",
    prNumber = "",
    rawStatus = "",
    runUrl = "",
    planPath = "",
    resultPath = "",
    reviewState = "",
    deployGapHint = "",
  ] = args;
  if (!["", "queued", "finished"].includes(reviewState)) {
    throw new CliError(`::error::Invalid AI Review state: ${reviewState}.`, 64);
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new CliError(`::error::Invalid repository: ${repository}.`, 64);
  }
  if (!/^[1-9][0-9]*$/.test(prNumber)) {
    throw new CliError(`::error::Invalid PR number: ${prNumber}.`, 64);
  }
  const token = requireToken("issue");
  const statusToken = requireToken("status");
  const controlToken = process.env.AW_CONTROL_TOKEN ?? "";
  const controlRepository = process.env.GITHUB_REPOSITORY ?? "";
  const expectedHeadSha = process.env.HEAD_SHA ?? "";
  if (!controlToken || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(controlRepository)) {
    throw new CliError(
      "::error::PR review publication requires issue and control credentials.",
      77
    );
  }
  if (!/^[0-9a-f]{40}$/.test(expectedHeadSha)) {
    throw new CliError("::error::PR review publication requires the exact head SHA.", 64);
  }

  const pull = await getGithubJson(`repos/${repository}/pulls/${prNumber}`, controlToken);
  const combinedStatus = await getGithubJson(
    `repos/${repository}/commits/${expectedHeadSha}/status`,
    statusToken
  );
  const gate = evaluateMergeDisplayGate(
    pull,
    combinedStatus,
    expectedHeadSha,
    controlRepository,
    repository
  );
  if (!gate.current) {
    console.log(
      `::notice::PR review publication skipped for a stale head: ${repository}#${prNumber}@${expectedHeadSha}.`
    );
    return;
  }
  const status = gate.status === "success" ? "success" : "failure";
  if (rawStatus === "success" && status !== "success") {
    console.warn(
      `::warning::PR review cannot claim success without current-head central gates: ${repository}#${prNumber}.`
    );
  }
  const body = buildReview(
    status,
    runUrl,
    await optionalJson(planPath),
    await optionalJson(resultPath),
    reviewState === "queued",
    deployGapHint,
    reviewState === "finished",
    status === "failure"
      ? blockedGateDiagnostics(combinedStatus, controlRepository, repository, expectedHeadSha)
      : []
  );
  // This label is a visible warning only. The verified commit statuses remain authoritative;
  // label API failures must never accidentally authorize a merge or conceal the gate comment.
  try {
    await syncMergeBlockedLabel(repository, prNumber, status, token);
  } catch (error) {
    console.warn(
      `::warning::Could not synchronize advisory ${mergeBlockedLabel} label for ${repository}#${prNumber}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const commentsText = await runGithubCli(
    [
      "api",
      "--paginate",
      "--slurp",
      `repos/${repository}/issues/${prNumber}/comments?per_page=100`,
    ],
    token
  );
  const pages = JSON.parse(commentsText) as unknown;
  const comments = Array.isArray(pages)
    ? pages.flatMap((page) => (Array.isArray(page) ? page : []))
    : getJsonArray(pages);
  const current = comments.find(
    (item) => isJsonRecord(item) && getJsonString(item, "body").includes(marker)
  );
  const commentId =
    isJsonRecord(current) && typeof current.id === "number" ? String(current.id) : "";
  // A passing gate with no requested AI review needs no comment. A queued or finished review
  // always publishes its outcome, including failure and zero findings.
  if (!commentId && status === "success" && reviewState === "") {
    console.log(`PR governance passed; no comment needed: ${repository}#${prNumber}`);
    return;
  }
  if (commentId) {
    await runGithubCli(
      [
        "api",
        "--method",
        "PATCH",
        `repos/${repository}/issues/comments/${commentId}`,
        "-f",
        `body=${body}`,
      ],
      token
    );
    console.log(`PR governance comment updated: ${repository}#${prNumber}`);
  } else {
    await runGithubCli(
      [
        "api",
        "--method",
        "POST",
        `repos/${repository}/issues/${prNumber}/comments`,
        "-f",
        `body=${body}`,
      ],
      token
    );
    console.log(`PR governance comment created: ${repository}#${prNumber}`);
  }
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
