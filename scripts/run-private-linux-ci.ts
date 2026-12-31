import { chmod, copyFile, mkdir, realpath } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { CliError, handleError, isMain } from "./runtime-command.ts";

const SANDBOX_ROOT = "/tmp/aw-private-ci";

export type PrivateLinuxSandboxOptions = {
  workspace: string;
  runnerTemp: string;
  home: string;
  wrapper: string;
  command: string;
  commandArgs: readonly string[];
  environment: NodeJS.ProcessEnv;
};

function isWithin(root: string, path: string): boolean {
  const value = relative(root, path);
  return value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value);
}

function sandboxPath(path: string, workspace: string): string {
  const resolved = resolve(path);
  if (!isWithin(workspace, resolved)) return path;
  const value = relative(workspace, resolved).split(sep).join("/");
  return value ? `${SANDBOX_ROOT}/${value}` : SANDBOX_ROOT;
}

export function privateLinuxSandboxArguments(
  options: PrivateLinuxSandboxOptions,
  resolverPath?: string
): string[] {
  if (options.environment.TARGET_PRIVATE !== "true") {
    throw new CliError("Private Linux sandbox requires a verified private target.", 77);
  }
  const workspace = resolve(options.workspace);
  const target = resolve(workspace, "target");
  const control = resolve(workspace, "ci-control");
  const worker = resolve(workspace, "aw");
  const output = resolve(options.runnerTemp, "aw-private-ci-output");
  const wrapper = resolve(options.wrapper);
  if (
    !isWithin(workspace, target) ||
    !isWithin(workspace, control) ||
    !isWithin(workspace, worker) ||
    isWithin(workspace, wrapper)
  ) {
    throw new CliError("Private Linux CI sandbox paths are invalid.", 77);
  }
  const args = [
    // Dependency fetches still need the runner network; the sandbox removes runner files and processes.
    "--die-with-parent",
    "--new-session",
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--ro-bind",
    "/",
    "/",
    "--tmpfs",
    "/tmp",
    "--dir",
    SANDBOX_ROOT,
    "--dir",
    `${SANDBOX_ROOT}/target`,
    "--bind",
    target,
    `${SANDBOX_ROOT}/target`,
    "--dir",
    `${SANDBOX_ROOT}/ci-control`,
    "--ro-bind",
    control,
    `${SANDBOX_ROOT}/ci-control`,
    "--dir",
    `${SANDBOX_ROOT}/aw`,
    "--ro-bind",
    worker,
    `${SANDBOX_ROOT}/aw`,
    "--dir",
    `${SANDBOX_ROOT}/runner-output`,
    "--bind",
    output,
    `${SANDBOX_ROOT}/runner-output`,
    "--tmpfs",
    options.runnerTemp,
    "--tmpfs",
    workspace,
    "--tmpfs",
    options.home,
    "--tmpfs",
    "/home",
    "--tmpfs",
    "/root",
    "--tmpfs",
    "/run",
    // Ubuntu uses a systemd-resolved symlink here. Expose only the resolver file, never /run itself.
    ...(resolverPath === "/run/systemd/resolve/stub-resolv.conf" ||
    resolverPath === "/run/systemd/resolve/resolv.conf"
      ? ["--ro-bind", resolverPath, resolverPath]
      : []),
    "--tmpfs",
    "/var/tmp",
    "--dir",
    "/tmp/home",
    "--dir",
    "/tmp/runner",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--chdir",
    `${SANDBOX_ROOT}/target`,
    "--clearenv",
  ];
  const safeEnvironmentNames = [
    "CI",
    "CENTRAL_CI_BASE_SHA",
    "CENTRAL_CI_HEAD_SHA",
    "CENTRAL_CI_PR_NUMBER",
    "CENTRAL_CI_SHARD",
    "CENTRAL_CI_TARGET_BRANCH",
    "GITHUB_ACTIONS",
    "GITHUB_API_URL",
    "GITHUB_REF",
    "GITHUB_REF_NAME",
    "GITHUB_REPOSITORY",
    "GITHUB_RUN_ATTEMPT",
    "GITHUB_RUN_ID",
    "GITHUB_SERVER_URL",
    "GITHUB_SHA",
    "NODE_OPTIONS",
    "PATH",
    "RUNNER_ARCH",
    "RUNNER_OS",
    "TARGET_REPOSITORY",
  ] as const;
  const safeEnvironment: Record<string, string> = {
    CENTRAL_CI_AW_ROOT: `${SANDBOX_ROOT}/aw`,
    CENTRAL_CI_FAILURE_FILE: `${SANDBOX_ROOT}/runner-output/central-ci-linux.failure`,
    GITHUB_ENV: "/tmp/runner/github-env",
    GITHUB_OUTPUT: "/tmp/runner/github-output",
    GITHUB_PATH: "/tmp/runner/github-path",
    GITHUB_STEP_SUMMARY: "/tmp/runner/step-summary",
    GITHUB_WORKSPACE: SANDBOX_ROOT,
    HOME: "/tmp/home",
    RUNNER_TEMP: "/tmp/runner",
    TARGET_PRIVATE: "true",
    TEMP: "/tmp",
    TMP: "/tmp",
    TMPDIR: "/tmp",
  };
  for (const name of safeEnvironmentNames) {
    const value = options.environment[name];
    if (value !== undefined) safeEnvironment[name] = value;
  }
  for (const [name, value] of Object.entries(safeEnvironment)) {
    args.push("--setenv", name, value);
  }
  args.push(
    "--",
    "/bin/bash",
    `${SANDBOX_ROOT}/runner-output/ci-wrapper.sh`,
    sandboxPath(options.command, workspace),
    ...options.commandArgs.map((argument) => sandboxPath(argument, workspace))
  );
  return args;
}

