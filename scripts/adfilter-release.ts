import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  decodeGithubContent, getGithubJson, getGithubJsonIfExists, getJsonString, isJsonRecord,
} from "./github-api.ts";
import { assertMatchingPublishedRelease } from "./release-published-replay.ts";
import { appendLines, CliError, handleError, isMain, readJson } from "./runtime-command.ts";

const distribution = "fongap-labs/external-vault";
const control = "fongap-labs/action-worker";
const outputPath = "output/adfilter";
const contextSource = "AdFilter public rule contexts";
const hex = /^[0-9a-f]{64}$/;
const fullSha = /^[0-9a-f]{40}$/;

type Asset = { name: string; sha256: string };
type AdfilterManifest = {
  schema_version: "1";
  target_repository: string;
  release_key: "adfilter";
  version: string;
  release_name: string;
  release_notes: string;
  prerelease: false;
  license: { expression: "GPL-3.0-only"; file: "LICENSE" };
  assets: Asset[];
};

function fail(message: string): never {
  throw new CliError(message, 65);
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function assertAdfilterTask(env: NodeJS.ProcessEnv): void {
  if (env.SOURCE_REPOSITORY !== "fongap-labs/internal-vault" || env.PROJECT !== "AdFilter" ||
      env.TASK_SOURCE_PRIVATE !== "true" || env.TARGET_REPOSITORY !== distribution ||
      env.DEST_DIR !== outputPath || env.GITHUB_REPOSITORY !== control) {
    fail("AdFilter release preparation requires the exact approved task publication scope.");
  }
}

export function adfilterIdentity(bytes: Buffer, now = new Date()) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const lines = text.split(/\r?\n/);
  if (lines[0] !== "[Adblock Plus 2.0]" || text.includes("\0")) {
    fail("AdFilter rule file is invalid.");
  }
  const header = (name: string) => {
    const matches = lines.filter(line => line.startsWith(`! ${name}:`));
    if (matches.length !== 1) fail("AdFilter requires exactly one version, date and count header.");
    return matches[0]!.slice(name.length + 3).trim();
  };
  const updated = header("Updated");
  const dateMatch = /^(\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}) UTC$/.exec(updated);
  if (!dateMatch) fail("AdFilter generation timestamp is not a valid UTC header.");
  const [, dayText, monthText, yearText, hourText, minuteText] = dateMatch;
  const year = Number(yearText);
  const month = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"].indexOf(monthText!) + 1;
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const instant = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (instant.getUTCFullYear() !== year || instant.getUTCMonth() + 1 !== month ||
      instant.getUTCDate() !== day || instant.getUTCHours() !== hour ||
      instant.getUTCMinutes() !== minute || instant > now || year < 2000) {
    fail("AdFilter generation timestamp is invalid or in the future.");
  }
  const date = `${yearText}${String(month).padStart(2, "0")}${dayText}`;
  const versionHeader = header("Version");
  if (versionHeader !== date && versionHeader !== date.slice(2)) {
    fail("AdFilter version does not match its actual UTC generation date.");
  }
  const countHeader = header("Count");
  if (!/^(?:[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)$/.test(countHeader)) {
    fail("AdFilter rule count is invalid.");
  }
  const count = Number(countHeader.replaceAll(",", ""));
  const actual = lines.filter(line => line.trim() && !line.startsWith("!") && !line.startsWith("[Adblock")).length;
  if (!Number.isSafeInteger(count) || count !== actual) fail("AdFilter rule count differs from the generated file.");
  return { date, version: `${year}.${month}.${day}`, updated, count };
}

async function safeBytes(path: string): Promise<Buffer> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 50 * 1024 * 1024) {
    fail("AdFilter input is not an approved regular file.");
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.nlink !== 1 || current.size !== stat.size) {
      fail("AdFilter input changed during validation.");
    }
    const bytes = await handle.readFile();
    if (bytes.length !== current.size) fail("AdFilter input changed during validation.");
    return bytes;
  } finally {
    await handle.close();
  }
}

