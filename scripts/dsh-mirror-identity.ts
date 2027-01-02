import { getJsonString, isJsonRecord } from "./github-api.ts";
import { compareDshVersions } from "./dsh-release-identity.ts";
import { CliError } from "./runtime-command.ts";

const upstream = "deepseek-ai/deepseek-harness";
const shaPattern = /^[0-9a-f]{40}$/u;

export type MirrorIdentity = { tag: string; version: string; sha: string };
export type HeadMirrorIdentity = { ref: string; sha: string };
export type MirrorSnapshot = (MirrorIdentity | HeadMirrorIdentity) & { tree: string };

export function isDshHeadRef(ref: unknown): ref is string {
  return typeof ref === "string" && /^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/u.test(ref) &&
    !ref.includes("..") && ref.slice("refs/heads/".length).split("/").every(part =>
      part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock") && !part.endsWith("."));
}

export function commitTree(value: unknown, sha: string): string {
  if (!isJsonRecord(value) || value.sha !== sha || !isJsonRecord(value.commit)) {
    throw new CliError("DSH source commit identity is unavailable.", 65);
  }
  const tree = isJsonRecord(value.commit.tree) ? getJsonString(value.commit.tree, "sha") : "";
  if (!shaPattern.test(tree)) throw new CliError("DSH commit tree is invalid.", 65);
  return tree;
}

/** Read both already-published tag snapshots and new branch HEAD snapshots.
 * Both formats bind the source identity to the actual parentless tree. */
export function parseMirrorSnapshot(value: unknown): MirrorSnapshot {
  if (!isJsonRecord(value) || !Array.isArray(value.parents) || value.parents.length !== 0 ||
      !isJsonRecord(value.commit)) throw new CliError("DSH mirror is not a parentless snapshot.", 65);
  const head = getJsonString(value, "sha");
  if (!shaPattern.test(head)) throw new CliError("DSH mirror snapshot SHA is invalid.", 65);
  const tree = commitTree(value, head);
  const message = getJsonString(value.commit, "message").trim().split(/\r?\n/u);
  if (message[0] !== "Delta DSH engine snapshot" || message[1] !== "" ||
      message[3] !== `Upstream-Repository: ${upstream}` || message.at(-1) !== `Upstream-Tree: ${tree}`) {
    throw new CliError("DSH mirror source mapping differs from its actual tree.", 65);
  }
  const field = (index: number, prefix: string) => message[index]?.startsWith(prefix) ? message[index]!.slice(prefix.length) : "";
  if (message[2] === "Snapshot-Format: delta-dsh-engine-v2" && message.length === 7) {
    const ref = field(4, "Upstream-Ref: ");
    const sha = field(5, "Upstream-Commit: ");
    if (!isDshHeadRef(ref) || !shaPattern.test(sha)) throw new CliError("DSH mirror HEAD source mapping is invalid.", 65);
    return { ref, sha, tree };
  }
  if (message[2] !== "Snapshot-Format: delta-dsh-engine-v1" || message.length !== 8) {
    throw new CliError("DSH mirror source mapping is invalid.", 65);
  }
  const tag = field(4, "Upstream-Tag: ");
  const version = field(5, "Upstream-Version: ");
  const sha = field(6, "Upstream-Commit: ");
  if (tag !== `dsh-v${version}` || !shaPattern.test(sha)) {
    throw new CliError("DSH mirror source mapping is invalid.", 65);
  }
  compareDshVersions(version, version);
  return { tag, version, sha, tree };
}
