import { betaReleaseEnabled, readBetaReleasePolicy } from "./beta-release-authorization.ts";
import { verifyCurrentBetaSource } from "./beta-source-proof.ts";
import {
  assertBranchReleaseVersion,
  assertStablePublicationBranch,
  branchNameForRole,
  branchRoleOf,
  branchReleaseArtifactName,
  isStableWorkflowRef,
} from "./branch-publication-policy.ts";
import {
  centralCiWait,
  defaultControlRepository,
  requireVerifiedCiEvidence,
} from "./ci-evidence.ts";
import { isPinPublished, type JsonReader, readFileAt } from "./follow-github.ts";
import { isPinValueOf, parseFollowManifest, pinValueAt } from "./follow-pins.ts";
import { GithubReader, getJsonString, isJsonRecord } from "./github-api.ts";
import {
  type ContentReader,
  discoverProducts,
  isProductName,
  isRepositoryRelativePath,
  selectProduct,
} from "./product-discovery.ts";
import {
  assertPackagingRunner,
  type PackagingTarget,
  parsePackagingTarget,
  resolvePackagingNames,
} from "./release-packaging-target.ts";
import {
  hasRepositoryCapability,
  readRepositoryPolicyText,
  validateRepositoryCapability,
} from "./repository-policy.ts";
import { parseRunnerPolicy, type RunnerPolicy, resolveRunnerProfile } from "./runner-policy.ts";
import {
  appendLines,
  CliError,
  handleError,
  isMain,
  parseJson,
  readJson,
} from "./runtime-command.ts";

type BuildEntry = {
  id: string;
  runner_profile: string;
  target: string;
  script: string;
  /** Optional product-provided smoke/acceptance check, executed on the build platform. */
  acceptance_script?: string;
  setup_rust?: boolean;
  build_tools?: string[];
  packaging?: PackagingTarget;
  assets: string[];
  attest_asset: string;
};

export type ReleaseBuildManifest = {
  schema_version: 1;
  // Optional: the repository-relative build root. Required in a product under projects/, and the
  // empty string means the repository root.
  root?: string;
  artifact_name: string;
  target_repository: string;
  release_key: string;
  release_name: string;
  release_notes: string;
  // Product-owned entries are isolated from the repository-wide Unreleased section.
  changelog_entries?: string[];
  license_expression: string;
  node_version_file: string;
  python_version_file: string;
  sbom_asset: string;
  builds: BuildEntry[];
};

// `optional` lists keys that may be absent; every other key in `required` must be present, and no
// other key may appear.
function exactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = []
): boolean {
  return (
    required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
  );
}

function isRelativePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (value === "" ||
      (/^[A-Za-z0-9._/-]+$/.test(value) &&
        !value.startsWith("/") &&
        !value.split("/").includes("..")))
  );
}

function isAssetName(value: unknown, isEmptyAllowed = false): value is string {
  return (
    typeof value === "string" &&
    ((isEmptyAllowed && value === "") || /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value))
  );
}

