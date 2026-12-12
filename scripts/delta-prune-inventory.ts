import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import {
  type DeltaDeniedSourceRule,
  type DeltaPrunePolicy,
  parseDeltaPrunePolicy,
} from "./delta-prune-policy.ts";
import { isJsonRecord } from "./github-api.ts";
import { CliError, runCommand, runText } from "./runtime-command.ts";

const shaPattern = /^[a-f0-9]{40}$/;
const dependencyFields = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

type TreeEntry = { path: string; mode: string; kind: string; sha: string };

export function parseDeltaPruneTree(raw: string): TreeEntry[] {
  if (!raw.endsWith("\0")) throw new CliError("Incomplete Delta source tree.", 65);
  const entries: TreeEntry[] = [];
  const seen = new Set<string>();
  for (const record of raw.slice(0, -1).split("\0")) {
    const match = /^([0-7]{6}) (blob|commit) ([a-f0-9]{40})\t([\s\S]+)$/.exec(record);
    if (!match?.[1] || !match[2] || !match[3] || !match[4] || seen.has(match[4])) {
      throw new CliError("Invalid Delta source tree entry.", 65);
    }
    const [, mode, kind, sha, path] = match;
    seen.add(path);
    entries.push({ path, mode, kind, sha });
  }
  return entries;
}

function aliasTarget(specifier: string): string | undefined {
  return /^(?:npm|workspace):((?:@[^/@]+\/)?[^/@:]+)@/.exec(specifier)?.[1];
}

function projectRelativePath(projectRoot: string | undefined, path: string): string | undefined {
  if (projectRoot === undefined || !path.startsWith(projectRoot + "/")) return undefined;
  return path.slice(projectRoot.length + 1);
}

