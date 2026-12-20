import { readFile, writeFile } from "node:fs/promises";

const [reportPath, policyPath, source, distributionSha256, reason] = process.argv.slice(2);
const eligibleRules = new Set([
  "privacy-email-address",
  "privacy-unix-home-path",
  "privacy-windows-home-path",
  "privacy-local-file-uri",
]);
const sha256Pattern = /^[0-9a-f]{64}$/;

function fail(message) {
  console.error(`Privacy allowlist candidate refused: ${message}`);
  process.exit(1);
}

if (!reportPath || !policyPath || !source || !distributionSha256 || !reason) {
  fail("usage: propose-artifact-privacy-allowlist.mjs <report> <policy> <source> <distribution-sha256> <reason>");
}
if (!sha256Pattern.test(distributionSha256)) fail("distribution SHA-256 must be lowercase hexadecimal");
if (source.length > 240 || /[\r\n\0]/.test(source)) fail("source description is invalid");
if (reason.length > 500 || /[\r\n\0]/.test(reason)) fail("reason is invalid");

let report;
let policy;
try {
  report = JSON.parse(await readFile(reportPath, "utf8"));
  policy = JSON.parse(await readFile(policyPath, "utf8"));
} catch {
  fail("report or policy is not valid JSON");
}
if (report?.schema_version !== 1 || report.truncated !== false || !Array.isArray(report.details) || report.details.length === 0) {
  fail("diagnostic report is empty, truncated, or has an unsupported schema");
}
if (policy?.schema_version !== 3 || !Array.isArray(policy.artifact_context_allowlist)) {
  fail("security policy has an unsupported schema");
}

const grouped = new Map();
for (const finding of report.details) {
  const rule = finding?.rule;
  // Opaque assets are scanned and reported as inventory metadata. They are not
  // privacy matches and have no content/context fingerprints to allowlist.
  // Keep the release privacy gate authoritative for real findings, but do not
  // let this informational row prevent a candidate from being generated.
  if (rule === "opaque-unverified") continue;
  if (!eligibleRules.has(rule)) {
    fail(`report contains a rule that requires investigation (${String(rule)})`);
  }
  if (finding.source !== "content" || !sha256Pattern.test(finding.content_sha256 ?? "")) {
    fail(`finding for ${rule} lacks an exact scanned-file digest`);
  }
  if (!Array.isArray(finding.context_sha256) || finding.context_sha256.length === 0 ||
      finding.context_sha256.some((digest) => !sha256Pattern.test(digest))) {
    fail(`finding for ${rule} lacks valid context fingerprints`);
  }
  const key = `${rule}:${finding.content_sha256}`;
  const contexts = grouped.get(key) ?? { rule, content_sha256: finding.content_sha256, contexts: new Set() };
  for (const digest of finding.context_sha256) contexts.contexts.add(digest);
  grouped.set(key, contexts);
}

const existing = policy.artifact_context_allowlist;
const additions = [];
for (const candidate of grouped.values()) {
  const currentContexts = new Set(existing
    .filter((entry) => entry.rule === candidate.rule &&
      entry.distribution_sha256 === distributionSha256 &&
      entry.content_sha256 === candidate.content_sha256)
    .flatMap((entry) => entry.context_sha256 ?? []));
  const contextSha256 = [...candidate.contexts].filter((digest) => !currentContexts.has(digest)).sort();
  if (contextSha256.length === 0) continue;
  additions.push({
    rule: candidate.rule,
    source,
    distribution_sha256: distributionSha256,
    content_sha256: candidate.content_sha256,
    reason,
    context_sha256: contextSha256,
  });
}
if (additions.length === 0) fail("all candidate fingerprints are already recorded");

policy.artifact_context_allowlist.push(...additions);
await writeFile(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { flag: "w" });
const summary = additions.map(({ rule, content_sha256, context_sha256 }) => ({
  rule,
  content_sha256,
  context_count: context_sha256.length,
}));
console.log(JSON.stringify({ entries_added: additions.length, findings_grouped: summary }, null, 2));
