import { assertOrdinaryDevelopmentTarget, readBranchPolicy } from "./branch-publication-policy.ts";
import { copyFile, lstat, readdir, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import {
  type DependencyRepairRequest,
  decodeGithubContent,
  parseDependencyRepairManifest,
  resolveDependencyRepairFacts,
  resolveRepairFile,
  selectDependencyRepair,
} from "./dependency-repair.ts";
import { GithubReader } from "./github-api.ts";
import { CliError, handleError, isMain, parseJson, runText } from "./runtime-command.ts";

// The checkout does not persist credentials, so authenticate the push through the environment
// instead of a token written to .git/config or placed on the command line.
export function gitPushEnvironment(
  token: string,
  serverUrl = process.env.GITHUB_SERVER_URL ?? "https://github.com"
): NodeJS.ProcessEnv {
  const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${serverUrl.replace(/\/+$/, "")}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}

function safeRelativePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 512 &&
    !value.startsWith("/") &&
    !/^[A-Za-z]:[\\/]/.test(value) &&
    !value.split(/[\\/]+/).includes("..") &&
    /^[A-Za-z0-9._/-]+$/.test(value)
  );
}

function confined(root: string, path: string): string {
  const base = resolve(root);
  const target = resolve(base, path);
  if (target !== base && !target.startsWith(base + sep)) {
    throw new CliError(`Dependency repair publish path escapes root: ${path}.`, 77);
  }
  return target;
}

async function filesUnder(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = String(entry).replaceAll("\\", "/");
    if (!safeRelativePath(path)) {
      throw new CliError("Dependency repair artifact contains an invalid path.", 77);
    }
    const details = await lstat(confined(root, path));
    if (details.isFile()) {
      files.push(path);
    } else if (!details.isDirectory()) {
      throw new CliError("Dependency repair artifact contains a non-regular entry.", 77);
    }
  }
  return files.sort();
}

// The repair grant is read from the base the PR opened against, so a manifest
// landing on main while the PR is open cannot widen the approved output paths.
export function repairManifestPath(repository: string, baseSha: string): string {
  return `repos/${repository}/contents/.github/dependency-repair.json?ref=${baseSha}`;
}

async function main(): Promise<void> {
  const [
    repository = "",
    prRaw = "",
    headSha = "",
    headRef = "",
    baseSha = "",
    repairId = "",
    rawOutputPaths = "",
    stagingRoot = "",
    targetRoot = "",
  ] = process.argv.slice(2);
  const token = process.env.AW_CONTROL_TOKEN ?? "";
  const pushToken = process.env.AW_REPAIR_PUSH_API_TOKEN ?? "";
  const prNumber = Number(prRaw);
  const outputPaths = parseJson(
    rawOutputPaths,
    "Dependency repair output paths must be valid JSON.",
    64
  );
  if (!pushToken) {
    throw new CliError(
      "AW_REPAIR_PUSH_API_TOKEN is required for dependency repair branch writes; no control PAT fallback is permitted.",
      77
    );
  }
  if (
    !token ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
    !Number.isInteger(prNumber) ||
    prNumber < 1 ||
    !/^[0-9a-f]{40}$/.test(headSha) ||
    !/^[A-Za-z0-9._/-]+$/.test(headRef) ||
    !/^[0-9a-f]{40}$/.test(baseSha) ||
    !/^[a-z][a-z0-9-]{0,63}$/.test(repairId) ||
    !Array.isArray(outputPaths) ||
    !outputPaths.every(safeRelativePath) ||
    !stagingRoot ||
    !targetRoot
  ) {
    throw new CliError("Dependency repair publish arguments are invalid.", 64);
  }

  const request: DependencyRepairRequest = {
    schema_version: "1",
    request_id: `publish:${repository.replace("/", "-")}:${prNumber}:${headSha.slice(0, 12)}`,
    repository,
    pr_number: prNumber,
    head_sha: headSha,
  };
  const reader = new GithubReader(process.env.GITHUB_API_URL ?? "https://api.github.com", token);
  const facts = await resolveDependencyRepairFacts(reader, request);
  await assertOrdinaryDevelopmentTarget(
    (path) => reader.get(path),
    facts.repository,
    facts.base_ref ?? "",
    readBranchPolicy()
  );
  if (facts.base_sha !== baseSha || facts.head_ref !== headRef) {
    throw new CliError("Dependency repair PR moved before publication.", 75);
  }

  const manifestResponse = await reader.get(repairManifestPath(repository, baseSha));
  const manifest = parseDependencyRepairManifest(
    parseJson(
      decodeGithubContent(manifestResponse),
      "Dependency repair manifest must be valid JSON.",
      65
    )
  );
  const repair = selectDependencyRepair(manifest, facts);
  if (
    !repair ||
    repair.id !== repairId ||
    JSON.stringify([...repair.output_paths].sort()) !==
      JSON.stringify([...(outputPaths as string[])].sort())
  ) {
    throw new CliError("Dependency repair grant changed before publication.", 77);
  }

  const staged = await filesUnder(stagingRoot);
  if (staged.length < 1 || staged.some((path) => !(outputPaths as string[]).includes(path))) {
    throw new CliError("Dependency repair artifact contains unauthorized paths.", 77);
  }

  const checkedOutSha = await runText("git", ["rev-parse", "HEAD"], { cwd: targetRoot });
  if (checkedOutSha !== headSha) {
    throw new CliError("Dependency repair checkout no longer matches the approved PR head.", 75);
  }

  for (const path of staged) {
    const source = await resolveRepairFile(stagingRoot, path);
    const details = await stat(source);
    if (!details.isFile() || details.size > 50 * 1024 * 1024) {
      throw new CliError(`Dependency repair artifact is invalid: ${path}.`, 66);
    }
    const destination = await resolveRepairFile(targetRoot, path, true);
    await copyFile(source, destination);
  }

  await runText("git", ["add", "--", ...staged], { cwd: targetRoot });
  const stagedDiff = (
    await runText("git", ["diff", "--cached", "--name-only", "--no-renames"], { cwd: targetRoot })
  )
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
  if (
    stagedDiff.length < 1 ||
    stagedDiff.some((path) => !(outputPaths as string[]).includes(path))
  ) {
    throw new CliError("Dependency repair staged unauthorized paths.", 77);
  }

  await runText("git", ["config", "user.name", "fongap"], { cwd: targetRoot });
  await runText("git", ["config", "user.email", "26006683+fongap@users.noreply.github.com"], {
    cwd: targetRoot,
  });
  await runText(
    "git",
    [
      "commit",
      "-m",
      `chore(deps): refresh generated dependency files [${repairId}]`,
      "-m",
      "同步声明依赖对应的生成文件，修复已验证的依赖偏离。",
    ],
    { cwd: targetRoot }
  );
  const latest = await resolveDependencyRepairFacts(reader, request);
  if (
    latest.base_ref !== facts.base_ref ||
    latest.base_sha !== baseSha ||
    latest.head_ref !== headRef
  ) {
    throw new CliError("Dependency repair PR moved before push.", 75);
  }
  await assertOrdinaryDevelopmentTarget(
    (path) => reader.get(path),
    repository,
    latest.base_ref ?? "",
    readBranchPolicy()
  );
  await runText("git", ["push", "origin", `HEAD:refs/heads/${headRef}`], {
    cwd: targetRoot,
    env: gitPushEnvironment(pushToken),
    timeoutMs: 60_000,
  });

  console.log(
    JSON.stringify({
      repository,
      pr_number: prNumber,
      previous_head_sha: headSha,
      head_ref: headRef,
      repair_id: repairId,
      outputs: stagedDiff,
    })
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