/** Inspect only immutable paths and package declarations, never execute product code. */
export function inspectDeltaPruneInventory(
  policy: DeltaPrunePolicy,
  entries: readonly TreeEntry[],
  manifests: ReadonlyMap<string, string>,
  targetBranch = "main"
): string[] {
  const findings = new Set<string>();
  const deniedPackages = new Set(policy.deniedPackages);
  const deniedDependencies = new Set(policy.deniedDependencies);
  const allowedEntrypoints = new Set(policy.allowedEntrypoints);
  const projectRoot = policy.branchProjectRoots?.[targetBranch];
  const manifestPaths = new Set<string>();
  let hasLocalWorkspace = false;
  for (const entry of entries) {
    const { path } = entry;
    // Path rules apply to the tree path and to its project-relative path, so a configured project
    // root can only add matches.
    const relative = projectRelativePath(projectRoot, path);
    for (const candidatePath of relative === undefined ? [path] : [path, relative]) {
      // Under a project root only directories are application roots, so package markers such as
      // apps/__init__.py are not applications. The tree path keeps the original rule.
      const appPattern = candidatePath === path ? /^apps\/[^/]+/ : /^apps\/[^/]+(?=\/)/;
      const app = appPattern.exec(candidatePath)?.[0];
      if (app && !allowedEntrypoints.has(app)) {
        findings.add("Unapproved application root: " + app);
      }
      for (const denied of deniedPackages) {
        if (candidatePath === denied || candidatePath.startsWith(denied + "/")) {
          findings.add("Denied package path: " + denied);
        }
      }
    }
    if (path !== "package.json" && !path.endsWith("/package.json")) continue;
    manifestPaths.add(path);
    if (entry.kind !== "blob" || !["100644", "100755"].includes(entry.mode)) {
      findings.add("Non-regular package manifest: " + path);
      continue;
    }
    const content = manifests.get(path);
    if (content === undefined) {
      findings.add("Missing package manifest evidence: " + path);
      continue;
    }
    let manifest: unknown;
    try {
      manifest = JSON.parse(content);
    } catch {
      findings.add("Invalid package manifest: " + path);
      continue;
    }
    if (!isJsonRecord(manifest)) {
      findings.add("Invalid package manifest: " + path);
      continue;
    }
    if (typeof manifest.name === "string" && deniedPackages.has(manifest.name)) {
      findings.add("Denied package name: " + manifest.name + " in " + path);
    }
    if (manifest.workspaces !== undefined) hasLocalWorkspace = true;
    for (const field of dependencyFields) {
      const dependencies = manifest[field];
      if (dependencies === undefined) continue;
      if (!isJsonRecord(dependencies)) {
        findings.add("Invalid dependency declarations: " + path + " " + field);
        continue;
      }
      for (const [name, specifier] of Object.entries(dependencies)) {
        if (typeof specifier !== "string") {
          findings.add("Invalid dependency declaration: " + path + " " + name);
          continue;
        }
        if (/^(?:workspace|file|link):/.test(specifier)) hasLocalWorkspace = true;
        const alias = aliasTarget(specifier);
        for (const candidate of alias === undefined ? [name] : [name, alias]) {
          if (deniedDependencies.has(candidate) || deniedPackages.has(candidate)) {
            findings.add("Denied dependency: " + candidate + " in " + path);
          }
        }
      }
    }
    for (const field of ["bundledDependencies", "bundleDependencies"]) {
      const bundled = manifest[field];
      if (bundled === undefined || typeof bundled === "boolean") continue;
      if (!Array.isArray(bundled) || !bundled.every((name) => typeof name === "string")) {
        findings.add("Invalid bundled dependency declarations: " + path);
        continue;
      }
      for (const name of bundled) {
        if (deniedDependencies.has(name) || deniedPackages.has(name)) {
          findings.add("Denied bundled dependency: " + name + " in " + path);
        }
      }
    }
  }
  // A next tree that declares no npm package at all has no dependency to deny. Under a configured
  // project root, the root manifest is optional only while no manifest declares a local workspace.
  const rootManifest = projectRoot === undefined ? "package.json" : projectRoot + "/package.json";
  const packageFreeNext = targetBranch === "next" && manifestPaths.size === 0;
  const standaloneProject = projectRoot !== undefined && !hasLocalWorkspace;
  if (!manifestPaths.has(rootManifest) && !packageFreeNext && !standaloneProject) {
    findings.add("Missing root package manifest");
  }
  for (const path of manifests.keys()) {
    if (!manifestPaths.has(path)) findings.add("Unexpected package manifest evidence: " + path);
  }
  return [...findings].sort();
}