export function parseReleaseBuildManifest(value: unknown): ReleaseBuildManifest {
  if (
    !isJsonRecord(value) ||
    !exactKeys(
      value,
      [
        "artifact_name",
        "builds",
        "license_expression",
        "node_version_file",
        "python_version_file",
        "release_key",
        "release_name",
        "release_notes",
        "sbom_asset",
        "schema_version",
        "target_repository",
      ],
      ["root", "changelog_entries"]
    ) ||
    value.schema_version !== 1 ||
    (value.root !== undefined &&
      (typeof value.root !== "string" ||
        (value.root !== "" && !isRepositoryRelativePath(value.root)))) ||
    !isAssetName(value.artifact_name) ||
    typeof value.target_repository !== "string" ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value.target_repository) ||
    typeof value.release_key !== "string" ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.release_key) ||
    typeof value.release_name !== "string" ||
    value.release_name.length < 1 ||
    typeof value.release_notes !== "string" ||
    (value.changelog_entries !== undefined &&
      (!Array.isArray(value.changelog_entries) ||
        value.changelog_entries.length < 1 ||
        value.changelog_entries.length > 20 ||
        value.changelog_entries.some(
          (line) =>
            typeof line !== "string" ||
            line.length > 300 ||
            line.includes("\n") ||
            line.includes("\r")
        ))) ||
    typeof value.license_expression !== "string" ||
    value.license_expression.length < 1 ||
    !isRelativePath(value.node_version_file) ||
    !isRelativePath(value.python_version_file) ||
    !isAssetName(value.sbom_asset, true) ||
    !Array.isArray(value.builds) ||
    value.builds.length < 1 ||
    value.builds.length > 32
  ) {
    throw new CliError("Release build manifest is invalid.", 65);
  }

  const ids = new Set<string>();
  const assets = new Set<string>();
  for (const build of value.builds) {
    if (
      !isJsonRecord(build) ||
      !exactKeys(
        build,
        ["assets", "attest_asset", "id", "runner_profile", "script", "target"],
        ["setup_rust", "acceptance_script", "build_tools", "packaging"]
      ) ||
      typeof build.id !== "string" ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(build.id) ||
      typeof build.runner_profile !== "string" ||
      !/^[a-z][a-z0-9-]{0,63}$/.test(build.runner_profile) ||
      typeof build.target !== "string" ||
      !/^[A-Za-z0-9_.-]+$/.test(build.target) ||
      typeof build.script !== "string" ||
      !isRelativePath(build.script) ||
      !(build.script.endsWith(".ps1") || build.script.endsWith(".mjs")) ||
      (build.acceptance_script !== undefined &&
        (typeof build.acceptance_script !== "string" ||
          !isRelativePath(build.acceptance_script) ||
          !/\.(ps1|mjs)$/.test(build.acceptance_script))) ||
      (build.setup_rust !== undefined && typeof build.setup_rust !== "boolean") ||
      (build.build_tools !== undefined &&
        (!Array.isArray(build.build_tools) ||
          build.build_tools.length > 24 ||
          build.build_tools.some(
            (tool) => typeof tool !== "string" || !/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/.test(tool)
          ) ||
          new Set(build.build_tools).size !== build.build_tools.length)) ||
      !Array.isArray(build.assets) ||
      build.assets.length < 1 ||
      !build.assets.every((asset) => isAssetName(asset)) ||
      new Set(build.assets).size !== build.assets.length ||
      !isAssetName(build.attest_asset, true) ||
      (build.attest_asset !== "" && !build.assets.includes(build.attest_asset))
    ) {
      throw new CliError("Release build matrix entry is invalid.", 65);
    }

    if (Object.hasOwn(build, "packaging")) {
      const packaging = parsePackagingTarget(build.packaging);
      const matchingAssets = build.assets.filter((asset) =>
        asset.toLowerCase().endsWith(`.${packaging.format}`)
      );
      if (
        matchingAssets.length !== 1 ||
        (packaging.product !== undefined &&
          matchingAssets[0] !== resolvePackagingNames(packaging).archive) ||
        (packaging.format === "exe" && (build.build_tools?.length ?? 0) === 0)
      ) {
        throw new CliError("Declared packaging asset or build tools do not match the target.", 65);
      }
    }

    if (ids.has(build.id)) {
      throw new CliError(`Duplicate release build id: ${build.id}.`, 65);
    }
    ids.add(build.id);

    for (const asset of build.assets) {
      if (assets.has(asset)) {
        throw new CliError(`Duplicate release asset name: ${asset}.`, 65);
      }
      assets.add(asset);
    }
  }

  if (value.sbom_asset !== "" && assets.has(value.sbom_asset)) {
    throw new CliError(`SBOM asset duplicates a build asset: ${value.sbom_asset}.`, 65);
  }

  return value as unknown as ReleaseBuildManifest;
}

/**
 * The application version is supplied only by the release request. It is never read
 * from, compared with or constrained by the source repository.
 */
// A formal version (1.2.3) or a beta of one (1.2.3-beta.1). Build metadata and other pre-release
// labels are not accepted, so each tag names exactly one of the two modes.
export const RELEASE_VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-beta\.[1-9][0-9]*)?$/;

