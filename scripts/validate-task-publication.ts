import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { governedBranch, readBranchPolicy, resolveOrdinaryTargetBranch } from "./branch-publication-policy.ts";
import { GithubReader, isJsonRecord } from "./github-api.ts";
import {
  hasRepositoryCapability,
  parseRepositoryPolicy,
  readRepositoryPolicyText,
  validateRepositoryCapability,
} from "./repository-policy.ts";
import { appendLines, CliError, handleError, isMain, parseJson } from "./runtime-command.ts";

type Publication = {
  schema_version: "1";
  target_repository: string;
  dest_dir: string;
  delete_stale: boolean;
  commit_message: string;
};

export function validateManifest(value: unknown): Publication {
  if (!isJsonRecord(value)) {
    throw new CliError("::error::Task publication manifest must be a JSON object.", 64);
  }
  const keys = Object.keys(value).sort();
  const expected = [
    "commit_message",
    "delete_stale",
    "dest_dir",
    "schema_version",
    "target_repository",
  ];
  if (keys.length !== expected.length || !keys.every((key, index) => key === expected[index])) {
    throw new CliError("::error::Task publication manifest fields are invalid.", 64);
  }
  if (
    value.schema_version !== "1" ||
    typeof value.target_repository !== "string" ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value.target_repository) ||
    typeof value.dest_dir !== "string" ||
    typeof value.delete_stale !== "boolean" ||
    typeof value.commit_message !== "string" ||
    value.commit_message.length < 1 ||
    value.commit_message.length > 160 ||
    /[\r\n]/.test(value.commit_message)
  ) {
    throw new CliError("::error::Task publication manifest values are invalid.", 64);
  }
  const destDir = value.dest_dir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const parts = destDir.split("/");
  if (
    !destDir ||
    parts.some(
      (part) =>
        !part || part === "." || part === ".." || !/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(part)
    )
  ) {
    throw new CliError("::error::Task publication destination is invalid.", 64);
  }
  return {
    schema_version: "1",
    target_repository: value.target_repository,
    dest_dir: destDir,
    delete_stale: value.delete_stale,
    commit_message: value.commit_message,
  };
}

async function validatePayload(root: string, current = root): Promise<number> {
  let count = 0;
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const path = join(current, entry.name);
    const stats = await lstat(path);
    if (stats.isSymbolicLink()) {
      throw new CliError("::error::Task publication payload must not contain symlinks.", 66);
    }
    if (stats.isDirectory()) {
      count += await validatePayload(root, path);
    } else if (stats.isFile()) {
      const name = relative(root, path).split(sep).join("/");
      if (!name || name.startsWith("../") || stats.size > 50 * 1024 * 1024) {
        throw new CliError("::error::Task publication payload file is invalid.", 66);
      }
      count += 1;
    } else {
      throw new CliError("::error::Task publication payload contains an unsupported entry.", 66);
    }
    if (count > 2000) {
      throw new CliError("::error::Task publication payload exceeds 2000 files.", 66);
    }
  }
  return count;
}

function readPublicationPolicy() {
  const rawPolicy = readRepositoryPolicyText();
  if (!rawPolicy) {
    throw new CliError("::error::AW_REPOSITORY_POLICY is required for task publication.", 65);
  }
  return parseRepositoryPolicy(
    parseJson(rawPolicy, "::error::AW_REPOSITORY_POLICY must be valid JSON.", 65)
  );
}