export async function runPrivateLinuxCi(options: PrivateLinuxSandboxOptions): Promise<number> {
  if (options.environment.TARGET_PRIVATE !== "true") {
    throw new CliError("Private Linux sandbox requires a verified private target.", 77);
  }
  const workspace = await realpath(options.workspace);
  const runnerTemp = await realpath(options.runnerTemp);
  const home = await realpath(options.home);
  const wrapper = await realpath(options.wrapper);
  for (const path of [
    resolve(workspace, "target"),
    resolve(workspace, "ci-control"),
    resolve(workspace, "aw"),
  ]) {
    const actual = await realpath(path);
    if (!isWithin(workspace, actual)) {
      throw new CliError("Private Linux CI sandbox source escaped the workspace.", 77);
    }
  }
  await mkdir(resolve(runnerTemp, "aw-private-ci-output"), { recursive: true, mode: 0o700 });
  const outputDirectory = resolve(runnerTemp, "aw-private-ci-output");
  const sandboxWrapper = resolve(outputDirectory, "ci-wrapper.sh");
  await copyFile(wrapper, sandboxWrapper);
  await chmod(sandboxWrapper, 0o500);
  const resolverPath = await realpath("/etc/resolv.conf");
  const args = privateLinuxSandboxArguments(
    { ...options, workspace, runnerTemp, home, wrapper },
    resolverPath
  );
  const result = spawnSync("bwrap", args, {
    env: { PATH: options.environment.PATH ?? "/usr/bin:/bin" },
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) {
    throw new CliError("Bubblewrap could not start private Linux CI.", 77);
  }
  return result.status ?? 77;
}

async function main(): Promise<void> {
  const [wrapper = "", command = "", ...commandArgs] = process.argv.slice(2);
  if (!wrapper || !command || !process.env.GITHUB_WORKSPACE || !process.env.RUNNER_TEMP || !process.env.HOME) {
    throw new CliError(
      "Usage: run-private-linux-ci.ts <wrapper> <command> [args...] with runner environment.",
      64
    );
  }
  const code = await runPrivateLinuxCi({
    workspace: process.env.GITHUB_WORKSPACE,
    runnerTemp: process.env.RUNNER_TEMP,
    home: process.env.HOME,
    wrapper,
    command,
    commandArgs,
    environment: process.env,
  });
  process.exitCode = code;
}

if (isMain(import.meta.url)) main().catch(handleError);