export function normalizeReleaseVersion(value: string): string {
  const version = value.replace(/^v/, "");
  if (!RELEASE_VERSION_PATTERN.test(version)) {
    throw new CliError(
      `Requested release version must be X.Y.Z (formal) or X.Y.Z-beta.N (beta, N >= 1) such as 1.2.3 or 1.2.3-beta.1, with an optional leading v: got '${value}'.`,
      64
    );
  }
  return version;
}

export type ReleaseBuildRequest = {
  request_id: string;
  source_repository: string;
  source_sha: string;
  requested_version: string;
  source_branch?: string;
  // Optional: the product under projects/. Required only when the source repository has several.
  product?: string;
  // Optional: release notes the ingress computed from the release span. The packaged manifest only
  // uses them when the product manifest leaves its own release_notes empty.
  release_notes?: string;
};

export function parseReleaseBuildRequest(value: unknown): ReleaseBuildRequest {
  if (!isJsonRecord(value)) {
    throw new CliError("Release build dispatch payload is invalid.", 64);
  }
  const branch =
    typeof value.source_branch === "string"
      ? value.source_branch
      : branchNameForRole("stable");
  const role = branchRoleOf(branch);
  if (
    !exactKeys(
      value,
      ["request_id", "requested_version", "schema_version", "source_repository", "source_sha"],
      ["product", "release_notes", "source_branch"]
    ) ||
    value.schema_version !== "1" ||
    typeof value.request_id !== "string" ||
    !/^[A-Za-z0-9._:-]{1,128}$/.test(value.request_id) ||
    typeof value.source_repository !== "string" ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value.source_repository) ||
    typeof value.source_sha !== "string" ||
    !/^[0-9a-f]{40}$/.test(value.source_sha) ||
    typeof value.requested_version !== "string" ||
    !RELEASE_VERSION_PATTERN.test(value.requested_version.replace(/^v/, "")) ||
    (value.source_branch !== undefined &&
      (typeof value.source_branch !== "string" || role === undefined)) ||
    (value.product !== undefined &&
      (typeof value.product !== "string" || !isProductName(value.product))) ||
    (value.release_notes !== undefined && typeof value.release_notes !== "string") ||
    (typeof value.release_notes === "string" && value.release_notes.length > 20_000)
  ) {
    throw new CliError("Release build dispatch payload is invalid.", 64);
  }
  assertBranchReleaseVersion(
    String(branch),
    value.requested_version,
    role === "development" || role === "beta"
  );
  return value as ReleaseBuildRequest;
}

/**
 * Reads the release manifest of the product the request names, from the immutable source commit.
 * The manifest path is decided by discovery, never by the request.
 */
export async function resolveReleaseBuildProduct(
  reader: ContentReader,
  request: ReleaseBuildRequest
): Promise<{
  product: string;
  manifest_path: string;
  product_root: string;
  manifest: ReleaseBuildManifest;
  // The follow declaration of the product, when it has one.
  follows_text: string | null;
}> {
  const discovery = await discoverProducts(reader, request.source_repository, request.source_sha);
  const product = selectProduct(discovery.products, request.product ?? "");
  const manifestText = product.files["release.manifest.json"];
  if (manifestText === undefined) {
    throw new CliError(
      `Product has no release manifest: ${product.directory}/release.manifest.json.`,
      65
    );
  }
  return {
    product: product.name,
    manifest_path: `${product.directory}/release.manifest.json`,
    product_root: product.root,
    manifest: parseReleaseBuildManifest(
      parseJson(manifestText, "Release build manifest must be valid JSON.", 65)
    ),
    follows_text: product.files["follows.json"] ?? null,
  };
}

/**
 * A follower may only release when each pin in its source commit holds a value that a published
 * release of its upstream produced: a version pin names a published tag, a commit pin names the
 * commit of a published tag of the release key.
 */
