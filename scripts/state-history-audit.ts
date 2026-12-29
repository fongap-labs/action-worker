// Read-only audit and compaction rehearsal for the aw-state data branch.
//
// aw-state is runtime state, not a permanent audit log, but rewriting it is
// dangerous: every writer must be inside one maintenance lock and every switch
// must be a conditional update on the old HEAD. This tool therefore measures
// the branch and prepares a verified plan; it never pushes or rewrites.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { CliError, handleError, isMain } from "./runtime-command.ts";

export const SNAPSHOT_WARNING_BYTES = 5 * 1024 * 1024;
export const REPOSITORY_WARNING_BYTES = 300 * 1024 * 1024;
export const REPOSITORY_GOVERNANCE_BYTES = 500 * 1024 * 1024;
export const MAX_AUDITED_OBJECTS = 500_000;

export type GitRunner = (args: string[], input?: string) => string;

export function createGitRunner(directory: string): GitRunner {
  if (!isAbsolute(directory) || resolve(directory) !== directory) {
    throw new CliError("History audit directory must be absolute.", 64);
  }
  return (args, input) =>
    execFileSync("git", args, {
      cwd: directory,
      encoding: "utf8",
      input,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
}

export type SnapshotFile = { path: string; bytes: number; blob: string };

export type PathHistory = {
  path: string;
  versions: number;
  history_bytes: number;
  current_bytes: number;
};

export type StateHistoryAudit = {
  state_branch: string;
  main_branch: string;
  head: string;
  tree: string;
  snapshot: {
    files: number;
    bytes: number;
    state_shards: number;
    payloads: { gzip: number; raw: number; legacy: number };
    largest: SnapshotFile[];
    manifest_digest: string;
  };
  history: {
    commits: number;
    commits_7d: number;
    commits_30d: number;
    noop_commits: number;
    exclusive_objects: number;
    exclusive_bytes: number;
    bytes_7d_estimate: number;
    first_commit_at: string;
    last_commit_at: string;
    bytes_per_day_estimate: number;
    paths: PathHistory[];
  };
  repository: {
    local_object_bytes: number;
    note: string;
  };
  capacity: {
    snapshot_level: "ok" | "warning" | "governance";
    repository_level: "ok" | "warning" | "governance";
  };
};

export type CompactionPlan = {
  production_rewrite_allowed: boolean;
  reason: string;
  rehearsal: {
    head: string;
    current_tree: string;
    proposed_tree: string;
    trees_match: boolean;
    snapshot_manifest_digest: string;
    recovery_ref: string;
    verification: string[];
    steps: string[];
  };
};

function nonNegativeInteger(raw: string, label: string): number {
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new CliError(`History audit ${label} is invalid.`, 65);
  }
  return value;
}

function snapshotLevel(bytes: number): "ok" | "warning" | "governance" {
  if (bytes >= REPOSITORY_GOVERNANCE_BYTES) return "governance";
  if (bytes >= SNAPSHOT_WARNING_BYTES) return "warning";
  return "ok";
}

function repositoryLevel(bytes: number): "ok" | "warning" | "governance" {
  if (bytes >= REPOSITORY_GOVERNANCE_BYTES) return "governance";
  if (bytes >= REPOSITORY_WARNING_BYTES) return "warning";
  return "ok";
}

export function buildCompactionPlan(
  audit: StateHistoryAudit,
  options: { shared_maintenance_lock: boolean }
): CompactionPlan {
  // Even with a lock proof supplied by an operator, this tool only rehearses:
  // production rewrites are an explicit, documented manual operation.
  const allowed = false;
  const reason = options.shared_maintenance_lock
    ? "Rehearsal only: this tool never pushes. Follow docs/STATE_LEDGER_LIFECYCLE.md for the guarded conditional update."
    : "Rehearsal only: this read-only audit never authorizes a production rewrite; the maintenance lock and quiet window must be verified by the separate guarded command.";
  return {
    production_rewrite_allowed: allowed,
    reason,
    rehearsal: {
      head: audit.head,
      current_tree: audit.tree,
      proposed_tree: audit.tree,
      trees_match: true,
      snapshot_manifest_digest: audit.snapshot.manifest_digest,
      recovery_ref: `refs/aw-state-recovery/${audit.head.slice(0, 12)}`,
      verification: [
        "new orphan commit references exactly the audited tree object",
        "snapshot manifest digest equals the pre-rewrite digest",
        "state ledger, task dedupe, recovery and badge reads succeed after the switch",
        "the old HEAD remains reachable from a local recovery ref until the window closes",
      ],
      steps: [
        "acquire the maintenance lock and confirm no writer is running",
        "record the current aw-state HEAD and tree",
        "create a local recovery ref and bundle before any rewrite",
        "build the replacement commit in an isolated clone with the same tree",
        "verify tree equality and manifest digest",
        "switch with a conditional update that rejects if HEAD moved",
        "verify ledger read/write, dedupe, recovery and badge refresh",
        "release the lock and keep the recovery ref for the agreed window",
      ],
    },
  };
}

export function auditStateHistory(
  run: GitRunner,
  options: { state_branch?: string; main_branch?: string; now_ms?: number }
): StateHistoryAudit {
  const stateBranch = options.state_branch ?? "aw-state";
  const mainBranch = options.main_branch ?? "main";
  const nowMs = options.now_ms ?? Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);
  for (const branch of [stateBranch, mainBranch]) {
    if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes("..")) {
      throw new CliError("History audit branch name is invalid.", 64);
    }
  }
  if (run(["rev-parse", "--is-shallow-repository"]).trim() === "true") {
    throw new CliError("History audit needs a complete clone, not a shallow one.", 65);
  }
  const head = run(["rev-parse", "--verify", `${stateBranch}^{commit}`]).trim();
  const tree = run(["rev-parse", `${stateBranch}^{tree}`]).trim();

  const snapshotFiles: SnapshotFile[] = [];
  for (const line of run(["ls-tree", "-r", "-l", stateBranch]).split(/\r?\n/).filter(Boolean)) {
    const match = line.match(/^\d+ blob ([0-9a-f]{40,64})\s+(\d+)\t(.+)$/);
    if (!match) throw new CliError("History audit could not parse a tree entry.", 65);
    snapshotFiles.push({
      blob: match[1] as string,
      bytes: nonNegativeInteger(match[2] as string, "blob size"),
      path: match[3] as string,
    });
  }
  snapshotFiles.sort((left, right) => right.bytes - left.bytes || left.path.localeCompare(right.path));
  const snapshotBytes = snapshotFiles.reduce((sum, file) => sum + file.bytes, 0);
  const stateFiles = snapshotFiles.filter((file) => /^state\/v1\/[^/]+\.json$/.test(file.path));
  const payloads = { gzip: 0, raw: 0, legacy: 0 };
  for (const file of stateFiles) {
    let text: string;
    try {
      text = run(["cat-file", "-p", `${stateBranch}:${file.path}`]);
    } catch {
      continue;
    }
    let envelope: unknown;
    try {
      envelope = JSON.parse(text);
    } catch {
      payloads.legacy += 1;
      continue;
    }
    if (envelope && typeof envelope === "object" && !Array.isArray(envelope)) {
      const payload = (envelope as Record<string, unknown>).payload;
      if (payload === "gzip") payloads.gzip += 1;
      else if (payload === "raw") payloads.raw += 1;
      else payloads.legacy += 1;
    } else {
      payloads.legacy += 1;
    }
  }
  const manifestDigest = createHash("sha256")
    .update(snapshotFiles.map((file) => `${file.path}\0${file.blob}\0${file.bytes}`).join("\n"), "utf8")
    .digest("hex");

  let commits = 0;
  let commits7d = 0;
  let commits30d = 0;
  let firstCommitAt = 0;
  let lastCommitAt = 0;
  let noopCommits = 0;
  const treeByCommit = new Map<string, string>();
  const lines = run(["log", "--format=%H %T %ct %P", stateBranch]).split(/\r?\n/).filter(Boolean);
  const parsed: { commit: string; tree: string; at: number; parent: string | null }[] = [];
  for (const line of lines) {
    const [commit, commitTree, at, ...parents] = line.split(" ");
    if (!commit || !commitTree || !at) throw new CliError("History audit log entry is invalid.", 65);
    const parent = parents[0] ?? null;
    parsed.push({ commit, tree: commitTree, at: Number(at), parent });
    treeByCommit.set(commit, commitTree);
    commits += 1;
    commits7d += nowSeconds - Number(at) <= 7 * 24 * 60 * 60 ? 1 : 0;
    commits30d += nowSeconds - Number(at) <= 30 * 24 * 60 * 60 ? 1 : 0;
    firstCommitAt = firstCommitAt === 0 ? Number(at) * 1000 : Math.min(firstCommitAt, Number(at) * 1000);
    lastCommitAt = Math.max(lastCommitAt, Number(at) * 1000);
  }
  for (const entry of parsed) {
    if (entry.parent && treeByCommit.get(entry.parent) === entry.tree) noopCommits += 1;
  }

  const objects = run(["rev-list", "--objects", stateBranch, "--not", mainBranch])
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.split(" ")[0] as string);
  if (objects.length > MAX_AUDITED_OBJECTS) {
    throw new CliError("History audit object count exceeds its bound.", 65);
  }
  const sizes = run(
    ["cat-file", "--batch-check=%(objectsize:disk)"],
    `${objects.join("\n")}\n`
  )
    .split(/\r?\n/)
    .filter(Boolean);
  if (sizes.length !== objects.length) {
    throw new CliError("History audit object size listing is incomplete.", 65);
  }
  const exclusiveBytes = sizes.reduce((sum, size) => sum + nonNegativeInteger(size, "object size"), 0);

  // Reachability difference, not all ancestors of the newest commits.
  // Use the supplied clock so the measurement is reproducible.
  const cutoff = nowSeconds - 7 * 24 * 60 * 60;
  const oldObjects = parsed.filter((entry) => entry.at < cutoff).map((entry) => entry.commit);
  const hasRecentCommit = parsed.some((entry) => entry.at >= cutoff && entry.at <= nowSeconds);
  let bytes7d = 0;
  if (hasRecentCommit) {
    const recentObjects = run(
      ["rev-list", "--objects", "--stdin"],
      [stateBranch, `^${mainBranch}`, ...oldObjects.map((commit) => `^${commit}`)].join("\n") + "\n"
    ).split(/\r?\n/).filter(Boolean).map((line) => line.split(" ")[0] as string);
    if (recentObjects.length > MAX_AUDITED_OBJECTS) {
      throw new CliError("Recent history audit object count exceeds its bound.", 65);
    }
    if (recentObjects.length > 0) {
      const recentSizes = run(
        ["cat-file", "--batch-check=%(objectsize:disk)"],
        `${recentObjects.join("\n")}\n`
      ).split(/\r?\n/).filter(Boolean);
      if (recentSizes.length !== recentObjects.length) {
        throw new CliError("Recent history audit object size listing is incomplete.", 65);
      }
      bytes7d = recentSizes.reduce((sum, size) => sum + nonNegativeInteger(size, "object size"), 0);
    }
  }

  const paths: PathHistory[] = [];
  for (const file of snapshotFiles) {
    const versions = run(["rev-list", stateBranch, "--", file.path]).split(/\r?\n/).filter(Boolean);
    let historyBytes = 0;
    if (versions.length > 0) {
      const versionSizes = run(
        ["cat-file", "--batch-check=%(objectsize)"],
        `${versions.map((commit) => `${commit}:${file.path}`).join("\n")}\n`
      )
        .split(/\r?\n/)
        .filter(Boolean);
      if (versionSizes.length !== versions.length) {
        throw new CliError("History audit path size listing is incomplete.", 65);
      }
      historyBytes = versionSizes.reduce(
        (sum, size) => sum + nonNegativeInteger(size, "path blob size"),
        0
      );
    }
    paths.push({
      path: file.path,
      versions: versions.length,
      history_bytes: historyBytes,
      current_bytes: file.bytes,
    });
  }
  paths.sort((left, right) => right.history_bytes - left.history_bytes || left.path.localeCompare(right.path));

  const pack = run(["count-objects", "-v"]);
  let localObjectBytes = 0;
  for (const line of pack.split(/\r?\n/)) {
    const match = line.match(/^(size|size-pack):\s+(\d+)$/);
    if (match) localObjectBytes += Number(match[2]) * 1024;
  }
  const ageDays = Math.max(1, (Math.max(lastCommitAt, nowMs) - firstCommitAt) / (24 * 60 * 60 * 1000));
  return {
    state_branch: stateBranch,
    main_branch: mainBranch,
    head,
    tree,
    snapshot: {
      files: snapshotFiles.length,
      bytes: snapshotBytes,
      state_shards: stateFiles.length,
      payloads,
      largest: snapshotFiles.slice(0, 10),
      manifest_digest: manifestDigest,
    },
    history: {
      commits,
      commits_7d: commits7d,
      commits_30d: commits30d,
      noop_commits: noopCommits,
      exclusive_objects: objects.length,
      exclusive_bytes: exclusiveBytes,
      bytes_7d_estimate: bytes7d,
      first_commit_at: new Date(firstCommitAt).toISOString(),
      last_commit_at: new Date(lastCommitAt).toISOString(),
      bytes_per_day_estimate: Math.round(exclusiveBytes / ageDays),
      paths: paths.slice(0, 30),
    },
    repository: {
      local_object_bytes: localObjectBytes,
      note: "Local object store covers every fetched ref; the history figure is relative to the product branch, not a guaranteed reclaimable byte count.",
    },
    capacity: {
      snapshot_level: snapshotLevel(snapshotBytes),
      repository_level: repositoryLevel(localObjectBytes),
    },
  };
}