async function main(): Promise<void> {
  if (process.argv[2] === "select-target") {
    const repository = process.argv[3] ?? "";
    const token = process.env.GH_TOKEN ?? "";
    if (!/^fongap-labs\/[A-Za-z0-9_.-]+$/.test(repository) || !token || process.argv.length !== 4) {
      throw new CliError("Invalid publication target selection.", 64);
    }
    const reader = new GithubReader(process.env.GITHUB_API_URL ?? "https://api.github.com", token);
    const target = await resolveOrdinaryTargetBranch(
      (path) => reader.get(path),
      repository,
      readBranchPolicy()
    );
    const record = governedBranch(repository, target.branch);
    if (!record) throw new CliError("Task publication target is not governed.", 75);
    console.log(
      JSON.stringify({
        ...target,
        channels: record.channels,
        line_id: record.lineId,
        release_id: record.releaseId,
        is_default: record.isDefault,
      })
    );
    return;
  }
  const mode = process.argv[2] ?? "authorize";
  if (!["authorize", "stage", "source-admission"].includes(mode) ||
      process.argv.length > (mode === "authorize" && process.argv[2] === undefined ? 2 : 3)) {
    throw new CliError("::error::Invalid task publication validation mode.", 64);
  }
  const sourceRepository = process.env.SOURCE_REPOSITORY ?? "";
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(sourceRepository)) {
    throw new CliError("::error::Task publication source identity is invalid.", 65);
  }
  if (mode === "source-admission") {
    const authorized = hasRepositoryCapability(sourceRepository, readPublicationPolicy(), "release-source");
    await appendLines(process.env.GITHUB_OUTPUT, [`authorized=${authorized}`]);
    console.log("Task publication source admission assessed.");
    return;
  }
  const runnerTemp = process.env.RUNNER_TEMP ?? "";
  if (!runnerTemp) {
    throw new CliError("::error::Task publication runtime context is missing.", 65);
  }

  const root = join(runnerTemp, "action-worker-publication");
  const manifestPath = join(root, "manifest.json");
  let manifestInfo: Awaited<ReturnType<typeof lstat>>;
  try {
    manifestInfo = await lstat(manifestPath);
  } catch (error) {
    if (!isJsonRecord(error) || error.code !== "ENOENT") {
      throw new CliError("::error::Task publication manifest lookup failed.", 66);
    }
    await appendLines(process.env.GITHUB_OUTPUT, ["staged=false"]);
    console.log("No task publication staged.");
    return;
  }
  if (
    !manifestInfo.isFile() ||
    manifestInfo.isSymbolicLink() ||
    manifestInfo.nlink !== 1 ||
    manifestInfo.size > 64 * 1024
  ) {
    throw new CliError("::error::Task publication manifest is unsafe.", 66);
  }
  const handle = await open(manifestPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  let manifestBytes: string;
  try {
    const currentInfo = await handle.stat();
    if (!currentInfo.isFile() || currentInfo.nlink !== 1 || currentInfo.size > 64 * 1024) {
      throw new CliError("::error::Task publication manifest changed or is unsafe.", 66);
    }
    manifestBytes = await handle.readFile({ encoding: "utf8" });
    if (Buffer.byteLength(manifestBytes) !== currentInfo.size) {
      throw new CliError("::error::Task publication manifest changed during validation.", 66);
    }
  } finally {
    await handle.close();
  }

  const manifest = validateManifest(
    parseJson(manifestBytes, "::error::Task publication manifest is not valid JSON.", 66)
  );
  // This workflow may run in a public repository for a private task. Mask the
  // publication target and output metadata before policy errors or later steps.
  if (process.env.TASK_SOURCE_PRIVATE !== "false") {
    for (const value of [manifest.target_repository, manifest.dest_dir, manifest.commit_message]) {
      const escaped = value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
      console.log(`::add-mask::${escaped}`);
    }
  }
  if (mode === "stage") {
    // Only the protected validation job determines the early source admission.
    // A staged artifact is untrusted and conveys no destination authority.
    if (process.env.AW_PUBLICATION_SOURCE_AUTHORIZED !== "true") {
      throw new CliError("::error::Task publication source admission is missing or denied.", 77);
    }
  } else {
    // Every protected publisher must independently read current protected policy.
    const policy = readPublicationPolicy();
    validateRepositoryCapability(sourceRepository, policy, "release-source");
    validateRepositoryCapability(manifest.target_repository, policy, "release-target");
    validateRepositoryCapability(manifest.target_repository, policy, "pr");
  }

  const payloadDir = join(root, "payload");
  const payloadStats = await lstat(payloadDir).catch(() => null);
  if (!payloadStats?.isDirectory() || payloadStats.isSymbolicLink()) {
    throw new CliError("::error::Task publication payload directory is missing.", 66);
  }
  const fileCount = await validatePayload(payloadDir);
  if (fileCount < 1) {
    throw new CliError("::error::Task publication payload is empty.", 66);
  }

  if (mode === "stage") {
    // No target scope or writer inputs leave the unprivileged validation step.
    await appendLines(process.env.GITHUB_OUTPUT, ["staged=true"]);
    console.log("Task publication staged for encrypted transfer; protected authorization is pending.");
    return;
  }
  await appendLines(process.env.GITHUB_OUTPUT, [
    "staged=true",
    `target_repository=${manifest.target_repository}`,
    `dest_dir=${manifest.dest_dir}`,
    `delete_stale=${manifest.delete_stale}`,
    `commit_message=${manifest.commit_message}`,
    "commit_body=同步已验证的任务输出，保留目标仓库许可声明。",
    `payload_dir=${payloadDir}`,
  ]);
  if (process.env.TASK_SOURCE_PRIVATE !== "false") {
    console.log("Task publication validated for a private source.");
  } else {
    console.log(
      `Task publication validated: ${sourceRepository} -> ${manifest.target_repository}/${manifest.dest_dir}`
    );
  }
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