export async function verifyFollowPins(
  reader: JsonReader,
  args: { repository: string; sha: string; followsText: string; policy: unknown }
): Promise<void> {
  const manifest = parseFollowManifest(
    parseJson(args.followsText, "Follow manifest must be valid JSON.", 65)
  );
  const upstream = manifest.upstream.repository;
  if (!hasRepositoryCapability(upstream, args.policy, "release-target")) {
    throw new CliError(`Follow upstream is not a managed release target: ${upstream}.`, 65);
  }
  for (const pin of manifest.pins) {
    const text = await readFileAt(reader, args.repository, pin.path, args.sha);
    if (text === null) {
      throw new CliError(`Follow pin file is missing at the source commit: ${pin.path}.`, 65);
    }
    const value = pinValueAt(pin.path, text, pin.key);
    if (!isPinValueOf(pin.value, value)) {
      throw new CliError(
        `Follow pin ${pin.key} in ${pin.path} must hold a single ${pin.value} string.`,
        65
      );
    }
    if (
      !(await isPinPublished(reader, upstream, manifest.upstream.release_key, pin.value, value))
    ) {
      throw new CliError(
        `Follow pin ${pin.key} in ${pin.path} is not a published ${pin.value} of ${upstream} (${manifest.upstream.release_key}): ${value}. Release the upstream first, or pin a published value.`,
        65
      );
    }
  }
}

export function resolveReleaseBuildMatrix(
  manifest: ReleaseBuildManifest,
  runnerPolicy: RunnerPolicy
) {
  return manifest.builds.map((build) => {
    const resolved = resolveRunnerProfile(runnerPolicy, build.runner_profile);
    if (resolved.profile.trust_domain !== "sandbox") {
      throw new CliError(
        `Release build runner profile must use the sandbox trust domain: ${build.runner_profile}.`,
        77
      );
    }
    const packaging = build.packaging ? parsePackagingTarget(build.packaging) : undefined;
    if (packaging) {
      assertPackagingRunner(packaging, resolved.profile.labels);
    }
    return {
      id: build.id,
      runner_profile: resolved.name,
      runner_labels_json: JSON.stringify(resolved.profile.labels),
      target: build.target,
      setup_rust: build.setup_rust !== false,
      script: build.script,
      attest_asset: build.attest_asset,
      acceptance_script: build.acceptance_script ?? "",
      build_tools_json: JSON.stringify(build.build_tools ?? []),
      ...(packaging ? { packaging } : {}),
      ...(packaging
        ? {
            packaging_assets_json: JSON.stringify(
              build.assets.filter((asset) => asset.toLowerCase().endsWith(`.${packaging.format}`))
            ),
          }
        : {}),
    };
  });
}