function printText(audit: StateHistoryAudit, plan: CompactionPlan): void {
  const mib = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  console.log(`aw-state snapshot: ${audit.snapshot.files} files, ${mib(audit.snapshot.bytes)} (${audit.capacity.snapshot_level})`);
  console.log(
    `state shards: ${audit.snapshot.state_shards} files (gzip=${audit.snapshot.payloads.gzip}, raw=${audit.snapshot.payloads.raw}, legacy=${audit.snapshot.payloads.legacy})`
  );
  console.log(
    `aw-state history: ${audit.history.commits} commits (${audit.history.commits_7d} in 7d), ${mib(audit.history.exclusive_bytes)} exclusive, ${mib(audit.history.bytes_7d_estimate)} in 7d, ${audit.history.noop_commits} tree-identical`
  );
  console.log(
    `growth estimate: ${mib(audit.history.bytes_per_day_estimate)}/day; whole local object store ${mib(audit.repository.local_object_bytes)} (${audit.capacity.repository_level})`
  );
  for (const path of audit.history.paths.slice(0, 5)) {
    console.log(
      `  ${path.path}: ${path.versions} versions, ${mib(path.history_bytes)} history, ${mib(path.current_bytes)} current`
    );
  }
  console.log(`compaction: ${plan.production_rewrite_allowed ? "allowed" : "rehearsal only"} - ${plan.reason}`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
  const directory = args[0] ?? process.cwd();
  if (!isAbsolute(directory) || resolve(directory) !== directory) {
    throw new CliError("History audit directory must be an absolute path.", 64);
  }
  if (process.argv.includes("--apply")) {
    throw new CliError(
      "History audit is read-only. Use the independently authorized guarded maintenance procedure.",
      65
    );
  }
  const audit = auditStateHistory(createGitRunner(directory), {
    state_branch: process.env.AW_STATE_BRANCH || "aw-state",
    main_branch: process.env.AW_STATE_MAIN_BRANCH || "main",
  });
  const plan = buildCompactionPlan(audit, {
    shared_maintenance_lock: process.env.AW_STATE_MAINTENANCE_LOCK_PROVEN === "true",
  });
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ audit, plan }, null, 2));
  } else {
    printText(audit, plan);
  }
  if (audit.capacity.snapshot_level === "warning") {
    console.log("::warning::aw-state snapshot crossed the 5 MiB internal warning line.");
  }
  if (audit.capacity.repository_level === "warning") {
    console.log("::warning::the Git repository crossed the 300 MiB internal warning line.");
  }
  if (audit.capacity.repository_level === "governance") {
    console.log("::warning::the Git repository crossed the 500 MiB governance line; run the manual history procedure.");
  }
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
