/** Bound a trusted Windows CI native command without interpreting target-controlled shell text. */
import { spawn, spawnSync } from "node:child_process";

const HEARTBEAT_MS = 60_000;
const MAX_TIMEOUT_SECONDS = 3600;
const invocationVariable = "AW_DELTA_PHASE_INVOCATION";
const packageNameKeys = ["ARCHIVE", "LAUNCHER", "EXECUTABLE", "CLI", "COMMAND"] as const;
const packageNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Pass nonsecret, centrally derived package names explicitly across the bounded process hop. */
export function resolvePhaseInvocation(
  stage: string,
  input: string[],
  inheritedEnv: NodeJS.ProcessEnv = process.env
): {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  packageNames?: Record<string, string>;
} | null {
  const env = { ...inheritedEnv };
  const packageNames: Record<string, string> = {};
  let offset = 0;
  if (input[0] === "--trusted-package-names") {
    if (stage !== "release-build" || input.length < packageNameKeys.length + 2) {
      return null;
    }
    for (let i = 0; i < packageNameKeys.length; i += 1) {
      const value = input[i + 1];
      if (!value || !packageNamePattern.test(value)) return null;
      env[`AW_PACKAGE_${packageNameKeys[i]}`] = value;
      packageNames[packageNameKeys[i]] = value;
    }
    offset = packageNameKeys.length + 1;
  }
  const command = input[offset];
  if (!command) return null;
  return {
    command,
    args: input.slice(offset + 1),
    env,
    ...(offset > 0 ? { packageNames } : {}),
  };
}

const wrapper = [
  "$ErrorActionPreference = 'Stop'",
  "$PSNativeCommandUseErrorActionPreference = $false",
  "$invocation = $env:AW_DELTA_PHASE_INVOCATION | ConvertFrom-Json",
  "Remove-Item Env:AW_DELTA_PHASE_INVOCATION",
  "$names = $invocation.packageNames",
  "if ($null -ne $names) {",
  "  foreach ($key in @('ARCHIVE', 'LAUNCHER', 'EXECUTABLE', 'CLI', 'COMMAND')) {",
  "    $property = $names.PSObject.Properties[$key]",
  "    if ($null -eq $property -or [string]$property.Value -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}
  "& ([string]$invocation.command) @childArgs",
  "if ($null -eq $LASTEXITCODE) { exit 1 }",
  "exit $LASTEXITCODE",
].join("\n");

export function runBoundedCommand(
  stage: string,
  command: string,
  args: string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: "inherit", windowsHide: true, shell: false });
    const started = Date.now();
    let isSettled = false;
    const finish = (code: number) => {
      if (isSettled) return;
      isSettled = true;
      clearTimeout(deadline);
      clearInterval(heartbeat);
      resolve(code);
    };
    const heartbeat = setInterval(() => {
      console.log(
        `Delta Windows CI heartbeat stage=${stage} elapsed_s=${Math.floor((Date.now() - started) / 1000)}`
      );
    }, HEARTBEAT_MS);
    const deadline = setTimeout(() => {
      if (child.pid !== undefined && process.platform === "win32") {
        spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
          timeout: 10_000,
          stdio: "ignore",
          windowsHide: true,
        });
      }
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      child.unref();
      console.error(`Delta Windows CI phase timeout stage=${stage}`);
      finish(124);
    }, timeoutMs);
    child.once("error", () => finish(1));
    child.once("exit", (code) => finish(code ?? 1));
  });
}

async function main(): Promise<number> {
  const [stage, seconds, ...argv] = process.argv.slice(2);
  const timeout = Number(seconds);
  if (
    process.platform !== "win32" ||
    !stage ||
    !/^[a-z-]+$/.test(stage) ||
    !Number.isInteger(timeout) ||
    timeout < 1 ||
    timeout > MAX_TIMEOUT_SECONDS
  ) {
    return 64;
  }
  const invocation = resolvePhaseInvocation(stage, argv);
  if (!invocation) return 64;
  const env = {
    ...invocation.env,
    [invocationVariable]: JSON.stringify({
      command: invocation.command,
      args: invocation.args,
      ...(invocation.packageNames ? { packageNames: invocation.packageNames } : {}),
    }),
  };
  return runBoundedCommand(
    stage,
    "pwsh.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(wrapper, "utf16le").toString("base64"),
    ],
    timeout * 1000,
    env
  );
}

if (import.meta.main) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      process.exitCode = 1;
    });
}
) { exit 64 }",
  "    [System.Environment]::SetEnvironmentVariable(('AW_PACKAGE_' + $key), [string]$property.Value, 'Process')",
  "  }",
  "}",
  "$childArgs = @($invocation.args)",
  "& ([string]$invocation.command) @childArgs",
  "if ($null -eq $LASTEXITCODE) { exit 1 }",
  "exit $LASTEXITCODE",
].join("\n");

export function runBoundedCommand(
  stage: string,
  command: string,
  args: string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: "inherit", windowsHide: true, shell: false });
    const started = Date.now();
    let isSettled = false;
    const finish = (code: number) => {
      if (isSettled) return;
      isSettled = true;
      clearTimeout(deadline);
      clearInterval(heartbeat);
      resolve(code);
    };
    const heartbeat = setInterval(() => {
      console.log(
        `Delta Windows CI heartbeat stage=${stage} elapsed_s=${Math.floor((Date.now() - started) / 1000)}`
      );
    }, HEARTBEAT_MS);
    const deadline = setTimeout(() => {
      if (child.pid !== undefined && process.platform === "win32") {
        spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
          timeout: 10_000,
          stdio: "ignore",
          windowsHide: true,
        });
      }
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      child.unref();
      console.error(`Delta Windows CI phase timeout stage=${stage}`);
      finish(124);
    }, timeoutMs);
    child.once("error", () => finish(1));
    child.once("exit", (code) => finish(code ?? 1));
  });
}

async function main(): Promise<number> {
  const [stage, seconds, ...argv] = process.argv.slice(2);
  const timeout = Number(seconds);
  if (
    process.platform !== "win32" ||
    !stage ||
    !/^[a-z-]+$/.test(stage) ||
    !Number.isInteger(timeout) ||
    timeout < 1 ||
    timeout > MAX_TIMEOUT_SECONDS
  ) {
    return 64;
  }
  const invocation = resolvePhaseInvocation(stage, argv);
  if (!invocation) return 64;
  const env = {
    ...invocation.env,
    [invocationVariable]: JSON.stringify({ command: invocation.command, args: invocation.args }),
  };
  return runBoundedCommand(
    stage,
    "pwsh.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(wrapper, "utf16le").toString("base64"),
    ],
    timeout * 1000,
    env
  );
}

if (import.meta.main) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      process.exitCode = 1;
    });
}
