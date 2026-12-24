import { lstat, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CliError, handleError, isMain } from "./runtime-command.ts";

export async function erasePrivateCiTokenOutput(
  runnerTemp: string,
  token: string
): Promise<number> {
  const commandDirectory = join(runnerTemp, "_runner_file_commands");
  const names = await readdir(commandDirectory);
  let erased = 0;
  for (const name of names) {
    if (!name.startsWith("set_output_")) continue;
    const path = join(commandDirectory, name);
    const info = await lstat(path);
    if (!info.isFile()) continue;
    const contents = await readFile(path);
    if (!contents.includes(token)) continue;
    await writeFile(path, Buffer.alloc(contents.length), { mode: info.mode });
    await unlink(path);
    erased++;
  }
  if (erased === 0) {
    throw new CliError("Private CI read token output could not be removed from runner files.", 77);
  }
  return erased;
}

export async function revokePrivateCiReadToken(
  token: string,
  runnerTemp: string,
  apiUrl = "https://api.github.com",
  request: typeof fetch = fetch
): Promise<void> {
  // Treat the token as opaque: GitHub can change its installation-token format.
  // Reject only values unsafe for an Authorization header; the revoke endpoint
  // must still confirm that this is a valid installation token.
  if (!/^[\x21-\x7e]{20,4096}$/.test(token)) {
    throw new CliError("Private CI read token is unavailable or malformed.", 77);
  }
  const endpoint = `${apiUrl.replace(/\/+$/, "")}/installation/token`;
  let revoked = false;
  try {
    const response = await request(endpoint, {
      method: "DELETE",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(15_000),
    });
    revoked = response.status === 204;
  } finally {
    await erasePrivateCiTokenOutput(runnerTemp, token);
  }
  if (!revoked) {
    throw new CliError("Private CI read token could not be revoked; target CI is blocked.", 77);
  }
}

async function main(): Promise<void> {
  const token = process.env.AW_PRIVATE_CI_READ_TOKEN ?? "";
  const runnerTemp = process.env.RUNNER_TEMP ?? "";
  if (!runnerTemp) {
    throw new CliError("Runner temporary directory is unavailable.", 77);
  }
  await revokePrivateCiReadToken(
    token,
    runnerTemp,
    process.env.GITHUB_API_URL || "https://api.github.com"
  );
  process.env.AW_PRIVATE_CI_READ_TOKEN = "";
  console.log("Private CI read token revoked and removed from runner output files.");
}

if (isMain(import.meta.url)) main().catch(handleError);