async function main(): Promise<void> {
  const request = parseReleaseBuildRequest(
    parseJson(
      process.env.RELEASE_BUILD_REQUEST_JSON ?? "",
      "Release build request must be valid JSON.",
      64
    )
  );
  const repositoryPolicy = parseJson(
    readRepositoryPolicyText() ?? "",
    "::error::AW_REPOSITORY_POLICY must be valid JSON.",
    65
  );
  const token = process.env.AW_CONTROL_TOKEN ?? "";
  if (!token) {
    throw new CliError("AW_CONTROL_TOKEN is required.", 77);
  }

  validateRepositoryCapability(request.source_repository, repositoryPolicy, "release-source");

  const reader = new GithubReader(process.env.GITHUB_API_URL ?? "https://api.github.com", token);
  const repository = await reader.get(`repos/${request.source_repository}`);
  const defaultBranch = getJsonString(repository, "default_branch");
  assertStablePublicationBranch(defaultBranch);
  const branch = request.source_branch ?? branchNameForRole("stable");
  const role = branchRoleOf(branch);
  assertBranchReleaseVersion(
    branch,
    request.requested_version,
    role === "development" || role === "beta"
  );
  if (role !== "stable" && role !== "beta") {
    throw new CliError("Release builds must use the stable or beta branch.", 65);
  }
  const isBeta = role === "beta";
  if (
    isBeta &&
    (process.env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
      !isStableWorkflowRef() ||
      !isJsonRecord(repository) ||
      typeof repository.private !== "boolean")
  ) {
    throw new CliError(
      "Beta build requires trusted manual control and known source visibility.",
      75
    );
  }
  const commit = await reader.get(`repos/${request.source_repository}/commits/${branch}`);
  const defaultSha = getJsonString(commit, "sha");
  if (request.source_sha !== defaultSha) {
    throw new CliError(
      `Release build source must be the current selected branch HEAD: expected=${defaultSha} actual=${request.source_sha}.`,
      65
    );
  }

  // Fail fast for invalid or disabled runner profiles before waiting for central CI.
  // Resolving the pinned product manifest is read-only, not executing source code.
  const { product, manifest_path, product_root, manifest, follows_text } =
    await resolveReleaseBuildProduct(reader, request);
  validateRepositoryCapability(manifest.target_repository, repositoryPolicy, "release-target");

  const runnerPolicy = parseRunnerPolicy(await readJson(process.argv[2] ?? "policies/runner.json"));
  const matrix = resolveReleaseBuildMatrix(manifest, runnerPolicy);

  // Only requests that can actually acquire an enabled runner should incur the
  // (potentially long) source CI evidence wait and follow-pin verification.
  if (isBeta) {
    if (manifest.builds.some((build) => !build.attest_asset)) {
      throw new CliError("Beta builds require attestation for every build.", 66);
    }
    const control = process.env.GITHUB_REPOSITORY ?? defaultControlRepository;
    // Build, release and deployment reconstruct the same immutable beta proof.
    await verifyCurrentBetaSource(
      reader,
      request.source_repository,
      request.source_sha,
      control,
      undefined,
      true,
      repositoryPolicy,
      branch
    );
  } else {
    await requireVerifiedCiEvidence(
      reader,
      request.source_repository,
      request.source_sha,
      centralCiWait
    );
  }
  if (follows_text !== null) {
    await verifyFollowPins(reader, {
      repository: request.source_repository,
      sha: request.source_sha,
      followsText: follows_text,
      policy: repositoryPolicy,
    });
  }
  const version = normalizeReleaseVersion(request.requested_version);
  const artifactName = branchReleaseArtifactName(branch, manifest.artifact_name);
  const betaReleaseAuthorized =
    isBeta &&
    betaReleaseEnabled(
      readBetaReleasePolicy(),
      request.source_repository,
      repositoryPolicy,
      process.env.GITHUB_REPOSITORY ?? defaultControlRepository,
      manifest.target_repository
    );

  if (isBeta && isJsonRecord(repository) && repository.private === true && !betaReleaseAuthorized) {
    throw new CliError("Private Beta build requires an authorized release target.", 77);
  }

  await appendLines(process.env.GITHUB_OUTPUT, [
    `source_repository=${request.source_repository}`,
    `source_sha=${request.source_sha}`,
    `source_branch=${branch}`,
    `source_role=${role ?? "unmanaged"}`,
    `beta_release_enabled=${betaReleaseAuthorized}`,
    `product=${product}`,
    `manifest_path=${manifest_path}`,
    `product_root=${product_root}`,
    `version=${version}`,
    `artifact_name=${artifactName}`,
    `target_repository=${manifest.target_repository}`,
    `node_version_file=${manifest.node_version_file}`,
    `python_version_file=${manifest.python_version_file}`,
    `sbom_asset=${manifest.sbom_asset}`,
    `matrix=${JSON.stringify({ include: matrix })}`,
  ]);
  const notes = request.release_notes ?? "";
  // GitHub output values that hold newlines need the heredoc form; the notes are the only value
  // the release request carries that spans lines.
  if (notes.includes("\n")) {
    await appendLines(process.env.GITHUB_OUTPUT, [
      "release_notes<<RELEASE_NOTES_EOF",
      ...notes.split("\n"),
      "RELEASE_NOTES_EOF",
    ]);
  } else {
    await appendLines(process.env.GITHUB_OUTPUT, [`release_notes=${notes}`]);
  }

  console.log(
    JSON.stringify({
      source_repository: request.source_repository,
      source_sha: request.source_sha,
      product,
      manifest_path,
      product_root,
      version,
      artifact_name: artifactName,
      source_branch: branch,
      target_repository: manifest.target_repository,
      node_version_file: manifest.node_version_file,
      python_version_file: manifest.python_version_file,
      sbom_asset: manifest.sbom_asset,
      builds: matrix.map((item) => item.id),
    })
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
