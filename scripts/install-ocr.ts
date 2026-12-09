import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  appendFile,
  chmod,
  copyFile,
  mkdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { CliError, handleError, isMain, runCommand } from "./runtime-command.ts";

async function fileHash(path: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const input = createReadStream(path);
    input.on("error", reject);
    input.on("data", (chunk) => hash.update(chunk));
    input.on("end", () => resolve(hash.digest("hex")));
  });
}

export async function verifyAsset(
  binary: string,
  checksum: string,
  pinnedSha256: string
): Promise<boolean> {
  try {
    const binaryStat = await stat(binary);
    const checksumStat = await stat(checksum);
    if (
      !binaryStat.isFile() ||
      !checksumStat.isFile() ||
      binaryStat.size === 0 ||
      checksumStat.size === 0
    ) {
      return false;
    }
    const expected = (await readFile(checksum, "utf8")).trim().split(/\s+/)[0] ?? "";
    // The release checksum must agree with the digest pinned in policy, and the binary with both.
    return (
      /^[0-9a-f]{64}$/.test(pinnedSha256) &&
      expected === pinnedSha256 &&
      (await fileHash(binary)) === pinnedSha256
    );
  } catch {
    return false;
  }
}

export type DownloadFileOptions = {
  fetcher?: typeof fetch;
  wait?: (milliseconds: number) => Promise<void>;
  timeoutMs?: number;
};

const downloadTimeoutMs = 30_000;
const maxDownloadAttempts = 4;
const maxDownloadRetryDelayMs = 8_000;
const retryableDownloadStatuses = new Set([408, 429, 500, 502, 503, 504]);

function downloadRetryDelayMs(response: Response | undefined, attempt: number): number {
  const retryAfter = response?.headers.get("retry-after")?.trim();
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const requestedMs =
      Number.isFinite(seconds) && seconds >= 0
        ? seconds * 1000
        : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(requestedMs)) {
      return Math.min(Math.max(0, requestedMs), maxDownloadRetryDelayMs);
    }
  }
  return Math.min(1000 * 2 ** attempt, maxDownloadRetryDelayMs);
}

export async function downloadFile(
  url: string,
  path: string,
  options: DownloadFileOptions = {}
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? downloadTimeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new CliError("ERROR: invalid OCR download timeout.", 65);
  }
  const fetcher = options.fetcher ?? fetch;
  const wait =
    options.wait ??
    ((milliseconds: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, milliseconds);
      }));
  let lastError: unknown;
  for (let attempt = 0; attempt < maxDownloadAttempts; attempt += 1) {
    let response: Response;
    try {
      response = await fetcher(url, { signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      lastError = error;
      if (attempt + 1 === maxDownloadAttempts) break;
      await wait(downloadRetryDelayMs(undefined, attempt));
      continue;
    }
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}`);
      if (!retryableDownloadStatuses.has(response.status)) throw error;
      lastError = error;
      if (attempt + 1 === maxDownloadAttempts) break;
      await wait(downloadRetryDelayMs(response, attempt));
      continue;
    }
    let content: Buffer;
    try {
      content = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt + 1 === maxDownloadAttempts) break;
      await wait(downloadRetryDelayMs(undefined, attempt));
      continue;
    }
    await writeFile(path, content);
    return;
  }
  throw lastError ?? new Error("OCR download retry budget exhausted.");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 5) {
    throw new CliError(
      "Usage: install-ocr.ts <repository> <version> <asset> <sha256> <cache-dir>",
      64
    );
  }
  const [repository = "", version = "", asset = "", sha256 = "", cacheDir = ""] = args;
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
    !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version) ||
    !/^[a-z0-9][a-z0-9._-]*$/.test(asset) ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    !cacheDir
  ) {
    throw new CliError("ERROR: invalid OCR installer arguments.", 65);
  }
  const home = process.env.HOME ?? "";
  if (!home) {
    throw new CliError("ERROR: HOME is required.", 65);
  }
  const binary = join(cacheDir, asset);
  const checksum = join(cacheDir, `${asset}.sha256`);
  const binDir = join(home, ".local", "bin");
  const installed = join(binDir, "ocr");
  await mkdir(cacheDir, { recursive: true });
  await mkdir(binDir, { recursive: true });
  if (!(await verifyAsset(binary, checksum, sha256))) {
    await rm(binary, { force: true });
    await rm(checksum, { force: true });
    const baseUrl = `https://github.com/${repository}/releases/download/open-code-review-v${version}`;
    await downloadFile(`${baseUrl}/${asset}`, binary);
    await downloadFile(`${baseUrl}/${asset}.sha256`, checksum);
    if (!(await verifyAsset(binary, checksum, sha256))) {
      throw new CliError(
        "ERROR: OCR asset does not match the SHA-256 pinned in policies/review.json.",
        65
      );
    }
  }
  await copyFile(binary, installed);
  await chmod(installed, 0o755);
  if (process.env.GITHUB_PATH) {
    await appendFile(process.env.GITHUB_PATH, `${binDir}\n`, "utf8");
  }
  await runCommand(installed, ["--version"]);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
