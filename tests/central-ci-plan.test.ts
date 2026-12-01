import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveCentralCiPlan } from "../scripts/central-ci-plan.ts";

function context(
  overrides: Partial<{
    changed_files: string[];
    change_areas: string[];
    declared_impacts: string[];
    risk: "low" | "medium" | "high";
  }> = {}
) {
  return {
    changed_files: ["README.md"],
    change_areas: ["documentation"],
    declared_impacts: [],
    risk: "low" as const,
    ...overrides,
  };
}

test("documentation-only changes retain security CI but skip full platform suites", () => {
  const plan = resolveCentralCiPlan(context(), true, false);
  assert.equal(plan.tier, "fast");
  assert.equal(plan.full_ci_required, false);
  assert.equal(plan.run_linux, false);
  assert.equal(plan.run_windows, false);
  assert.equal(plan.reason, "documentation-or-static-assets-only");
});

test("image and font-only changes use the fast tier", () => {
  const plan = resolveCentralCiPlan(
    context({
      changed_files: ["assets/logo.png", "assets/brand.woff2"],
      change_areas: ["static-assets"],
    }),
    true,
    false
  );
  assert.equal(plan.full_ci_required, false);
  assert.equal(plan.run_linux, false);
  assert.equal(plan.run_windows, false);
});

test("mixed documentation and source changes require complete validation", () => {
  const plan = resolveCentralCiPlan(
    context({
      changed_files: ["README.md", "src/index.ts"],
      change_areas: ["documentation", "source"],
      risk: "medium",
    }),
    true,
    false
  );
  assert.equal(plan.tier, "full");
  assert.equal(plan.full_ci_required, true);
  assert.equal(plan.run_linux, true);
  assert.equal(plan.run_windows, true);
});

test("workflow, policy, test, dependency and security changes fail closed to full CI", () => {
  for (const area of [
    "workflow",
    "policy",
    "script",
    "test",
    "dependency",
    "source",
    "container",
    "security",
  ]) {
    const plan = resolveCentralCiPlan(
      context({
        changed_files: ["change-" + area],
        change_areas: [area],
        risk: "medium",
      }),
      true,
      false
    );
    assert.equal(plan.full_ci_required, true, area);
    assert.equal(plan.run_linux, true, area);
    assert.equal(plan.run_windows, true, area);
  }
});

test("declared impacts and elevated risk always require full CI", () => {
  const impact = resolveCentralCiPlan(
    context({ declared_impacts: ["security"], change_areas: ["documentation"], risk: "high" }),
    true,
    false
  );
  const risk = resolveCentralCiPlan(
    context({ change_areas: ["documentation"], risk: "medium" }),
    true,
    false
  );
  assert.equal(impact.full_ci_required, true);
  assert.equal(risk.full_ci_required, true);
});

test("empty or unclassified diffs fail closed to full CI", () => {
  const plan = resolveCentralCiPlan(
    context({ changed_files: [], change_areas: [], risk: "low" }),
    false,
    false
  );
  assert.equal(plan.full_ci_required, true);
  assert.equal(plan.run_linux, true);
  assert.equal(plan.run_windows, false);
});

test("controller self-validation always uses the full tier", () => {
  const plan = resolveCentralCiPlan(context(), false, true);
  assert.equal(plan.full_ci_required, true);
  assert.equal(plan.run_linux, true);
  assert.equal(plan.run_windows, false);
  assert.equal(plan.reason, "controller-self-validation");
});
