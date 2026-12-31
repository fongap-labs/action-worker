import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CliError, handleError, isMain } from "./runtime-command.ts";

const tiers = ["L0", "L1", "L2", "L3"] as const;
const evidenceTypes = new Set([
  "command_output",
  "structured_report",
  "http_response",
  "artifact_digest",
  "trace",
  "screenshot",
  "compile",
  "process_start",
  "agent_self_report",
]);
const pathNames = ["normal", "cancel", "failure", "exception", "persistence"] as const;

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function validateAcceptanceUnit(unit: unknown, policy: RecordValue): string[] {
  const errors: string[] = [];
  if (!isRecord(unit)) return ["Acceptance unit must be a JSON object."];
  if (unit.schema_version !== "1") errors.push("schema_version must be '1'.");
  if (!isNonEmptyString(unit.unit_id) || !/^[a-z0-9][a-z0-9._-]*$/.test(unit.unit_id)) {
    errors.push("unit_id must be a lowercase identifier.");
  }
  if (!isNonEmptyString(unit.repository) || !/^fongap-labs\/[A-Za-z0-9_.-]+$/.test(unit.repository)) {
    errors.push("repository must match fongap-labs/<repo>.");
  }
  if (!tiers.includes(unit.risk_tier as (typeof tiers)[number])) errors.push("risk_tier must be L0..L3.");
  for (const field of ["scope", "entrypoint", "cleanup"]) {
    if (!isNonEmptyString(unit[field])) errors.push(`${field} must be a non-empty string.`);
  }
  for (const field of ["preconditions", "steps"]) {
    const items = unit[field];
    if (!Array.isArray(items) || (field === "steps" && items.length === 0) ||
        !items.every(isNonEmptyString)) {
      errors.push(`${field} must be an array of non-empty strings.`);
    }
  }
  const paths = unit.paths;
  if (!isRecord(paths) || !pathNames.every((name) => isNonEmptyString(paths[name]))) {
    errors.push("paths must declare normal, cancel, failure, exception and persistence.");
  }
  const assertions = unit.assertions;
  if (!Array.isArray(assertions) || assertions.length === 0 ||
      !assertions.every((item) => isRecord(item) && isNonEmptyString(item.name) && isNonEmptyString(item.expected))) {
    errors.push("assertions must declare at least one {name, expected} object.");
  }
  const evidence = unit.evidence;
  const forbidden = new Set<string>(policy.forbidden_sole_evidence as string[] ?? []);
  if (!Array.isArray(evidence) || evidence.length === 0 ||
      !evidence.every((item) => isRecord(item) && evidenceTypes.has(String(item.type)) && isNonEmptyString(item.ref))) {
    errors.push("evidence must declare at least one {type, ref} object.");
  } else {
    const types = evidence.map((item) => String((item as RecordValue).type));
    if (types.every((type) => forbidden.has(type))) {
      errors.push("compile, process_start or agent_self_report cannot be the sole evidence.");
    }
    if (types.includes("screenshot") && unit.visual_acceptance !== true) {
      errors.push("screenshot evidence requires visual_acceptance: true.");
    }
  }
  if (!Number.isInteger(unit.timeout_ms) || (unit.timeout_ms as number) < 1) {
    errors.push("timeout_ms must be a positive integer.");
  }
  return errors;
}

export function loadRiskPolicy(): RecordValue {
  return JSON.parse(
    readFileSync(fileURLToPath(new URL("../policies/risk-tiers.json", import.meta.url)), "utf8")
  ) as RecordValue;
}

function main(): void {
  const target = process.argv[2];
  if (!target) throw new CliError("Usage: check-acceptance-unit.ts <unit.json>", 64);
  const policy = loadRiskPolicy();
  const unit = JSON.parse(readFileSync(target, "utf8")) as unknown;
  const errors = validateAcceptanceUnit(unit, policy);
  if (errors.length) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
  } else {
    console.log("Acceptance unit passed.");
  }
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    handleError(error);
  }
}
