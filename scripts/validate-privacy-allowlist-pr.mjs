import { execFileSync } from "node:child_process";

const [baseSha, headSha] = process.argv.slice(2);
const shaPattern = /^[0-9a-f]{40}$/;
const digestPattern = /^[0-9a-f]{64}$/;
const allowedRules = new Set([
  "privacy-email-address",
  "privacy-unix-home-path",
  "privacy-windows-home-path",
  "privacy-local-file-uri",
]);

function refuse(message) {
  console.error(`Privacy allowlist PR refused: ${message}`);
  process.exit(1);
}

if (!shaPattern.test(baseSha ?? "") || !shaPattern.test(headSha ?? "")) {
  refuse("invalid immutable PR commit identity");
}

let changedPaths;
try {
  changedPaths = execFileSync("git", ["diff", "--name-only", `${baseSha}...${headSha}`], { encoding: "utf8" })
    .trim().split(/\r?\n/).filter(Boolean);
} catch {
  refuse("cannot inspect PR file changes");
}
if (changedPaths.length !== 1 || changedPaths[0] !== "policies/security.json") {
  refuse("PR must change only policies/security.json");
}

function readPolicy(revision) {
  try {
    return JSON.parse(execFileSync("git", ["show", `${revision}:policies/security.json`], { encoding: "utf8" }));
  } catch {
    refuse(`cannot read security policy at ${revision}`);
  }
}

const before = readPolicy(baseSha);
const after = readPolicy(headSha);
const original = before?.artifact_context_allowlist;
const updated = after?.artifact_context_allowlist;
if (before?.schema_version !== 3 || after?.schema_version !== 3 ||
    !Array.isArray(original) || !Array.isArray(updated) || updated.length <= original.length) {
  refuse("policy schema is invalid or no candidate entries were added");
}
const beforeWithoutAllowlist = structuredClone(before);
const afterWithoutAllowlist = structuredClone(after);
beforeWithoutAllowlist.artifact_context_allowlist = [];
afterWithoutAllowlist.artifact_context_allowlist = [];
if (JSON.stringify(afterWithoutAllowlist) !== JSON.stringify(beforeWithoutAllowlist)) {
  refuse("only artifact_context_allowlist may change");
}
if (original.some((entry, index) => JSON.stringify(entry) !== JSON.stringify(updated[index]))) {
  refuse("existing allowlist entries were changed or removed");
}

const additions = updated.slice(original.length);
for (const entry of additions) {
  if (!entry || !allowedRules.has(entry.rule) || typeof entry.source !== "string" ||
      entry.source.trim().length === 0 || entry.source.length > 240 ||
      !digestPattern.test(entry.distribution_sha256 ?? "") ||
      !digestPattern.test(entry.content_sha256 ?? "") ||
      typeof entry.reason !== "string" || entry.reason.trim().length === 0 ||
      entry.reason.length > 500 || !Array.isArray(entry.context_sha256) ||
      entry.context_sha256.length === 0 || entry.context_sha256.some((digest) => !digestPattern.test(digest))) {
    refuse("candidate entries must be exact-file, low-risk privacy findings with valid source metadata");
  }
}

console.log(`Validated ${additions.length} append-only low-risk privacy allowlist entries for ${headSha}.`);
