import { isJsonRecord } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";

export type DshReleaseChannel = "stable" | "alpha" | "beta" | "rc" | "other_prerelease";

const semverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
type Semver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
};

export function parseSemver(value: string): Semver | undefined {
  const match = semverPattern.exec(value);
  if (!match || match[4]?.split(".").some(part => /^0[0-9]+$/u.test(part))) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4]?.split(".") ?? [],
  };
}

function compareIdentifier(left: string, right: string): number {
  const leftNumeric = /^(0|[1-9]\d*)$/u.test(left);
  const rightNumeric = /^(0|[1-9]\d*)$/u.test(right);
  if (leftNumeric && rightNumeric) {
    const a = BigInt(left);
    const b = BigInt(right);
    return a === b ? 0 : a < b ? -1 : 1;
  }
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  return left === right ? 0 : left < right ? -1 : 1;
}

/** SemVer ordering for the official DSH tags we admit; build metadata is ignored. */
export function compareDshVersions(left: string, right: string): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) throw new CliError("DSH version is not valid SemVer.", 65);
  for (const [leftPart, rightPart] of [
    [a.major, b.major],
    [a.minor, b.minor],
    [a.patch, b.patch],
  ] as const) {
    if (leftPart !== rightPart) return leftPart < rightPart ? -1 : 1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    if (a.prerelease.length === b.prerelease.length) return 0;
    return a.prerelease.length === 0 ? 1 : -1;
  }
  const common = Math.min(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < common; index += 1) {
    const compared = compareIdentifier(a.prerelease[index]!, b.prerelease[index]!);
    if (compared !== 0) return compared;
  }
  if (a.prerelease.length === b.prerelease.length) return 0;
  return a.prerelease.length < b.prerelease.length ? -1 : 1;
}

export function classifyDshReleaseChannel(version: string): DshReleaseChannel | null {
  const parsed = parseSemver(version);
  if (!parsed) return null;
  if (parsed.prerelease.length === 0) return "stable";
  const [first, second] = parsed.prerelease;
  if (first === "rc" && (parsed.prerelease.length === 1 ||
      (parsed.prerelease.length === 2 && /^(0|[1-9][0-9]*)$/u.test(second!)))) return "rc";
  if (first === "beta" || first?.startsWith("beta-")) return "beta";
  if (first === "alpha" || first?.startsWith("alpha-")) return "alpha";
  return "other_prerelease";
}

export function isDshProductRelease(version: string): boolean {
  const channel = classifyDshReleaseChannel(version);
  return channel === "stable" || channel === "rc";
}

/** A Git tag is not itself a published release. Use only the public upstream
 * Releases API, never forward an organization credential to the upstream. */
export async function isPublishedDshRelease(tag: string, version: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (tag !== "dsh-v" + version || !isDshProductRelease(version)) return false;
  const response = await fetchImpl(
    `https://api.github.com/repos/deepseek-ai/deepseek-harness/releases/tags/${encodeURIComponent(tag)}`,
    { headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      redirect: "error", signal: AbortSignal.timeout(15_000) },
  );
  if (response.status === 404) return false;
  if (!response.ok) throw new CliError(`DSH official release lookup failed (HTTP ${response.status}).`, 75);
  const release: unknown = await response.json();
  return isJsonRecord(release) && release.tag_name === tag && release.draft === false &&
    release.prerelease === (classifyDshReleaseChannel(version) === "rc") &&
    typeof release.published_at === "string" && Number.isFinite(Date.parse(release.published_at));
}
