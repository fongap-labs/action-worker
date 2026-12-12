import { writeFileSync } from "node:fs";
import { detectContext, listChangeSet } from "./detect-pr-context.ts";
import { readSharedChangeSet, sharedChangeSetFromEntries } from "./prepare-change-set.ts";
import { appendLines, CliError, handleError, isMain } from "./runtime-command.ts";

const shaPattern = /^[0-9a-f]{40}$/;

type Context = {
  changed_files: string[];
  change_areas: string[];
  declared_impacts: string[];
  risk: "low" | "medium" | "high";
};

export type CentralCiPlan = {
  tier: "fast" | "full";
  full_ci_required: boolean;
  run_linux: boolean;
  run_windows: boolean;
  change_areas: string[];
  reason:
    | "documentation-or-static-assets-only"
    | "full-validation-required"
    | "forced-full-validation";
};

export function resolveCentralCiPlan(
  context: Context,
  hasWindows: boolean,
  shouldForceFullValidation: boolean
): CentralCiPlan {
  if (typeof hasWindows !== "boolean" || typeof shouldForceFullValidation !== "boolean") {
    throw new CliError("Central CI capability flags must be booleans.", 65);
  }
  if (
    !Array.isArray(context.changed_files) ||
    !context.changed_files.every((path) => typeof path === "string") ||
    !Array.isArray(context.change_areas) ||
    !context.change_areas.every((area) => typeof area === "string") ||
    !Array.isArray(context.declared_impacts) ||
    !context.declared_impacts.every((impact) => typeof impact === "string") ||
    !["low", "medium", "high"].includes(context.risk)
  ) {
    throw new CliError("Central CI change context is invalid.", 65);
  }

  const fastOnlyAreas = new Set(["documentation", "static-assets"]);
  const fastOnly =
    context.changed_files.length > 0 &&
    context.change_areas.length > 0 &&
    context.change_areas.every((area) => fastOnlyAreas.has(area)) &&
    context.declared_impacts.length === 0 &&
    context.risk === "low";

  // Self-validation of the control plane is never reduced by the target change classifier.
  const fullCiRequired = shouldForceFullValidation || !fastOnly;
  return {
    tier: fullCiRequired ? "full" : "fast",
    full_ci_required: fullCiRequired,
    run_linux: fullCiRequired,
    run_windows: fullCiRequired && hasWindows,
    change_areas: [...context.change_areas].sort(),
    reason: shouldForceFullValidation
      ? "forced-full-validation"
      : fastOnly
        ? "documentation-or-static-assets-only"
        : "full-validation-required",
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 6) {
    throw new CliError(
      "Usage: central-ci-plan.ts <base-sha> <head-sha> <target-root> <policy-dir> <true|false has-windows> <true|false force-full-validation>",
      64
    );
  }
  const [base = "", head = "", root = "", policyDir = "", windowsText = "", forceFullText = ""] =
    args;
  if (!shaPattern.test(base) || !shaPattern.test(head) || !root || !policyDir) {
    throw new CliError("Central CI plan requires full commit SHAs and trusted paths.", 64);
  }
  if (!["true", "false"].includes(windowsText) || !["true", "false"].includes(forceFullText)) {
    throw new CliError("Central CI plan capability flags must be true or false.", 64);
  }

  const sharedPath = process.env.AW_SHARED_CHANGE_SET;
  const sharedOutputPath = process.env.AW_SHARED_CHANGE_SET_OUTPUT;
  let sharedChangeSet = sharedPath ? await readSharedChangeSet(sharedPath) : undefined;
  if (!sharedChangeSet && sharedOutputPath) {
    sharedChangeSet = sharedChangeSetFromEntries(await listChangeSet(base, head, root));
  }
  if (sharedChangeSet && sharedOutputPath) {
    writeFileSync(sharedOutputPath, `${JSON.stringify(sharedChangeSet)}\n`, "utf8");
  }
  const context = await detectContext(base, head, root, policyDir, sharedChangeSet);
  const plan = resolveCentralCiPlan(context, windowsText === "true", forceFullText === "true");
  if (process.env.GITHUB_OUTPUT) {
    await appendLines(process.env.GITHUB_OUTPUT, [
      `tier=${plan.tier}`,
      `full_ci_required=${plan.full_ci_required}`,
      `run_linux=${plan.run_linux}`,
      `run_windows=${plan.run_windows}`,
      `change_areas=${plan.change_areas.join(",") || "none"}`,
      `reason=${plan.reason}`,
    ]);
  }
  // Do not emit private paths or source contents into controller logs.
  console.log(
    JSON.stringify({
      ...plan,
      changed_file_count: context.changed_files.length,
      risk: context.risk,
    })
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
