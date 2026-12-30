import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { getJsonString, isJsonRecord } from "./github-api.ts";
import { evaluatePrTrust } from "./pr-trust.ts";
import { CliError } from "./runtime-command.ts";

const sha256 = /^sha256:[0-9a-f]{64}$/u;
const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const filenamePattern = /^[0-9A-Za-z][0-9A-Za-z._-]*\.json$/u;
const lockPath = "engine/lock.json";
const inputsPath = "engine/runtime-inputs.json";
const decisionsPath = "engine/upstream-decisions.json";
export type DshFileChange = { path: string; status: string };

function fail(reason: string): never { throw new CliError(`DSH candidate scope: ${reason}`, 65); }
function record(raw: string, label: string): Record<string, unknown> {
  const value: unknown = JSON.parse(raw);
  if (!isJsonRecord(value)) return fail(`invalid ${label}`);
  return value;
}
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (isJsonRecord(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
function outsidePin(lock: Record<string, unknown>): unknown {
  if (!isJsonRecord(lock.engine) || !isJsonRecord(lock.source)) return fail("invalid engine lock");
  const { version: _version, ref: _ref, commit: _commit, selected_at: _date, selection: _selection, ...engine } = lock.engine;
  const { tarball_integrity: _artifact, ...source } = lock.source;
  return { ...lock, engine, source };
}

/** Read prospective reviewed patch data only from the immutable, protected base.
 * The candidate or preparation artifact cannot declare its own approval.
 */
export async function readReviewedDshPatchSet(
  baseLock: string, candidateLock: string, readBase: (path: string) => Promise<string | null>,
): Promise<Record<string, string> | null> {
  const prior=record(baseLock,"baseline lock"), next=record(candidateLock,"candidate lock");
  if (!isJsonRecord(prior.engine) || !isJsonRecord(next.engine) || !isJsonRecord(next.source)) fail("invalid lock identity");
  const version=String(next.engine.version);
  if (!versionPattern.test(version)) fail("invalid version");
  const prefix=`engine/dsh-patches/${version}/`, path=prefix+"manifest.json";
  const raw=await readBase(path);
  if (raw===null) return null;
  const manifest=record(raw,"reviewed patch manifest");
  const reviewed=manifest.reviewed_source;
  if (manifest.schema_version!==1 || manifest.version!==version || manifest.engine!==next.engine.ref ||
      manifest.rebased_from!==prior.engine.version || !isJsonRecord(reviewed) ||
      reviewed.baseline_commit!==prior.engine.commit || reviewed.candidate_commit!==next.engine.commit ||
      reviewed.artifact_digest!==next.source.tarball_integrity || !sha256.test(String(reviewed.source_diff_sha256)) ||
      !Array.isArray(manifest.patches) || manifest.patches.length===0 || manifest.patches.length>50) fail("trusted patch review identity mismatch");
  const files: Record<string,string>={[path]:raw};
  for (const entry of manifest.patches) {
    if (!isJsonRecord(entry) || typeof entry.file!=="string" || !filenamePattern.test(entry.file) ||
        entry.target_version!==version) fail("invalid reviewed patch entry");
    const file=prefix+entry.file;
    if (Object.hasOwn(files,file)) fail("duplicate reviewed patch file");
    const content=await readBase(file);
    if (content===null || createHash("sha256").update(content).digest("hex")!==entry.sha256) fail("trusted patch digest mismatch");
    const patch=record(content,"reviewed patch");
    if (patch.patch_id!==entry.patch_id || patch.version!==version || patch.target!==entry.target || patch.order!==entry.order)
      fail("trusted patch identity mismatch");
    files[file]=content;
  }
  return files;
}

/** Only the pin may change; new reviewed input files are data, never a verifier or product-code edit. */
export function assertDshCandidateScope(
  baseLock: string, candidateLock: string, changes: readonly DshFileChange[],
  baseHasRuntimeInputs: boolean, trustedPatches: boolean = false,
): void {
  const prior = record(baseLock, "baseline lock");
  const next = record(candidateLock, "candidate lock");
  if (!isJsonRecord(prior.engine) || !isJsonRecord(next.engine)) fail("missing engine pin");
  const version = next.engine.version;
  if (typeof version !== "string" || !versionPattern.test(version) || next.engine.ref !== `dsh-v${version}` ||
      prior.engine.version === version || stable(outsidePin(prior)) !== stable(outsidePin(next))) {
    fail("product policy or non-version fields changed");
  }
  const paths = new Map(changes.map(change => [change.path, change.status]));
  if (paths.size !== changes.length || paths.get(lockPath) !== "M") fail("missing or duplicate lock change");
  if (paths.size === 1 && !baseHasRuntimeInputs) return; // historical clean-root contract
  const dependency = `engine/dsh-dependencies/${version}/package-lock.json`;
  const patchPrefix = `engine/dsh-patches/${version}/`;
  if (paths.get(inputsPath) !== "M" || paths.get(decisionsPath) !== "M" ||
      paths.get(dependency) !== "A" || (!trustedPatches && paths.get(`${patchPrefix}manifest.json`) !== "A")) {
    fail("incomplete version-scoped runtime input cohort");
  }
  for (const [path, status] of paths) {
    if ([lockPath, inputsPath, decisionsPath, dependency].includes(path)) continue;
    if (trustedPatches || status !== "A" || !path.startsWith(patchPrefix) ||
        !filenamePattern.test(path.slice(patchPrefix.length))) fail(`unexpected path or status: ${path}`);
  }
}

/** Preserve previously reviewed inputs and every capability decision; only the upstream tag advances. */
export function assertDshRuntimeInputData(
  baseLock: string, candidateLock: string,
  baseInputs: string, candidateInputs: string, baseDecisions: string, candidateDecisions: string,
  files: Readonly<Record<string, string>>,
): void {
  const prior = record(baseLock, "baseline lock");
  const next = record(candidateLock, "candidate lock");
  if (!isJsonRecord(prior.engine) || !isJsonRecord(next.engine) || !isJsonRecord(next.source)) fail("invalid lock identity");
  const version = String(next.engine.version);
  const artifact = String(next.source.tarball_integrity);
  if (!versionPattern.test(version) || !sha256.test(artifact)) fail("invalid version or archive digest");
  const oldInputs = record(baseInputs, "baseline runtime inputs");
  const newInputs = record(candidateInputs, "candidate runtime inputs");
  const added = newInputs[artifact];
  if (Object.hasOwn(oldInputs, artifact) || !isJsonRecord(added) ||
      (Object.keys(added).length !== 2 && Object.keys(added).length !== 3) ||
      !sha256.test(String(added.package_manifest_sha256)) || !sha256.test(String(added.install_tree_sha256))) {
    fail("new archive lacks exact runtime input digests");
  }
  if (Object.keys(added).length === 3) {
    const platformDigests = added.install_tree_sha256_by_platform;
    if (!isJsonRecord(platformDigests) || Object.keys(platformDigests).length !== 2 ||
        !sha256.test(String(platformDigests["linux-x64"])) || !sha256.test(String(platformDigests["windows-x64"])) ||
        platformDigests["windows-x64"] !== added.install_tree_sha256) fail("invalid cross-platform runtime input digests");
  }
  const { [artifact]: _newInput, ...preserved } = newInputs;
  if (stable(preserved) !== stable(oldInputs)) fail("historical runtime inputs changed");
  const oldDecisions = record(baseDecisions, "baseline decisions");
  const newDecisions = record(candidateDecisions, "candidate decisions");
  if (oldDecisions.upstreamTag !== prior.engine.ref || newDecisions.upstreamTag !== next.engine.ref ||
      !isJsonRecord(oldDecisions.decisions) || !isJsonRecord(newDecisions.decisions) ||
      stable({ ...oldDecisions, upstreamTag: null }) !== stable({ ...newDecisions, upstreamTag: null })) {
    fail("capability decisions changed; human review required");
  }
  const dependency = record(files[`engine/dsh-dependencies/${version}/package-lock.json`] ?? "", "dependency lock");
  if (dependency.name !== "@deepseek-ai/dsh" || dependency.version !== version ||
      dependency.lockfileVersion !== 3 || !isJsonRecord(dependency.packages) ||
      !isJsonRecord(dependency.packages[""]) || dependency.packages[""].version !== version) {
    fail("dependency lock version mismatch");
  }
  for (const [path, entry] of Object.entries(dependency.packages)) {
    if (path === "") continue;
    if (!path.startsWith("node_modules/") || !isJsonRecord(entry) || typeof entry.resolved !== "string" ||
        !entry.resolved.startsWith("https://registry.npmjs.org/") || typeof entry.integrity !== "string" ||
        !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(entry.integrity)) fail("unverified dependency source or integrity");
  }
  const prefix = `engine/dsh-patches/${version}/`;
  const manifest = record(files[`${prefix}manifest.json`] ?? "", "patch manifest");
  if (manifest.schema_version !== 1 || manifest.version !== version || manifest.engine !== next.engine.ref ||
      manifest.rebased_from !== prior.engine.version || !Array.isArray(manifest.patches) || manifest.patches.length === 0) {
    fail("missing version-bound patch manifest");
  }
  const expected = new Set([`${prefix}manifest.json`]);
  for (const entry of manifest.patches) {
    if (!isJsonRecord(entry) || typeof entry.file !== "string" || !filenamePattern.test(entry.file)) fail("invalid patch manifest path");
    const path = prefix + entry.file;
    const raw = files[path];
    if (expected.has(path) || typeof raw !== "string" || createHash("sha256").update(raw).digest("hex") !== entry.sha256 ||
        entry.target_version !== version) fail("patch manifest digest or version mismatch");
    const patch = record(raw, "patch");
    if (patch.version !== version || patch.patch_id !== entry.patch_id || patch.target !== entry.target ||
        patch.order !== entry.order) fail("patch identity mismatch");
    expected.add(path);
  }
  if (Object.keys(files).filter(path => path.startsWith(prefix)).some(path => !expected.has(path))) fail("unlisted patch file");
}

const DSH_CANDIDATE_BRANCH_PREFIX = "automation/dsh-upgrade-";

export function isDshCandidateBranchName(ref: string): boolean {
  return ref.startsWith(DSH_CANDIDATE_BRANCH_PREFIX) &&
    /^[A-Za-z0-9._-]{1,128}-[0-9a-f]{12}$/u.test(ref.slice(DSH_CANDIDATE_BRANCH_PREFIX.length));
}

export function dshCandidateBranchName(version: string, commitSha: string): string {
  if (
    !version ||
    version.length > 128 ||
    /[\r\n\0]/u.test(version) ||
    !/^[0-9a-f]{40}$/u.test(commitSha)
  ) {
    throw new CliError("DSH candidate branch identity is invalid.", 65);
  }
  const safeVersion = version.replace(/[^A-Za-z0-9._-]/gu, "-");
  return `${DSH_CANDIDATE_BRANCH_PREFIX}${safeVersion}-${commitSha.slice(0, 12)}`;
}

/** This predicate only delays ordinary governance; it never authorizes a PR.
 * Both the direct event and scheduled intake use the same live facts and
 * authoritative DSH policy. No dependency on the full report validator is
 * needed in the credential-only PR routing job.
 */
export function isManagedDshDraft(pull: unknown, repository: string, targetBranch: string, expectedHead: string): boolean {
  if (!isJsonRecord(pull) || pull.state !== "open" || pull.draft !== true ||
      !isJsonRecord(pull.base) || !isJsonRecord(pull.head) ||
      !isJsonRecord(pull.base.repo) || pull.base.repo.private !== false ||
      pull.base.repo.full_name !== repository ||
      getJsonString(pull.head.repo, "full_name") !== repository ||
      getJsonString(pull.base, "ref") !== targetBranch ||
      !/^[0-9a-f]{40}$/u.test(expectedHead) || getJsonString(pull.head, "sha") !== expectedHead ||
      !isDshCandidateBranchName(getJsonString(pull.head, "ref")) ||
      evaluatePrTrust(pull, [], expectedHead).basis !== "managed-app") return false;
  const policy: unknown = JSON.parse(readFileSync(new URL("../policies/dsh-upstream-validation.json", import.meta.url), "utf8"));
  return isJsonRecord(policy) && policy.schema_version === 1 &&
    policy.target_repository === repository && policy.target_branch === targetBranch;
}
