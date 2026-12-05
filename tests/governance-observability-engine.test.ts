import assert from "node:assert";
import { describe, test } from "node:test";
import {
  buildMetric,
  type GovernanceRecord,
  renderSummary,
  summarizeMetrics,
} from "../scripts/governance-observability-engine.ts";

describe("Governance Observability Engine", () => {
  test("summarizeMetrics aggregates counts and rates", () => {
    const records: GovernanceRecord[] = [
      {
        timestamp: "2026-01-01T00:00:00Z",
        repository: "o/a",
        operation: "ci",
        status: "success",
        duration_ms: 100,
        metrics: [],
      },
      {
        timestamp: "2026-01-01T00:01:00Z",
        repository: "o/a",
        operation: "ci",
        status: "failure",
        duration_ms: 200,
        metrics: [],
      },
      {
        timestamp: "2026-01-01T00:02:00Z",
        repository: "o/b",
        operation: "build",
        status: "success",
        duration_ms: 300,
        metrics: [],
      },
    ];
    const metrics = summarizeMetrics(records);
    assert.strictEqual(metrics.find((m) => m.name === "governance_runs_total")?.value, 3);
    assert.strictEqual(metrics.find((m) => m.name === "governance_runs_success")?.value, 2);
    assert.strictEqual(metrics.find((m) => m.name === "governance_runs_failure")?.value, 1);
    assert.strictEqual(metrics.find((m) => m.name === "governance_avg_duration_ms")?.value, 200);
    assert.strictEqual(metrics.find((m) => m.name === "governance_success_rate")?.value, 66.67);
  });

  test("renderSummary includes metrics table", () => {
    const metrics = [buildMetric("test_metric", 42, "count")];
    const summary = renderSummary([], metrics);
    assert.ok(summary.includes("| test_metric | 42 |"));
    assert.ok(summary.includes("Governance Summary"));
  });
});
