/**
 * Unified Execution Contract
 *
 * Machine contracts for all execution operations.
 * Replaces scattered workflow-specific contracts with a unified system.
 */

import { isJsonRecord, getJsonString } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";

export type OperationType = "ci" | "review" | "build" | "release" | "deploy" | "task";

export interface ExecutionRequest {
  schema_version: number;
  request_id: string;
  repository: string;
  source_sha: string;
  operation: OperationType;
  [key: string]: unknown;
}

export interface ExecutionManifest {
  operation: OperationType;
  runner_profile: string;
  command: string[];
  matrix?: Record<string, string[]>;
  artifacts?: string[];
  timeout_minutes?: number;
  capability_requests?: string[];
}

export interface CapabilityGrant {
  [capability: string]: {
    allowed: boolean;
    secrets?: string[];
    environments?: string[];
    runner_profile?: string;
  };
}

export interface TrustDomain {
  type: "control" | "sandbox" | "privileged";
  execute_pr_code: boolean;
  allow_secrets: boolean;
}

/**
 * Validate execution request
 */
export function validateExecutionRequest(value: unknown): ExecutionRequest {
  if (!isJsonRecord(value)) {
    throw new CliError("::error::Execution request must be an object.", 65);
  }

  const request = value as Record<string, unknown>;

  if (request.schema_version !== 1) {
    throw new CliError("::error::Unsupported schema version.", 65);
  }

  if (typeof request.request_id !== "string" || !request.request_id) {
    throw new CliError("::error::request_id is required.", 65);
  }

  if (typeof request.repository !== "string" || !request.repository) {
    throw new CliError("::error::repository is required.", 65);
  }

  if (typeof request.source_sha !== "string" || !/^[0-9a-f]{40}$/.test(request.source_sha)) {
    throw new CliError("::error::source_sha must be a 40-char SHA.", 65);
  }

  if (typeof request.operation !== "string" || !["ci", "review", "build", "release", "deploy", "task"].includes(request.operation)) {
    throw new CliError("::error::operation must be ci|review|build|release|deploy|task.", 65);
  }

  return request as ExecutionRequest;
}

/**
 * Validate execution manifest
 */
export function validateExecutionManifest(value: unknown): ExecutionManifest {
  if (!isJsonRecord(value)) {
    throw new CliError("::error::Execution manifest must be an object.", 65);
  }

  const manifest = value as Record<string, unknown>;

  if (typeof manifest.operation !== "string" || !["ci", "review", "build", "release", "deploy", "task"].includes(manifest.operation)) {
    throw new CliError("::error::manifest.operation is required and must be valid.", 65);
  }

  if (typeof manifest.runner_profile !== "string" || !manifest.runner_profile) {
    throw new CliError("::error::manifest.runner_profile is required.", 65);
  }

  if (!Array.isArray(manifest.command) || manifest.command.length === 0) {
    throw new CliError("::error::manifest.command must be a non-empty array.", 65);
  }

  // Validate matrix if present
  if (manifest.matrix !== undefined) {
    if (!isJsonRecord(manifest.matrix)) {
      throw new CliError("::error::manifest.matrix must be an object.", 65);
    }
    for (const [key, values] of Object.entries(manifest.matrix)) {
      if (!Array.isArray(values) || !values.every((v) => typeof v === "string")) {
        throw new CliError(`::error::manifest.matrix.${key} must be string array.`, 65);
      }
    }
  }

  return manifest as ExecutionManifest;
}

/**
 * Validate capability grant
 */
export function validateCapabilityGrant(value: unknown): CapabilityGrant {
  if (!isJsonRecord(value)) {
    throw new CliError("::error::Capability grant must be an object.", 65);
  }
  return value as CapabilityGrant;
}

/**
 * Validate trust domain
 */
export function validateTrustDomain(value: unknown): TrustDomain {
  if (!isJsonRecord(value)) {
    throw new CliError("::error::Trust domain must be an object.", 65);
  }

  const domain = value as Record<string, unknown>;

  if (domain.type !== "control" && domain.type !== "sandbox" && domain.type !== "privileged") {
    throw new CliError("::error::Trust domain type must be control|sandbox|privileged.", 65);
  }

  if (typeof domain.execute_pr_code !== "boolean") {
    throw new CliError("::error::execute_pr_code must be boolean.", 65);
  }

  if (typeof domain.allow_secrets !== "boolean") {
    throw new CliError("::error::allow_secrets must be boolean.", 65);
  }

  return domain as TrustDomain;
}

/**
 * Merge capability grants (later overrides earlier)
 */
export function mergeCapabilities(...grants: CapabilityGrant[]): CapabilityGrant {
  const merged: CapabilityGrant = {};
  for (const grant of grants) {
    for (const [cap, config] of Object.entries(grant)) {
      merged[cap] = { ...merged[cap], ...config };
    }
  }
  return merged;
}

/**
 * Check if capability is granted
 */
export function isCapabilityGranted(
  grants: CapabilityGrant,
  capability: string
): boolean {
  return grants[capability]?.allowed === true;
}

/**
 * Get capability configuration
 */
export function getCapabilityConfig(
  grants: CapabilityGrant,
  capability: string
): CapabilityGrant[string] | undefined {
  return grants[capability];
}

/**
 * Build trust domain for operation
 */
export function buildTrustDomain(
  operation: OperationType,
  repoCapabilities: Record<string, boolean>
): TrustDomain {
  // Default trust domains per operation
  const defaults: Record<OperationType, TrustDomain> = {
    ci: { type: "sandbox", execute_pr_code: true, allow_secrets: false },
    review: { type: "control", execute_pr_code: false, allow_secrets: true },
    build: { type: "sandbox", execute_pr_code: true, allow_secrets: false },
    release: { type: "privileged", execute_pr_code: false, allow_secrets: true },
    deploy: { type: "privileged", execute_pr_code: false, allow_secrets: true },
    task: { type: "sandbox", execute_pr_code: true, allow_secrets: false },
  };

  const base = defaults[operation];

  // Adjust based on repository capabilities
  if (operation === "task" && repoCapabilities.deploy) {
    return { ...base, type: "privileged", allow_secrets: true };
  }

  return base;
}
