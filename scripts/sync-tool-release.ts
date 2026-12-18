import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findDefaultBranch } from "./branch-publication-policy.ts";
import { hasVerifiedCiEvidence } from "./ci-evidence.ts";
import { requireStatusToken } from "./control-token.ts";
import {
  decodeGithubContent,
  type GithubReader,
  getGithubJsonIfExists,
  getJsonArray,
  getJsonString,
  isJsonRecord,
  statusAwareReader,
} from "./github-api.ts";
import { sha256File } from "./lib/stream-file-hash.ts";
import { appendLines, CliError, handleError, isMain, readJson } from "./runtime-command.ts";

/** The exact governed source line for a distribution repository. */
function sourceBranchOf(repository: string): string {
  const branch = findDefaultBranch(repository);
  if (!branch) {
    throw new CliError(`Repository has no governed branch policy: ${repository}.`, 65);
  }
  return branch;
}

type ToolMetadata = {
  schema_version: "1";
  release_key: string;
  source_repository: string;
  release_channel: "stable";
  platform: string;
  arch: string;
  upstream_asset: string;
  checksum_asset: string;
  license_path: string;
  license_expression: string;
};

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return (
    actual.length === expected.length && actual.every((item, index) => item === expected[index])
  );
}

async function matchingToolRelease(
  reader: GithubReader,
  repository: string,
  tag: string,
  product: string,
  sha: string
): Promise<boolean> {
  const release = await getGithubJsonIfExists(
    `repos/${repository}/releases/tags/${tag}`,
    (path) => reader.get(path)
  );
  if (release === undefined) return false;
  const body = getJsonString(release, "body").split(/\r?\n/);
  if (
    !isJsonRecord(release) || release.draft !== false || release.prerelease !== false ||
    getJsonString(release, "tag_name") !== tag || !body.includes(`Product: ${product}`) ||
    !body.includes(`Source: https://github.com/${repository}/commit/${sha}`)
  ) {
    throw new CliError(`Existing ${repository}@${tag} conflicts with the requested tool or source.`, 65);
  }
  return true;
}

export function parseToolMetadata(value: unknown): ToolMetadata {
  const keys = [
    "arch",
    "checksum_asset",
    "license_expression",
    "license_path",
    "platform",
    "release_channel",
    "release_key",
    "schema_version",
    "source_repository",
    "upstream_asset",
  ] as const;
  if (
    !isJsonRecord(value) ||
    !exactKeys(value, keys) ||
    value.schema_version !== "1" ||
    value.release_channel !== "stable" ||
    typeof value.release_key !== "string" ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.release_key) ||
    typeof value.source_repository !== "string" ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value.source_repository) ||
    typeof value.platform !== "string" ||
    !/^[a-z0-9][a-z0-9-]*$/.test(value.platform) ||
    typeof value.arch !== "string" ||
    !/^[a-z0-9][a-z0-9-]*$/.test(value.arch) ||
    typeof value.upstream_asset !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value.upstream_asset) ||
    typeof value.checksum_asset !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value.checksum_asset) ||
    typeof value.license_path !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value.license_path) ||
    value.license_path.includes("..") ||
    typeof value.license_expression !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9.+() -]*$/.test(value.license_expression)
  ) {
    throw new CliError("tool distribution metadata is invalid.", 65);
  }
  return value as ToolMetadata;
}

/**
 * A tool whose upstream is a plain HTTPS file rather than a GitHub Release, such as the CRAN R
 * source tarball. The version and the SHA-256 are pinned here: the upstream publishes no checksum
 * file this job could trust. The metadata lives in the distribution repository, so the pin is
 * reviewed there and gated by its CI Evidence.
 */
export type UrlToolMetadata = {
  schema_version: "1";
  release_key: string;
  platform: string;
  arch: string;
  upstream_url: string;
  upstream_version: string;
  upstream_asset: string;
  upstream_sha256: string;
  license_expression: string;
};

function isHttpsFileUrl(text: string, asset: string): boolean {
  try {
    const url = new URL(text);
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.hash === "" &&
      decodeURIComponent(url.pathname.split("/").pop() ?? "") === asset
    );
  } catch {
    return false;
  }
}

