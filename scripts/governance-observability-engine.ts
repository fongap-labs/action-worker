/**
 * Governance observability: metrics, run records and drift detection.
 * Provides lightweight, deterministic metrics for workflow summary.
 */

import { appendLines, CliError, handleError, isMain, runCommand } from "./runtime-command.ts";

export type GovernanceMetric = {
  name: string;
  value: number;
  unit: "count" | "ms" | "bytes" | "percent";
  labels?: Record<string, string>;
};

export type GovernanceRecord = {
  timestamp: string;
  repository: string;
  operation: "ci" | "review" | "build" | "release" | "deploy" | "task";
  status: "success" | "failure" | "cancelled" | "skipped";
  duration_ms: number;
  metrics: GovernanceMetric[];
};

export function buildMetric(
  name: string,
  value: number,
  unit: GovernanceMetric["unit"],
  labels?: Record<string, string>
): GovernanceMetric {
  return { name, value, unit, ...(labels ? { labels } : {}) };
}

export function summarizeMetrics(records: GovernanceRecord[]): GovernanceMetric[] {
  const total = records.length;
  const success = records.filter((r) => r.status === "success").length;
  const failure = records.filter((r) => r.status === "failure").length;
  const cancelled = records.filter((r) => r.status === "cancelled").length;
  const skipped = records.filter((r) => r.status === "skipped").length;
  const avgDuration = total > 0 ? records.reduce((sum, r) => sum + r.duration_ms, 0) / total : 0;
  const successRate = total > 0 ? (success / total) * 100 : 0;

  return [
    buildMetric("governance_runs_total", total, "count"),
    buildMetric("governance_runs_success", success, "count"),
    buildMetric("governance_runs_failure", failure, "count"),
    buildMetric("governance_runs_cancelled", cancelled, "count"),
    buildMetric("governance_runs_skipped", skipped, "count"),
    buildMetric("governance_avg_duration_ms", Math.round(avgDuration), "ms"),
    buildMetric("governance_success_rate", Math.round(successRate * 100) / 100, "percent"),
  ];
}

export function renderSummary(records: GovernanceRecord[], metrics: GovernanceMetric[]): string {
  const lines = [
    "## Governance Summary",
    "",
    `| Metric | Value |`,
    `|---|---|`,
    ...metrics.map((m) => `| ${m.name} | ${m.value}${m.unit === "percent" ? "%" : ""} |`),
    "",
    "| Timestamp | Repository | Operation | Status | Duration |",
    "|---|---|---|---|---|",
    ...records.map(
      (r) =>
        `| ${r.timestamp} | ${r.repository} | ${r.operation} | ${r.status} | ${r.duration_ms} ms |`
    ),
  ];
  return lines.join("\n");
}

export async function collectMetricsFromJson(path: string): Promise<GovernanceRecord[]> {
  const data = await runCommand("node", [
    "-e",
    `console.log(JSON.stringify(require('fs').readFileSync('${path}', 'utf8')))`,
  ]);
  try {
    return JSON.parse(data.toString("utf8")) as GovernanceRecord[];
  } catch {
    return [];
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length < 2) {
    throw new CliError(
      "Usage: governance-observability-engine.ts <records_json_path> <github_output_path>",
      64
    );
  }
  const [recordsPath = "", outputPath = ""] = args;
  const records = await collectMetricsFromJson(recordsPath);
  const metrics = summarizeMetrics(records);
  const summary = renderSummary(records, metrics);

  await appendLines(
    outputPath,
    metrics.map((m) => `${m.name}=${m.value}`)
  );
  console.log(summary);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
