import {
  entriesFromLines,
  promoteEntries,
  promoteUnreleased,
  releaseSectionBody,
} from "./changelog-release.ts";
import {
  decodeGithubContent,
  getGithubJson,
  getJsonArray,
  getJsonString,
  isGithubMissing,
} from "./github-api.ts";
import { CliError } from "./runtime-command.ts";

export type ReleasePolicy = {
  changelog_file: string;
  changelog_categories: string[];
};

export type ReleaseNotesOptions = {
  repository: string;
  baseSha: string;
  releaseKey: string;
  version: string;
  date: string;
  releaseUrl: string;
  policy: ReleasePolicy;
  token: string;
  entries?: readonly string[];
};

async function readFileAt(
  repository: string,
  path: string,
  ref: string,
  token: string
): Promise<string | null> {
  try {
    return decodeGithubContent(
      await getGithubJson(
        `repos/${repository}/contents/${path}?ref=${encodeURIComponent(ref)}`,
        token
      ),
      "GitHub returned a non-base64 changelog."
    );
  } catch (error) {
    if (isGithubMissing(error)) return null;
    throw error;
  }
}

function unreleasedBounds(changelog: string): { lines: string[]; start: number; end: number } {
  const lines = changelog.split("\n");
  const start = lines.indexOf("## [Unreleased]");
  if (start < 0) throw new CliError("CHANGELOG must contain ## [Unreleased].", 65);
  let end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  if (end < 0) end = lines.length;
  return { lines, start, end };
}

// With no changelog commit during publication, old [Unreleased] lines remain in git.
// Subtract the already-published snapshot so later releases do not repeat those notes.
export function newUnreleasedLines(current: string, previous: string | null): string[] {
  const now = unreleasedBounds(current);
  const before =
    previous === null
      ? []
      : (() => {
          const old = unreleasedBounds(previous);
          return old.lines.slice(old.start + 1, old.end).filter((line) => line.trim() !== "");
        })();
  const counts = new Map<string, number>();
  for (const line of before) counts.set(line, (counts.get(line) ?? 0) + 1);
  const result: string[] = [];
  for (const line of now.lines.slice(now.start + 1, now.end)) {
    if (!line.trim()) continue;
    const count = counts.get(line) ?? 0;
    if (count > 0) counts.set(line, count - 1);
    else result.push(line);
  }
  return result;
}

function withUnreleasedLines(current: string, entries: readonly string[]): string {
  const { lines, start, end } = unreleasedBounds(current);
  return [...lines.slice(0, start + 1), "", ...entries, "", ...lines.slice(end)].join("\n");
}

function versionParts(version: string): bigint[] {
  return version.split(".").map((part) => BigInt(part));
}

function olderThan(left: string, right: string): boolean {
  const l = versionParts(left);
  const r = versionParts(right);
  for (let i = 0; i < 3; i += 1) {
    if ((l[i] ?? 0n) !== (r[i] ?? 0n)) return (l[i] ?? 0n) < (r[i] ?? 0n);
  }
  return false;
}

async function lastStableTag(options: ReleaseNotesOptions): Promise<string | null> {
  const legacyPrefix = `${options.releaseKey}-v`;
  const versions: { version: string; tag: string }[] = [];
  for (let page = 1; page <= 3; page += 1) {
    const items = getJsonArray(
      await getGithubJson(
        `repos/${options.repository}/tags?per_page=100&page=${page}`,
        options.token
      )
    );
    for (const item of items) {
      const name = getJsonString(item, "name");
      const legacy = name.startsWith(legacyPrefix);
      const version = legacy ? name.slice(legacyPrefix.length) : name.startsWith("v") ? name.slice(1) : "";
      if (/^\d+\.\d+\.\d+$/.test(version) && olderThan(version, options.version)) {
        if (!legacy) {
          const release = await getGithubJson(`repos/${options.repository}/releases/tags/${name}`, options.token)
            .catch((error: unknown) => { if (isGithubMissing(error)) return null; throw error; });
          if (!getJsonString(release, "body").split(/\r?\n/).includes(`Product: ${options.releaseKey}`)) continue;
        }
        versions.push({ version, tag: name });
      }
    }
    if (items.length < 100) break;
  }
  versions.sort((a, b) => (olderThan(a.version, b.version) ? 1 : olderThan(b.version, a.version) ? -1 : 0));
  return versions[0]?.tag ?? null;
}

export async function prepareReleaseNotes(options: ReleaseNotesOptions): Promise<string> {
  const { repository, baseSha, policy, token, version, date, releaseUrl } = options;
  const current = await readFileAt(repository, policy.changelog_file, baseSha, token);
  if (current === null) {
    throw new CliError(`Missing ${policy.changelog_file} in ${repository}@${baseSha}.`, 65);
  }
  const shared = { version, date, releaseUrl, categories: policy.changelog_categories };
  if (options.entries !== undefined) {
    const snapshot = promoteEntries(current, {
      ...shared,
      entries: entriesFromLines(options.entries, policy.changelog_categories),
    });
    return releaseSectionBody(snapshot, releaseUrl);
  }

  const previousTag = await lastStableTag(options);
  const previous = previousTag
    ? await readFileAt(repository, policy.changelog_file, previousTag, token)
    : null;
  const snapshot = promoteUnreleased(
    withUnreleasedLines(current, newUnreleasedLines(current, previous)),
    shared
  );
  return releaseSectionBody(snapshot, releaseUrl);
}