/** Declared workspace edges only. Unreached packages are review candidates, never deletion authority. */
export function describeDeltaPruneClosure(
  policy: DeltaPrunePolicy,
  manifests: ReadonlyMap<string, string>,
  targetBranch = "main"
) {
  const projectRoot = policy.branchProjectRoots?.[targetBranch];
  const packages = new Map<string, Record<string, unknown>>();
  const names = new Map<string, string[]>();
  const unresolved = new Set<string>();
  for (const [path, raw] of manifests) {
    let manifest: unknown;
    try {
      manifest = JSON.parse(raw);
    } catch {
      unresolved.add(path);
      continue;
    }
    if (!isJsonRecord(manifest)) {
      unresolved.add(path);
      continue;
    }
    packages.set(path, manifest);
    if (typeof manifest.name === "string") {
      const paths = names.get(manifest.name) ?? [];
      paths.push(path);
      names.set(manifest.name, paths);
    }
  }
  const runtime = new Map<string, Set<string>>();
  const all = new Map<string, Set<string>>();
  for (const [path, manifest] of packages) {
    const runtimeEdges = new Set<string>();
    const allEdges = new Set<string>();
    runtime.set(path, runtimeEdges);
    all.set(path, allEdges);
    for (const field of dependencyFields) {
      const deps = manifest[field];
      if (!isJsonRecord(deps)) continue;
      for (const [name, version] of Object.entries(deps)) {
        if (typeof version !== "string") continue;
        let target: string | undefined;
        const local = /^(?:workspace:|file:|link:)((?:\.\.?\/).+)$/.exec(version)?.[1];
        if (local !== undefined) {
          const resolved = posix.normalize(posix.join(posix.dirname(path), local, "package.json"));
          if (packages.has(resolved)) target = resolved;
        } else if (version.startsWith("workspace:")) {
          const matches = names.get(aliasTarget(version) ?? name) ?? [];
          if (matches.length === 1) target = matches[0];
        } else {
          // Registry dependencies with matching workspace names are not proven local edges.
          if (names.has(aliasTarget(version) ?? name) || /^(?:file|link):/.test(version)) {
            unresolved.add(`${path}:${field}:${name}`);
          }
          continue;
        }
        if (target === undefined) {
          unresolved.add(`${path}:${field}:${name}`);
          continue;
        }
        allEdges.add(target);
        if (field !== "devDependencies") runtimeEdges.add(target);
      }
    }
  }
  function closure(root: string, edges: ReadonlyMap<string, Set<string>>): string[] {
    const visited = new Set<string>([root]);
    const queue = [root];
    for (const path of queue) {
      for (const target of edges.get(path) ?? []) {
        if (visited.has(target)) continue;
        visited.add(target);
        queue.push(target);
      }
    }
    return [...visited].sort();
  }
  const roots = policy.allowedEntrypoints.flatMap((entry) => {
    const matches = [...packages.keys()].filter((path) => {
      const view = projectRelativePath(projectRoot, path) ?? path;
      const directory = posix.dirname(view);
      return entry === directory || entry === view || entry.startsWith(directory + "/");
    });
    const root = matches.sort((a, b) => b.length - a.length)[0];
    if (root === undefined) {
      unresolved.add(`entry:${entry}`);
      return [];
    }
    return [
      {
        entry,
        manifest: root,
        runtime: closure(root, runtime),
        includingDevelopment: closure(root, all),
      },
    ];
  });
  const reached = new Set(roots.flatMap((root) => root.includingDevelopment));
  const reverse = new Map<string, string[]>();
  for (const [from, targets] of all) {
    for (const target of targets) {
      const consumers = reverse.get(target) ?? [];
      consumers.push(from);
      reverse.set(target, consumers);
    }
  }
  return {
    schemaVersion: 1,
    scope: "declared-workspace-only",
    roots,
    reverseConsumers: Object.fromEntries(
      [...reverse.keys()].sort().map((path) => [path, (reverse.get(path) ?? []).sort()])
    ),
    reviewCandidates: [...packages.keys()].filter((path) => !reached.has(path)).sort(),
    unresolved: [...unresolved].sort(),
  };
}

/** Match a trusted policy rule against an immutable Git tree. Never log source text or paths. */
export function inspectDeltaSourceMatches(
  rule: DeltaDeniedSourceRule,
  candidate: string,
  raw: string,
  entries: readonly TreeEntry[]
): { term: string; denied: number; approvedReferences: number } {
  if (!shaPattern.test(candidate)) throw new CliError("Invalid Delta source revision.", 65);
  const prefix = candidate + ":";
  const allowed = new Set(rule.allowedPaths);
  const treePaths = new Set(
    entries.filter((entry) => entry.kind === "blob").map((entry) => entry.path)
  );
  const seen = new Set<string>();
  if (raw && !raw.endsWith("\0")) {
    throw new CliError("Incomplete source privacy inventory.", 65);
  }
  for (const row of raw ? raw.slice(0, -1).split("\0") : []) {
    const path = row.slice(prefix.length);
    if (!row.startsWith(prefix) || !treePaths.has(path) || seen.has(path)) {
      throw new CliError("Invalid source privacy inventory.", 65);
    }
    seen.add(path);
  }
  const approvedReferences = [...seen].filter((path) => allowed.has(path)).length;
  return { term: rule.term, denied: seen.size - approvedReferences, approvedReferences };
}