async function prepare(root: string, artifact: string) {
  assertAdfilterTask(process.env);
  const catalog = await readJson(join(root, "tools/catalog.json"));
  const meta = await readJson(join(root, "tools/adfilter/tool.json"));
  if (!isJsonRecord(catalog) || !Array.isArray(catalog.tools) ||
      catalog.tools.filter(item => isJsonRecord(item) && item.key === "adfilter").length !== 1 ||
      !catalog.tools.some(item => isJsonRecord(item) && item.key === "adfilter" &&
        item.source_repository === distribution && item.distribution === "task-output" &&
        item.metadata === "tools/adfilter/tool.json") ||
      !isJsonRecord(meta) || meta.schema_version !== "1" || meta.release_key !== "adfilter" ||
      meta.source_repository !== distribution || meta.version_scheme !== "utc-date" || meta.release_channel !== "stable" ||
      meta.asset !== "adfilter.txt" || meta.checksum_asset !== "adfilter.txt.sha256" || meta.license_path !== "output/adfilter/LICENSE" ||
      meta.license_metadata_path !== "output/adfilter/adfilter.txt.license" ||
      meta.attribution_path !== "THIRD_PARTY_NOTICES.md" || meta.license_expression !== "GPL-3.0-only" ||
      (meta.storage !== undefined && meta.storage !== "release")) {
    fail("AdFilter registered distribution metadata is missing or invalid.");
  }
  const path = join(root, outputPath, "adfilter.txt");
  const payloadDir = process.env.PAYLOAD_DIR ?? "";
  if (!payloadDir || (await readdir(payloadDir)).join("\n") !== "adfilter.txt") {
    fail("AdFilter publication must contain exactly the generated rule file.");
  }
  const bytes = await safeBytes(path);
  if (!bytes.equals(await safeBytes(join(payloadDir, "adfilter.txt")))) {
    fail("AdFilter publication differs from the approved staged bytes.");
  }
  const files = [
    ["adfilter.txt", bytes],
    ["LICENSE", await safeBytes(join(root, outputPath, "LICENSE"))],
    ["adfilter.txt.license", await safeBytes(join(root, outputPath, "adfilter.txt.license"))],
    ["THIRD_PARTY_NOTICES.md", await safeBytes(join(root, "THIRD_PARTY_NOTICES.md"))],
  ] as const;
  const identity = adfilterIdentity(files[0][1]);
  if (!files[1][1].toString("utf8").includes("Version 3, 29 June 2007") ||
      !files[2][1].toString("utf8").includes("SPDX-License-Identifier: GPL-3.0-only") ||
      !files[3][1].toString("utf8").includes("AdFilter data")) {
    fail("AdFilter license or upstream notice is missing.");
  }
  await mkdir(artifact);
  const manifest: AdfilterManifest = {
    schema_version: "1", target_repository: distribution, release_key: "adfilter",
    version: identity.version, release_name: `AdFilter ${identity.date}`,
    release_notes: `规则生成日期：${identity.updated}。实际规则数：${identity.count}。保留原许可及上游署名，详见附带文件。`,
    prerelease: false, license: { expression: "GPL-3.0-only", file: "LICENSE" },
    assets: [],
  };
  for (const [name, bytes] of files) {
    await writeFile(join(artifact, name), bytes, { flag: "wx" });
    manifest.assets.push({ name, sha256: sha256(bytes) });
  }
  const json = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(join(artifact, "release-manifest.json"), json, { flag: "wx" });
  await writeFile(join(root, outputPath, "release.json"), json);
  if (meta.storage === "release") await rm(path);
}

export function adfilterPrivacyPolicy(policy: unknown, digest: string): unknown {
  if (!isJsonRecord(policy) || policy.schema_version !== 3 ||
      !Array.isArray(policy.artifact_context_allowlist) || !hex.test(digest)) {
    fail("AdFilter release privacy policy is invalid.");
  }
  const additions = policy.artifact_context_allowlist.filter(entry =>
    isJsonRecord(entry) && entry.source === contextSource &&
    (entry.rule === "privacy-email-address" || entry.rule === "privacy-unix-home-path") &&
    typeof entry.content_sha256 === "string" && hex.test(entry.content_sha256) &&
    entry.distribution_sha256 === entry.content_sha256 &&
    Array.isArray(entry.context_sha256) && entry.context_sha256.length > 0 &&
    entry.context_sha256.every(value => typeof value === "string" && hex.test(value))
  ).map(entry => ({ ...entry, distribution_sha256: digest, content_sha256: digest }));
  if (!additions.length) fail("No reviewed AdFilter public rule contexts are configured.");
  return { ...policy, artifact_context_allowlist: [...policy.artifact_context_allowlist, ...additions] };
}

