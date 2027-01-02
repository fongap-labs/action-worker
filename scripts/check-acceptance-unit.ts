import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CliError, handleError, isMain } from "./runtime-command.ts";

const tiers = new Set(["L0", "L1", "L2", "L3"]);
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
const topLevelFields = new Set([
  "schema_version",
  "unit_id",
  "repository",
  "risk_tier",
  "scope",
  "entrypoint",
  "visual_acceptance",
  "preconditions",
  "steps",
  "paths",
  "assertions",
  "evidence",
  "timeout_ms",
  "cleanup",
]);

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function loadRiskPolicy(): RecordValue {
  return JSON.parse(
    readFileSync(fileURLToPath(new URL("../policies/risk-tiers.json", import.meta.url)), "utf8")
  ) as RecordValue;
}

export function validateAcceptanceUnit(unit: unknown, policy: RecordValue): string[] {
  const errors: string[] = [];
  if (!isRecord(unit)) return ["Acceptance unit must be a JSON object."];
  for (const key of Object.keys(unit)) {
    if (!topLevelFields.has(key)) errors.push(`Unexpected field: ${key}.`);
  }
  if (unit.schema_version !== "1") errors.push("schema_version must be '1'.");
  if (!isNonEmptyString(unit.unit_id) || !/^[a-z0-9][a-z0-9._-]*$/.test(unit.unit_id)) {
    errors.push("unit_id must be a lowercase identifier.");
  }
  if (!isNonEmptyString(unit.repository) || !/^fongap-labs\/[A-Za-z0-9_.-]+$/.test(unit.repository)) {
    errors.push("repository must match fongap-labs/<repo>.");
  }
  if (typeof unit.risk_tier !== "string" || !tiers.has(unit.risk_tier)) {
    errors.push("risk_tier must be L0..L3.");
  }
  for (const field of ["scope", "entrypoint", "cleanup"]) {
    if (!isNonEmptyString(unit[field])) errors.push(`${field} must be a non-empty string.`);
  }
  if ("visual_acceptance" in unit && typeof unit.visual_acceptance !== "boolean") {
    errors.push("visual_acceptance must be a boolean.");
  }
  for (const field of ["preconditions", "steps"]) {
    const items = unit[field];
    if (!Array.isArray(items) || (field === "steps" && items.length === 0) ||
        !items.every(isNonEmptyString)) {
      errors.push(`${field} must be an array of non-empty strings.`);
    }
  }
  const paths = unit.paths;
  if (!isRecord(paths)) {
    errors.push("paths must declare normal, cancel, failure, exception and persistence.");
  } else {
    if (Object.keys(paths).some((key) => !(pathNames as readonly string[]).includes(key))) {
      errors.push("paths contains unexpected fields.");
    }
    if (!pathNames.every((name) => isNonEmptyString(paths[name]))) {
      errors.push("paths must declare normal, cancel, failure, exception and persistence.");
    }
  }
  const assertions = unit.assertions;
  if (!Array.isArray(assertions) || assertions.length === 0) {
    errors.push("assertions must declare at least one {name, expected} object.");
  } else {
    for (const item of assertions) {
      if (!isRecord(item) ||
          Object.keys(item).some((key) => !["name", "expected", "actual"].includes(key)) ||
          !isNonEmptyString(item.name) || !isNonEmptyString(item.expected) ||
          ("actual" in item && typeof item.actual !== "string")) {
        errors.push("assertions must declare at least one {name, expected} object.");
        break;
      }
    }
  }
  const forbidden = policy.forbidden_sole_evidence;
  if (!Array.isArray(forbidden) || forbidden.length !== 3 ||
      !forbidden.every((item) => typeof item === "string" && evidenceTypes.has(item))) {
    errors.push("risk policy forbidden_sole_evidence is invalid.");
  } else {
    const forbiddenSet = new Set(forbidden as string[]);
    const evidence = unit.evidence;
    if (!Array.isArray(evidence) || evidence.length === 0) {
      errors.push("evidence must declare at least one {type, ref} object.");
    } else {
      const types: string[] = [];
      for (const item of evidence) {
        if (!isRecord(item) ||
            Object.keys(item).some((key) => key !== "type" && key !== "ref") ||
            typeof item.type !== "string" || !evidenceTypes.has(item.type) ||
            !isNonEmptyString(item.ref)) {
          errors.push("evidence must declare at least one {type, ref} object.");
          break;
        }
        types.push(item.type);
      }
      if (types.length > 0) {
        if (types.every((type) => forbiddenSet.has(type))) {
          errors.push("compile, process_start or agent_self_report cannot be the sole evidence.");
        }
        if (types.includes("screenshot") && unit.visual_acceptance !== true) {
          errors.push("screenshot evidence requires visual_acceptance: true.");
        }
      }
    }
  }
  if (!Number.isInteger(unit.timeout_ms) || (unit.timeout_ms as number) < 1) {
    errors.push("timeout_ms must be a positive integer.");
  }
  return errors;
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
    console.log("Acceptance unit structure checked. Runtime results were not verified.");
  }
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    handleError(error);
  }
}