export function parseUrlToolMetadata(value: unknown): UrlToolMetadata {
  const keys = [
    "arch",
    "license_expression",
    "platform",
    "release_key",
    "schema_version",
    "upstream_asset",
    "upstream_sha256",
    "upstream_url",
    "upstream_version",
  ] as const;
  if (
    !isJsonRecord(value) ||
    !exactKeys(value, keys) ||
    value.schema_version !== "1" ||
    typeof value.release_key !== "string" ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.release_key) ||
    typeof value.platform !== "string" ||
    !/^[a-z0-9][a-z0-9-]*$/.test(value.platform) ||
    typeof value.arch !== "string" ||
    !/^[a-z0-9][a-z0-9-]*$/.test(value.arch) ||
    typeof value.upstream_asset !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value.upstream_asset) ||
    typeof value.upstream_url !== "string" ||
    !isHttpsFileUrl(value.upstream_url, value.upstream_asset) ||
    typeof value.upstream_version !== "string" ||
    !/^[0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?$/.test(value.upstream_version) ||
    typeof value.upstream_sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(value.upstream_sha256) ||
    /^0+$/.test(value.upstream_sha256) ||
    typeof value.license_expression !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9.+() -]*$/.test(value.license_expression)
  ) {
    throw new CliError("tool distribution metadata is invalid.", 65);
  }
  return value as UrlToolMetadata;
}

/**
 * Whether GitHub reports a valid signature on the commit. A release tag points at its commit, so
 * a release made from an unsigned commit would not show as verified.
 */
export function isVerifiedCommit(commit: unknown): boolean {
  if (!isJsonRecord(commit) || !isJsonRecord(commit.commit)) {
    return false;
  }
  const verification = commit.commit.verification;
  return isJsonRecord(verification) && verification.verified === true;
}

export function toolVersionArgument(value: string | undefined): string {
  if (!value || !/^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(value)) {
    throw new CliError("A complete stable version is required for tool publication.", 64);
  }
  return value.slice(1);
}

export function checksumForAsset(text: string, asset: string): string {
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(/^([A-Fa-f0-9]{64})\s+\*?(.+)$/);
    if (match && match[2] === asset) {
      return (match[1] ?? "").toLowerCase();
    }
  }
  throw new CliError(`No valid upstream SHA256 was found for ${asset}.`, 66);
}

async function repositoryJson(
  reader: GithubReader,
  repository: string,
  path: string,
  ref: string
): Promise<unknown> {
  const response = await reader.get(
    `repos/${repository}/contents/${path}?ref=${encodeURIComponent(ref)}`
  );
  try {
    return JSON.parse(decodeGithubContent(response)) as unknown;
  } catch {
    throw new CliError(`Repository JSON is invalid: ${repository}/${path}.`, 65);
  }
}

async function downloadFile(url: string, path: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);
    try {
      const response = await fetch(url, { redirect: "follow", signal: controller.signal });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      await writeFile(path, Buffer.from(await response.arrayBuffer()));
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, (attempt + 1) * 2_000));
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

/**
 * The changelog entry of a mirror release. Every mirror carries its own entry, so publishing one
 * upstream version never depends on another tool's pending entries or on a human-written fragment.
 */
export function mirrorChangelogEntries(upstream: string): string[] {
  return [`新增: 同步 ${upstream}，SHA-256 已校验。`];
}

type UrlSyncInput = {
  version: string;
  reader: GithubReader;
  entry: unknown;
  distributionRepository: string;
  metadataPath: string;
  sourceSha: string;
  artifactDir: string;
  artifactRepository: string;
  artifactRunId: number;
};

/**
 * Mirror a pinned HTTPS upstream file. The download must match the SHA-256 in the distribution
 * repository's metadata; a mismatch fails the job and nothing is published.
 */
