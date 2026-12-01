import { posix } from "node:path";
import { CliError, handleError, isMain, runCommand } from "./runtime-command.ts";

// Offline integrity checks only: never contact a registry or run target install scripts.
// This is a supply-chain preflight, not a replacement for a vulnerability database scan.
export function inspectNpmLock(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CliError("Invalid npm lockfile root.", 65);
  }
  const lock = value as Record<string, unknown>;
  if (![2, 3].includes(lock.lockfileVersion as number)) {
    throw new CliError("Unsupported npm lockfile version.", 65);
  }
  if (!lock.packages || typeof lock.packages !== "object" || Array.isArray(lock.packages)) {
    throw new CliError("npm lockfile package index is missing.", 65);
  }
  const packages = Object.entries(lock.packages as Record<string, unknown>);
  if (packages.length > 100_000) {
    throw new CliError("npm lockfile exceeds the analysis budget.", 65);
  }
  const violations: string[] = [];
  for (const [name, item] of packages) {
    if (!name || !item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (entry.link === true || entry.inBundle === true) continue;
    const resolved = entry.resolved;
    if (resolved === undefined) continue;
    if (typeof resolved !== "string") {
      violations.push("invalid-resolution");
      continue;
    }
    // file/workspace links are not remote fetches and do not need registry integrity.
    if (resolved.startsWith("file:") || resolved.startsWith("link:")) continue;
    let url: URL;
    try {
      url = new URL(resolved.replace(/^git\+/, ""));
    } catch {
      violations.push("unparseable-resolution");
      continue;
    }
    if (url.password || (url.username && url.protocol !== "ssh:" && !resolved.startsWith("git+"))) {
      violations.push("embedded-registry-credentials");
    }
    if (url.protocol === "http:") violations.push("insecure-registry-transport");
    if (url.protocol !== "https:" && url.protocol !== "ssh:") {
      violations.push("unsupported-remote-transport");
    }
    if (
      url.protocol === "https:" &&
      !resolved.startsWith("git+") &&
      (typeof entry.integrity !== "string" ||
        !/^(?:sha512|sha384|sha256)-[A-Za-z0-9+/=]+$/.test(entry.integrity))
    ) {
      violations.push("missing-lockfile-integrity");
    }
    if (
      (resolved.startsWith("git+") || url.protocol === "ssh:") &&
      !/#[a-f0-9]{40}(?:$|[?&])/i.test(resolved)
    ) {
      violations.push("unlocked-git-revision");
    }
  }
  return [...new Set(violations)].sort();
}

export async function checkChangedNpmLocks(
  root: string,
  base: string,
  head: string
): Promise<string[]> {
  if (!/^[a-f0-9]{40}$/.test(base) || !/^[a-f0-9]{40}$/.test(head)) {
    throw new CliError("Dependency gate requires full commit SHAs.", 64);
  }
  const diff = await runCommand(
    "git",
    ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", base, head, "--"],
    { cwd: root }
  );
  const changedPaths = diff.toString("utf8");
  if (!Buffer.from(changedPaths).equals(diff)) {
    throw new CliError("Dependency change paths are not valid UTF-8.", 65);
  }
  const dirs = new Set<string>();
  for (const path of changedPaths.split("\0")) {
    if (/(^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json)$/.test(path)) {
      dirs.add(posix.dirname(path));
    }
  }
  if (dirs.size === 0) return [];
  const candidates = [...dirs].map((dir): [string, string] => [
    posix.join(dir, "npm-shrinkwrap.json"),
    posix.join(dir, "package-lock.json"),
  ]);
  const tree = await runCommand(
    "git",
    ["--literal-pathspecs", "ls-tree", "--full-tree", "-z", head, "--", ...candidates.flat()],
    { cwd: root }
  );
  const entries = new Map<string, { mode: string; type: string; sha: string }>();
  for (const entry of tree.toString("utf8").split("\0")) {
    if (!entry) continue;
    const match = /^(\d+) (\S+) ([a-f0-9]{40})\t([\s\S]+)$/.exec(entry);
    const [, mode, type, sha, path] = match ?? [];
    if (!mode || !type || !sha || !path || entries.has(path)) {
      throw new CliError("Dependency lockfile tree entry is invalid.", 65);
    }
    entries.set(path, { mode, type, sha });
  }
  const findings: string[] = [];
  const inspected = new Set<string>();
  for (const [preferred, alternate] of candidates) {
    const entry = entries.get(preferred) ?? entries.get(alternate);
    if (!entry) continue;
    if (entry.type !== "blob" || !["100644", "100755"].includes(entry.mode)) {
      throw new CliError("Dependency lockfile is not a regular Git blob.", 65);
    }
    if (inspected.has(entry.sha)) continue;
    const content = await runCommand("git", ["cat-file", "blob", entry.sha], { cwd: root });
    let lock: unknown;
    try {
      lock = JSON.parse(content.toString("utf8"));
    } catch {
      throw new CliError("npm lockfile is malformed.", 65);
    }
    findings.push(...inspectNpmLock(lock));
    inspected.add(entry.sha);
  }
  return [...new Set(findings)].sort();
}

async function main(): Promise<void> {
  const [root = "", base = "", head = ""] = process.argv.slice(2);
  if (!root || !base || !head) {
    throw new CliError(
      "Usage: dependency-lock-integrity.ts <target-root> <base-sha> <head-sha>",
      64
    );
  }
  const findings = await checkChangedNpmLocks(root, base, head);
  for (const code of findings) {
    console.error(`::error::Dependency integrity violation [${code}]; source details suppressed.`);
  }
  if (findings.length) {
    throw new CliError(`Dependency integrity gate failed (${findings.length} categories).`, 1);
  }
  console.log("Dependency integrity gate passed (offline npm lockfile preflight).");
}

if (isMain(import.meta.url)) {
  main().catch((error: unknown) => {
    handleError(
      error instanceof CliError && error.message.startsWith("Dependency integrity gate failed")
        ? error
        : new CliError("Dependency integrity verification failed; source details suppressed.", 65)
    );
  });
}