async function auditDeltaSourceRules(
  root: string,
  candidate: string,
  policy: DeltaPrunePolicy,
  entries: readonly TreeEntry[],
  env: NodeJS.ProcessEnv
) {
  const results = [];
  for (const rule of policy.deniedSourceRules ?? []) {
    let raw = "";
    try {
      raw = (
        await runCommand(
          "git",
          [
            "-C",
            root,
            "grep",
            "-l",
            "-z",
            "-F",
            "--no-textconv",
            "--no-recurse-submodules",
            "-e",
            rule.term,
            candidate,
            "--",
          ],
          { env, maxBuffer: 8 * 1024 * 1024, timeoutMs: 60_000 }
        )
      ).toString("utf8");
    } catch (error) {
      if (
        !(
          error instanceof CliError &&
          error.exitCode === 1 &&
          error.message === "git exited with status 1."
        )
      ) {
        throw new CliError("Delta source privacy inventory could not complete.", 65);
      }
    }
    results.push(inspectDeltaSourceMatches(rule, candidate, raw, entries));
  }
  return results;
}

export async function auditDeltaPruneInventory(
  candidate: string,
  rawPolicy: string,
  targetBranch: string
): Promise<void> {
  if (!shaPattern.test(candidate)) throw new CliError("Invalid Delta pruning revision.", 65);
  if (!["main", "dev", "next"].includes(targetBranch)) {
    throw new CliError("Invalid Delta pruning target branch.", 65);
  }
  const { policy, digest } = parseDeltaPrunePolicy(rawPolicy, Date.now());
  const root = mkdtempSync(join(tmpdir(), "aw-delta-prune-"));
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  };
  try {
    await runCommand("git", ["init", "--bare", "-q", root], { env, timeoutMs: 30_000 });
    await runCommand(
      "git",
      [
        "-C",
        root,
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-recurse-submodules",
        "--depth=1",
        "https://github.com/fongap-labs/delta.git",
        candidate,
      ],
      { env, timeoutMs: 180_000 }
    );
    const actual = await runText(
      "git",
      ["-C", root, "rev-parse", "--verify", candidate + "^{commit}"],
      {
        env,
        timeoutMs: 30_000,
      }
    );
    if (actual !== candidate) throw new CliError("Delta pruning revision mismatch.", 65);
    const tree = await runCommand("git", ["-C", root, "ls-tree", "-r", "-z", candidate], {
      env,
      timeoutMs: 30_000,
    });
    const entries = parseDeltaPruneTree(tree.toString("utf8"));
    const manifests = new Map<string, string>();
    const selected = entries.filter(
      (entry) =>
        (entry.path === "package.json" || entry.path.endsWith("/package.json")) &&
        entry.kind === "blob" &&
        ["100644", "100755"].includes(entry.mode)
    );
    for (let start = 0; start < selected.length; start += 8) {
      await Promise.all(
        selected.slice(start, start + 8).map(async (entry) => {
          const content = await runCommand("git", ["-C", root, "cat-file", "blob", entry.sha], {
            env,
            maxBuffer: 1024 * 1024,
            timeoutMs: 10_000,
          });
          manifests.set(entry.path, content.toString("utf8"));
        })
      );
    }
    const findings = inspectDeltaPruneInventory(policy, entries, manifests, targetBranch);
    const sourceRules = await auditDeltaSourceRules(root, candidate, policy, entries, env);
    const deniedSourceCount = sourceRules.reduce((sum, rule) => sum + rule.denied, 0);
    console.log(
      JSON.stringify({
        check: "delta-prune-static-inventory",
        candidate,
        targetBranch,
        projectRoot: policy.branchProjectRoots?.[targetBranch] ?? null,
        policyDigest: digest,
        manifestCount: manifests.size,
        findings,
        sourcePrivacy: { configured: sourceRules.length > 0, rules: sourceRules },
        closure: describeDeltaPruneClosure(policy, manifests, targetBranch),
      })
    );
    if (deniedSourceCount > 0) {
      throw new CliError(
        "Delta source privacy inventory denied " + deniedSourceCount + " reference(s).",
        65
      );
    }
    if (findings.length > 0) {
      throw new CliError(
        "Delta static pruning inventory denied " + findings.length + " item(s).",
        65
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