async function syncUrlRelease(input: UrlSyncInput): Promise<void> {
  const { reader, entry, distributionRepository, sourceSha } = input;
  const metadata = parseUrlToolMetadata(
    await repositoryJson(reader, distributionRepository, input.metadataPath, sourceSha)
  );
  const version = metadata.upstream_version;
  if (version !== input.version) {
    throw new CliError("Requested version differs from the pinned upstream version.", 65);
  }
  const targetTag = `v${version}`;
  const artifactName = `${metadata.release_key}-release`;
  const sourceOutputs = [
    `source_repository=${distributionRepository}`,
    `source_branch=${sourceBranchOf(distributionRepository)}`,
    `source_sha=${sourceSha}`,
    `artifact_name=${artifactName}`,
  ];

  if (
    await matchingToolRelease(reader, distributionRepository, targetTag, metadata.release_key, sourceSha)
  ) {
    await appendLines(process.env.GITHUB_OUTPUT, ["publish=false", ...sourceOutputs]);
    await appendLines(process.env.GITHUB_STEP_SUMMARY, [
      "## Tool distribution sync",
      "",
      `- upstream: ${metadata.upstream_url}`,
      `- target: ${distributionRepository}@${targetTag}`,
      "- result: already published",
    ]);
    return;
  }

  await rm(input.artifactDir, { recursive: true, force: true });
  await mkdir(input.artifactDir, { recursive: true });
  const assetPath = join(input.artifactDir, metadata.upstream_asset);
  await downloadFile(metadata.upstream_url, assetPath);
  const actualChecksum = await sha256File(assetPath);
  if (actualChecksum !== metadata.upstream_sha256) {
    throw new CliError(`${metadata.upstream_asset} checksum verification failed.`, 66);
  }

  const manifest = {
    schema_version: "1",
    target_repository: distributionRepository,
    release_key: metadata.release_key,
    version,
    release_name: getJsonString(entry, "name") || metadata.release_key,
    release_notes: `Verified mirror of ${metadata.upstream_url} (SHA-256 ${actualChecksum}).`,
    changelog_entries: mirrorChangelogEntries(
      `CRAN 上游文件 ${metadata.upstream_asset}（版本 ${version}）`
    ),
    prerelease: false,
    license: {
      expression: metadata.license_expression,
    },
    assets: [{ name: metadata.upstream_asset, sha256: actualChecksum }],
  };
  const provenance = {
    schema_version: "1",
    source_repository: distributionRepository,
    source_sha: sourceSha,
    artifact_repository: input.artifactRepository,
    artifact_run_id: input.artifactRunId,
  };
  await writeFile(
    join(input.artifactDir, "release-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8"
  );
  await writeFile(
    join(input.artifactDir, "release-provenance.json"),
    `${JSON.stringify(provenance, null, 2)}\n`,
    "utf8"
  );

  await appendLines(process.env.GITHUB_OUTPUT, ["publish=true", ...sourceOutputs]);
  await appendLines(process.env.GITHUB_STEP_SUMMARY, [
    "## Tool distribution sync",
    "",
    `- upstream: ${metadata.upstream_url}`,
    `- source metadata: ${distributionRepository}@${sourceSha}`,
    `- artifact: ${input.artifactRepository}@run-${input.artifactRunId}/${artifactName}`,
    `- target: ${distributionRepository}@${targetTag}`,
  ]);
}

/**
 * The catalog key of the tool to sync. It is always given explicitly; there is no default tool,
 * so a sync can never pick a tool by accident.
 */
export function toolKeyArgument(value: string | undefined): string {
  if (!value || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)) {
    throw new CliError("Usage: sync-tool-release.ts <review-policy> <artifact-dir> <tool-key>", 64);
  }
  return value;
}

