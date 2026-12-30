import { spawn } from "node:child_process";
import { appendFile, readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { githubApiAudit } from "./github-api-request-audit.ts";

export class CliError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

type CommandOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  maxBuffer?: number;
  timeoutMs?: number;
};

export async function runCommand(
  command: string,
  args: readonly string[],
  options: CommandOptions = {}
): Promise<Buffer> {
  const isGithubApi = command === "gh" && args[0] === "api";
  if (isGithubApi) {
    const endpoint =
      args
        .slice(1)
        .find((argument) =>
          /^(?:\/?(?:repos\/|rate_limit(?:[?]|$))|https:\/\/api\.github\.com\/)/.test(argument)
        ) ?? "";
    githubApiAudit.cliStart(endpoint);
  }
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    let isSettled = false;
    const limit = options.maxBuffer ?? 50 * 1024 * 1024;
    const finish = (error?: unknown, output?: Buffer): void => {
      if (isSettled) {
        return;
      }
      isSettled = true;
      if (isGithubApi) githubApiAudit.cliFinish(error);
      if (timer) {
        clearTimeout(timer);
      }
      if (error !== undefined) {
        reject(error);
      } else {
        resolve(output ?? Buffer.alloc(0));
      }
    };
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            child.kill();
            finish(new CliError(`${command} timed out after ${options.timeoutMs} ms.`, 124));
          }, options.timeoutMs);

    child.stdout!.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        child.kill();
        finish(new CliError(`${command} output exceeded ${limit} bytes.`));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        child.kill();
        finish(new CliError(`${command} output exceeded ${limit} bytes.`));
        return;
      }
      stderr.push(chunk);
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (isSettled) {
        return;
      }
      if (code === 0) {
        finish(undefined, Buffer.concat(stdout));
        return;
      }
      const detail = Buffer.concat(stderr).toString("utf8").trim();
      const transient =
        /(?:HTTP\s+(?:408|429|5\d\d)\b|API rate limit exceeded|secondary rate limit|abuse detection|too many requests|could not resolve host|connection (?:reset|timed out))/i.test(
          detail
        );
      finish(
        new CliError(detail || `${command} exited with status ${code ?? 1}.`, transient ? 75 : (code ?? 1))
      );
    });

    if (options.input !== undefined) {
      child.stdin!.end(options.input);
    }
  });
}

export async function runText(
  command: string,
  args: readonly string[],
  options: CommandOptions = {}
): Promise<string> {
  return (await runCommand(command, args, options)).toString("utf8").trimEnd();
}

/**
 * Stream command output line by line without buffering its entire stdout.
 * A nonzero exit or spawn failure rejects the iterator, so validation cannot
 * pass on an incomplete diff. Only bounded stderr diagnostics are retained.
 */
export async function* runTextLines(
  command: string,
  args: readonly string[],
  options: Pick<CommandOptions, "cwd" | "env"> = {}
): AsyncGenerator<string> {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const stderr: Buffer[] = [];
  const stderrLimit = 64 * 1024;
  let stderrBytes = 0;
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderrBytes >= stderrLimit) return;
    const part = chunk.subarray(0, stderrLimit - stderrBytes);
    stderr.push(part);
    stderrBytes += part.length;
  });
  const completed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    }
  );
  // Attach a rejection handler before reading; a spawn failure may arrive first.
  void completed.catch(() => undefined);
  child.stdout.setEncoding("utf8");
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      yield line;
    }
    const result = await completed;
    if (result.code !== 0) {
      const diagnostic = Buffer.concat(stderr).toString("utf8").trim();
      throw new CliError(
        diagnostic || `${command} exited with status ${result.code ?? result.signal ?? "unknown"}.`,
        result.code ?? 1
      );
    }
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await completed.catch(() => undefined);
  }
}

export async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

export function parseJson(value: string, message: string, exitCode = 65): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new CliError(message, exitCode);
  }
}

/** Accept a JSON literal or an explicit @file handoff without shell quoting. */
export async function readJsonArgument(value: string, message: string): Promise<unknown> {
  if (!value.startsWith("@")) return parseJson(value, message, 65);
  try {
    if (value.length === 1) throw new Error("Missing JSON file path.");
    return await readJson(value.slice(1));
  } catch {
    throw new CliError(message, 65);
  }
}

export async function appendLines(
  path: string | undefined,
  lines: readonly string[]
): Promise<void> {
  if (!path) {
    return;
  }
  await appendFile(path, `${lines.join("\n")}\n`, "utf8");
}

export function isMain(metaUrl: string): boolean {
  const entry = process.argv[1];
  return entry !== undefined && metaUrl === pathToFileURL(entry).href;
}

export function handleError(error: unknown): never {
  if (error instanceof CliError) {
    console.error(error.message);
    process.exit(error.exitCode);
  }
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exit(1);
}