async function finalize(artifact: string, sourceSha: string, requestPath: string) {
  assertAdfilterTask(process.env);
  const run = Number(process.env.GITHUB_RUN_ID);
  const attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
  if (!fullSha.test(sourceSha) || !Number.isSafeInteger(run) || run < 1 ||
      !Number.isSafeInteger(attempt) || attempt < 1) fail("AdFilter publication source or attempt is invalid.");
  const manifest = await readJson(join(artifact, "release-manifest.json")) as AdfilterManifest;
  // A date tag cannot be overwritten. An already published identical asset set
  // with the exact verified release receipt is a successful no-op.
  const tag = `adfilter-v${manifest.version}`;
  const token = process.env.GH_TOKEN ?? "";
  if (!token) fail("AdFilter release requires the existing target read token.");
  const [existing, ref] = await Promise.all([
    getGithubJsonIfExists(`repos/${distribution}/releases/tags/${tag}`, path => getGithubJson(path, token)),
    getGithubJsonIfExists(`repos/${distribution}/git/ref/tags/${tag}`, path => getGithubJson(path, token)),
  ]);
  if (existing !== undefined || ref !== undefined) {
    const body = getJsonString(existing, "body");
    const sha = body.match(/^Source: https:\/\/github\.com\/fongap-labs\/external-vault\/commit\/([0-9a-f]{40})$/m)?.[1] ?? "";
    const existingRun = Number(body.match(/^Artifact run: https:\/\/github\.com\/fongap-labs\/action-worker\/actions\/runs\/([1-9]\d*)$/m)?.[1]);
    const requestId = body.match(/^Request: (adfilter-task-[1-9]\d*-[1-9]\d*)$/m)?.[1] ?? "";
    if (!fullSha.test(sha) || !Number.isSafeInteger(existingRun) || existingRun < 1 ||
        !requestId.startsWith(`adfilter-task-${existingRun}-`)) fail("Existing AdFilter date release has no verified receipt.");
    const publishedManifest = JSON.parse(decodeGithubContent(await getGithubJson(
      `repos/${distribution}/contents/${outputPath}/release.json?ref=${sha}`, token
    ))) as unknown;
    if (JSON.stringify(publishedManifest) !== JSON.stringify(manifest)) fail("Existing AdFilter date release differs from the generated content.");
    assertMatchingPublishedRelease(ref, existing, {
      repository: distribution, releaseKey: "adfilter", tag, sourceRepository: distribution,
      sourceSha: sha, artifactRepository: control, artifactRunId: existingRun, requestId,
      isPrerelease: false, sourceBranch: "main", assets: manifest.assets,
    });
    await appendLines(process.env.GITHUB_OUTPUT, ["publish=false"]);
    console.log("AdFilter date release already verified; no publication is needed.");
    return;
  }
  const provenance = {
    schema_version: "1", source_repository: distribution, source_branch: "main",
    source_sha: sourceSha, artifact_repository: control, artifact_run_id: run,
  };
  await writeFile(join(artifact, "release-provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`, { flag: "wx" });
  const request = { ...provenance, schema_version: "2", request_id: `adfilter-task-${run}-${attempt}`,
    requested_version: manifest.version, artifact_name: `adfilter-release-${run}-${attempt}` };
  await writeFile(requestPath, JSON.stringify({ event_type: "run-release", client_payload: request }, null, 2), { flag: "wx" });
  await appendLines(process.env.GITHUB_OUTPUT, ["publish=true"]);
}

async function main() {
  const [mode, first, second, third] = process.argv.slice(2);
  if (mode === "prepare" && first && second && !third) return prepare(first, second);
  if (mode === "finalize" && first && second && third) return finalize(first, second, third);
  if (mode === "privacy-policy" && first && second && third) {
    assertAdfilterTask(process.env);
    const digest = sha256(await safeBytes(join(first, "adfilter.txt")));
    const policy = adfilterPrivacyPolicy(await readJson(second), digest);
    await writeFile(third, JSON.stringify(policy), { flag: "wx" });
    return;
  }
  fail("Invalid AdFilter release preparation command.");
}
if (isMain(import.meta.url)) void main().catch(handleError);
