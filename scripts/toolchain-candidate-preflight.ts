import { createHash } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import {
  type DependencyPolicy,
  parseDependencyPolicy,
} from "./dependency-version-policy.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";
import {
  createToolchainDiscoveryReadStore,
  listToolchainDiscoveryCandidateFacts,
  type ToolchainCandidateFact,
} from "./toolchain-release-state.ts";
import type { StateLedgerDocument } from "./state-ledger.ts";

type CandidateStatus = "ready" | "stale" | "invalid";
export type ToolchainCandidatePreflightCandidate = ToolchainCandidateFact & {
  status: CandidateStatus;
  reason: string | null;
  advisory_ids: string[];
};
export type ToolchainCandidatePreflightReport = {
  schema_version: 1;
  status: "no_candidates" | "ready" | "blocked";
  ledger_status: "available" | "missing";
  checked_at: string;
  policy_sha256: string;
  candidates: ToolchainCandidatePreflightCandidate[];
};

const exactVersionPattern = /^\d+\.\d+\.\d+$/u;
const sha256Pattern = /^[a-f0-9]{64}$/u;
const advisoryIdPattern = /^GHSA-[23456789CFGHJMPQRVWX]{4}-[23456789CFGHJMPQRVWX]{4}-[23456789CFGHJMPQRVWX]{4}$/u;

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function compareVersions(left: string, right: string): number {
  if (!exactVersionPattern.test(left) || !exactVersionPattern.test(right)) {
    throw new CliError("Toolchain candidate version is invalid.", 65);
  }
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  return (a[0] ?? 0) - (b[0] ?? 0) || (a[1] ?? 0) - (b[1] ?? 0) || (a[2] ?? 0) - (b[2] ?? 0);
}

function advisoryIdsForCandidate(
  document: StateLedgerDocument,
  tool: string,
  policyHash: string,
  nowMs: number,
): string[] {
  const prefix = `toolchain:advisory:${tool}:`;
  const suffix = `:${policyHash}`;
  const ids: string[] = [];
  for (const [key, entry] of Object.entries(document.dedupe)) {
    if (!key.startsWith(prefix) || !key.endsWith(suffix) || Date.parse(entry.expires_at) <= nowMs) continue;
    const id = key.slice(prefix.length, -suffix.length);
    if (!advisoryIdPattern.test(id)) {
      throw new CliError("Durable toolchain advisory identity is invalid.", 65);
    }
    ids.push(id);
  }
  return [...new Set(ids)].sort();
}

function candidateIdentityMatches(
  fact: ToolchainCandidateFact,
  advisoryIds: readonly string[],
): boolean {
  const values = [
    JSON.stringify([
      fact.tool,
      fact.current_version,
      fact.candidate_version,
      fact.policy_sha256,
    ]),
    JSON.stringify([
      fact.tool,
      fact.current_version,
      fact.candidate_version,
      fact.policy_sha256,
      advisoryIds,
    ]),
  ];
  return values.some((value) => sha256(value) === fact.candidate_id);
}

export function buildToolchainCandidatePreflight(
  policy: DependencyPolicy,
  policyHash: string,
  document: StateLedgerDocument | null,
  checkedAt: string,
): ToolchainCandidatePreflightReport {
  if (!sha256Pattern.test(policyHash)) {
    throw new CliError("Central toolchain policy digest is invalid.", 65);
  }
  const nowMs = Date.parse(checkedAt);
  if (!Number.isFinite(nowMs)) throw new CliError("Candidate preflight timestamp is invalid.", 65);
  if (!document) {
    return {
      schema_version: 1,
      status: "no_candidates",
      ledger_status: "missing",
      checked_at: checkedAt,
      policy_sha256: policyHash,
      candidates: [],
    };
  }

  const facts = listToolchainDiscoveryCandidateFacts(document, checkedAt);
  const candidates = facts.map((fact): ToolchainCandidatePreflightCandidate => {
    const advisoryIds = advisoryIdsForCandidate(document, fact.tool, fact.policy_sha256, nowMs);
    const centralVersion = policy.catalog.get(fact.tool)?.version;
    if (fact.policy_sha256 !== policyHash) {
      return { ...fact, status: "stale", reason: "policy_digest_changed", advisory_ids: advisoryIds };
    }
    if (!centralVersion || centralVersion !== fact.current_version) {
      return { ...fact, status: "stale", reason: "central_version_changed", advisory_ids: advisoryIds };
    }
    if (compareVersions(fact.candidate_version, fact.current_version) <= 0) {
      return { ...fact, status: "invalid", reason: "candidate_does_not_advance_version", advisory_ids: advisoryIds };
    }
    if (!candidateIdentityMatches(fact, advisoryIds)) {
      return { ...fact, status: "invalid", reason: "candidate_identity_mismatch", advisory_ids: advisoryIds };
    }
    return { ...fact, status: "ready", reason: null, advisory_ids: advisoryIds };
  });
  const ready = candidates.some((candidate) => candidate.status === "ready");
  return {
    schema_version: 1,
    status: candidates.length === 0 ? "no_candidates" : ready ? "ready" : "blocked",
    ledger_status: "available",
    checked_at: checkedAt,
    policy_sha256: policyHash,
    candidates,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const usage = "Usage: toolchain-candidate-preflight.ts [report-path]";
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(
      usage + "\n" +
        "Read-only aw-state inspection; does not approve or activate candidates.\n" +
        "An optional report-path writes the JSON report locally. Requires configured read-only access."
    );
    return;
  }
  if (args.length > 1 || args.some((arg) => !arg || arg.startsWith("-"))) {
    throw new CliError(`Invalid candidate preflight arguments. ${usage}`, 64);
  }
  const policyBytes = await readFile(new URL("../policies/dependency-versions.json", import.meta.url));
  const policy = parseDependencyPolicy(JSON.parse(policyBytes.toString("utf8")) as unknown, "fongap-labs");
  const policyHash = sha256(policyBytes.toString("utf8"));
  const store = createToolchainDiscoveryReadStore();
  if (!store) throw new CliError("Read-only aw-state access is not configured.", 77);
  const snapshot = await store.read("toolchain-discovery");
  const report = buildToolchainCandidatePreflight(
    policy,
    policyHash,
    snapshot?.document ?? null,
    new Date().toISOString(),
  );
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (args[0]) await writeFile(args[0], serialized, { mode: 0o600 });
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = report.candidates.map(
      (candidate) => `| ${candidate.tool} | ${candidate.current_version} | ${candidate.candidate_version} | ${candidate.status} | ${candidate.reason ?? "—"} |`,
    );
    await appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      [
        "## Central toolchain candidate preflight",
        "",
        `Status: **${report.status}** · ledger: **${report.ledger_status}** · policy SHA-256: \`${report.policy_sha256}\``,
        "This read-only check does not validate, approve, activate, or synchronize a candidate.",
        "",
        "| Tool | Current | Candidate | Preflight | Reason |",
        "| --- | ---: | ---: | --- | --- |",
        ...(rows.length ? rows : ["| — | — | — | no candidates | — |"]),
        "",
      ].join("\n"),
    );
  }
  console.log(JSON.stringify({ status: report.status, ledger_status: report.ledger_status, candidates: report.candidates.length }));
}

if (isMain(import.meta.url)) main().catch(handleError);