async function main(): Promise<void> {
  const policyPath = process.argv[2] ?? "policies/review.json";
  const artifactDir = process.argv[3] ?? "";
  if (!artifactDir) {
    throw new CliError("Usage: sync-tool-release.ts <review-policy> <artifact-dir> <tool-key>", 64);
  }
  const toolKey = toolKeyArgument(process.argv[4]);
  const requestedVersion = toolVersionArgument(process.argv[5]);

  const controlToken = process.env.AW_CONTROL_TOKEN ?? "";
  const statusToken = requireStatusToken();
  const apiUrl = process.env.GITHUB_API_URL ?? "https://api.github.com";
  const artifactRepository = process.env.GITHUB_REPOSITORY ?? "";
  const artifactRunId = Number(process.env.GITHUB_RUN_ID ?? "");
  if (
    !controlToken ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(artifactRepository) ||
    !Number.isInteger(artifactRunId) ||
    artifactRunId < 1
  ) {
    throw new CliError("Tool sync runtime identity is invalid.", 77);
  }

  const policy = await readJson(policyPath);
  const engine = isJsonRecord(policy) && isJsonRecord(policy.engine) ? policy.engine : {};
  const distributionRepository = getJsonString(engine, "repository");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(distributionRepository)) {
    throw new CliError("Review engine catalog location is invalid.", 65);
  }

  const reader = statusAwareReader(apiUrl, controlToken, statusToken);
  const repository = await reader.get(`repos/${distributionRepository}`);
  const defaultBranch = getJsonString(repository, "default_branch");
  const commit = await reader.get(`repos/${distributionRepository}/commits/${defaultBranch}`);
  const sourceSha = getJsonString(commit, "sha");
  if (!/^[0-9a-f]{40}$/.test(sourceSha)) {
    throw new CliError("Distribution repository default HEAD is invalid.", 65);
  }

  if (!isVerifiedCommit(commit)) {
    await appendLines(process.env.GITHUB_OUTPUT, [
      "publish=false",
      `source_repository=${distributionRepository}`,
      `source_branch=${sourceBranchOf(distributionRepository)}`,
      `source_sha=${sourceSha}`,
    ]);
    await appendLines(process.env.GITHUB_STEP_SUMMARY, [
      "## Tool distribution sync",
      "",
      `- source: ${distributionRepository}@${sourceSha}`,
      "- result: deferred until the default HEAD commit has a verified signature",
    ]);
    return;
  }

  const status = await reader.get(`repos/${distributionRepository}/commits/${sourceSha}/status`);
  const hasCiEvidence = await hasVerifiedCiEvidence(reader, status, {
    controlRepository: artifactRepository,
    targetRepository: distributionRepository,
    targetSha: sourceSha,
  });
  if (!hasCiEvidence) {
    await appendLines(process.env.GITHUB_OUTPUT, [
      "publish=false",
      `source_repository=${distributionRepository}`,
      `source_branch=${sourceBranchOf(distributionRepository)}`,
      `source_sha=${sourceSha}`,
    ]);
    await appendLines(process.env.GITHUB_STEP_SUMMARY, [
      "## Tool distribution sync",
      "",
      `- source: ${distributionRepository}@${sourceSha}`,
      "- result: deferred until CI Evidence is successful",
    ]);
    return;
  }

  const catalog = await repositoryJson(
    reader,
    distributionRepository,
    "tools/catalog.json",
    sourceSha
  );
  const tools = getJsonArray(catalog, "tools");
  const entry = tools.find((item) => isJsonRecord(item) && getJsonString(item, "key") === toolKey);
  if (!isJsonRecord(entry)) {
    throw new CliError(`Tool is not registered in the distribution catalog: ${toolKey}.`, 66);
  }
  const metadataPath = getJsonString(entry, "metadata");
  const catalogSource = getJsonString(entry, "source_repository");
  if (!/^tools\/[a-z0-9-]+\/[A-Za-z0-9._-]+$/.test(metadataPath)) {
    throw new CliError("Tool metadata path is invalid.", 65);
  }

  const distribution = getJsonString(entry, "distribution");
  if (distribution === "url") {
    await syncUrlRelease({
      version: requestedVersion,
      reader,
      entry,
      distributionRepository,
      metadataPath,
      sourceSha,
      artifactDir,
      artifactRepository,
      artifactRunId,
    });
    return;
  }
  if (distribution !== "github-release") {
    throw new CliError(`Tool distribution is not supported: ${toolKey}.`, 65);
  }

  const metadata = parseToolMetadata(
    await repositoryJson(reader, distributionRepository, metadataPath, sourceSha)
  );
  if (metadata.source_repository !== catalogSource) {
    throw new CliError("Tool catalog and metadata source repositories disagree.", 65);
  }

  const release = await reader.get(
    `repos/${metadata.source_repository}/releases/tags/v${requestedVersion}`
  );
  if (!isJsonRecord(release) || release.draft === true || release.prerelease === true ||
      getJsonString(release, "tag_name") !== `v${requestedVersion}`) {
    throw new CliError("The requested stable upstream release is unavailable.", 66);
  }
  const upstreamTag = getJsonString(release, "tag_name");
  const version = upstreamTag.slice(1);
  const targetTag = `v${version}`;
  const artifactName = `${metadata.release_key}-release`;

  if (
    await matchingToolRelease(reader, distributionRepository, targetTag, metadata.release_key, sourceSha)
  ) {
    await appendLines(process.env.GITHUB_OUTPUT, [
      "publish=false",
      `source_repository=${distributionRepository}`,
      `source_branch=${sourceBranchOf(distributionRepository)}`,
      `source_sha=${sourceSha}`,
      `artifact_name=${artifactName}`,
    ]);
    await appendLines(process.env.GITHUB_STEP_SUMMARY, [
      "## Tool distribution sync",
      "",
      `- upstream: ${metadata.source_repository}@${upstreamTag}`,
      `- target: ${distributionRepository}@${targetTag}`,
      "- result: already published",
    ]);
    return;
  }

  const assets = getJsonArray(release, "assets");
  const upstreamAsset = assets.find(
    (item) => isJsonRecord(item) && getJsonString(item, "name") === metadata.upstream_asset
  );
  const checksumAsset = assets.find(
    (item) => isJsonRecord(item) && getJsonString(item, "name") === metadata.checksum_asset
  );
  if (!isJsonRecord(upstreamAsset) || !isJsonRecord(checksumAsset)) {
    throw new CliError(`${upstreamTag} is missing required distribution assets.`, 66);
  }

  const assetUrl = getJsonString(upstreamAsset, "browser_download_url");
  const checksumUrl = getJsonString(checksumAsset, "browser_download_url");
  const assetDigest = getJsonString(upstreamAsset, "digest");
  if (!assetUrl || !checksumUrl) {
    throw new CliError("Upstream distribution URLs are missing.", 66);
  }

  await rm(artifactDir, { recursive: true, force: true });
  await mkdir(artifactDir, { recursive: true });
  const assetName = `${metadata.release_key}-${metadata.platform}-${metadata.arch}`;
  const assetPath = join(artifactDir, assetName);
  const checksumPath = join(artifactDir, "upstream-sha256sum.txt");
  const licenseName = `LICENSE.${metadata.release_key}`;
  const licensePath = join(artifactDir, licenseName);

  await downloadFile(assetUrl, assetPath);
  await downloadFile(checksumUrl, checksumPath);
  await downloadFile(
    `https://raw.githubusercontent.com/${metadata.source_repository}/${upstreamTag}/${metadata.license_path}`,
    licensePath
  );

  const expectedChecksum = checksumForAsset(
    await readFile(checksumPath, "utf8"),
    metadata.upstream_asset
  );
  const actualChecksum = await sha256File(assetPath);
  if (actualChecksum !== expectedChecksum) {
    throw new CliError(`${upstreamTag} checksum verification failed.`, 66);
  }
  if (assetDigest && actualChecksum !== assetDigest.replace(/^sha256:/, "").toLowerCase()) {
    throw new CliError(`${upstreamTag} GitHub asset digest mismatch.`, 66);
  }
  await rm(checksumPath, { force: true });

  const licenseChecksum = await sha256File(licensePath);
  const manifest = {
    schema_version: "1",
    target_repository: distributionRepository,
    release_key: metadata.release_key,
    version,
    release_name: getJsonString(entry, "name") || metadata.release_key,
    release_notes: `Verified mirror of ${metadata.source_repository} ${upstreamTag}.`,
    changelog_entries: mirrorChangelogEntries(
      `上游发布 ${metadata.source_repository} ${upstreamTag}`
    ),
    prerelease: false,
    license: {
      expression: metadata.license_expression,
      file: licenseName,
    },
    assets: [
      { name: assetName, sha256: actualChecksum },
      { name: licenseName, sha256: licenseChecksum },
    ],
  };
  const provenance = {
    schema_version: "1",
    source_repository: distributionRepository,
    source_sha: sourceSha,
    artifact_repository: artifactRepository,
    artifact_run_id: artifactRunId,
  };

  await writeFile(
    join(artifactDir, "release-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8"
  );
  await writeFile(
    join(artifactDir, "release-provenance.json"),
    `${JSON.stringify(provenance, null, 2)}\n`,
    "utf8"
  );

  await appendLines(process.env.GITHUB_OUTPUT, [
    "publish=true",
    `source_repository=${distributionRepository}`,
    `source_branch=${sourceBranchOf(distributionRepository)}`,
    `source_sha=${sourceSha}`,
    `artifact_name=${artifactName}`,
  ]);
  await appendLines(process.env.GITHUB_STEP_SUMMARY, [
    "## Tool distribution sync",
    "",
    `- upstream: ${metadata.source_repository}@${upstreamTag}`,
    `- source metadata: ${distributionRepository}@${sourceSha}`,
    `- artifact: ${artifactRepository}@run-${artifactRunId}/${artifactName}`,
    `- target: ${distributionRepository}@${targetTag}`,
  ]);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
