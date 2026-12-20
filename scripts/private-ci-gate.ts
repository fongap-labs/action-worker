import { GithubReader } from "./github-api.ts";
import {
  fetchAndVerifyPrivateCiForPull,
  type NativePrivateCiRequest,
} from "./private-ci-evidence.ts";
import {
  cacheImmutablePrivateEvidence,
  configuredPrivateCiWait,
  PrivateCiPendingError,
  waitForPrivateCiEvidence,
} from "./private-ci-wait.ts";
import {
  findDefaultBranch,
  isDefaultBranch,
  isGovernedBranch,
} from "./branch-publication-policy.ts";
import { appendLines, CliError, handleError, isMain } from "./runtime-command.ts";

const shaPattern = /^[0-9a-f]{40}$/;
const repoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function parseNativePrivateCiArgs(args: readonly string[]): NativePrivateCiRequest {
  if (args.length !== 7 && args.length !== 8) {
    throw new CliError(
      "Usage: private-ci-gate.ts <owner/repository> <pr> <base-sha> <head-sha> <merge-sha> <linux-shards-json> <has-windows> [target-branch] [--snapshot]",
      64
    );
  }
  const [
    repository = "",
    pr = "",
    baseSha = "",
    headSha = "",
    mergeSha = "",
    rawShards = "",
    windows = "",
    targetBranch = findDefaultBranch(repository) ?? "",
  ] = args;
  if (
    !isGovernedBranch(repository, targetBranch) ||
    !repoPattern.test(repository) ||
    !/^[1-9][0-9]*$/.test(pr) ||
    !Number.isSafeInteger(Number(pr)) ||
    !shaPattern.test(baseSha) ||
    !shaPattern.test(headSha) ||
    !shaPattern.test(mergeSha) ||
    (windows !== "true" && windows !== "false")
  ) {
    throw new CliError("Invalid native private CI identity arguments.", 64);
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawShards) as unknown;
  } catch {
    throw new CliError("Invalid native private CI Linux shard manifest.", 64);
  }
  if (
    !Array.isArray(decoded) ||
    decoded.length < 1 ||
    decoded.length > 8 ||
    !decoded.every((item) => typeof item === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(item)) ||
    new Set(decoded).size !== decoded.length
  ) {
    throw new CliError("Invalid native private CI Linux shard manifest.", 64);
  }
  return {
    repository,
    prNumber: Number(pr),
    baseSha,
    headSha,
    mergeSha,
    linuxShards: decoded as string[],
    hasWindows: windows === "true",
    ...(isDefaultBranch(repository, targetBranch) ? {} : { targetBranch }),
  };
}

export async function verifyPrivateCiSnapshot<T>(
  verify: () => Promise<T>
): Promise<{ pending: true } | { superseded: true } | { result: T }> {
  try {
    return { result: await verify() };
  } catch (error) {
    if (error instanceof PrivateCiPendingError) return { pending: true };
    // A completion event may carry an older immutable PR snapshot than the
    // current PR event. It is superseded, not a failed source build.
    if (error instanceof CliError && error.exitCode === 75) return { superseded: true };
    throw error;
  }
}

async function main(): Promise<void> {
  const token = process.env.AW_NATIVE_PRIVATE_CI_READ_TOKEN ?? "";
  if (!token) {
    throw new CliError("Native private CI requires a narrowly scoped source-read token.", 77);
  }
  const args = process.argv.slice(2);
  const snapshotOnly = args.at(-1) === "--snapshot";
  if (snapshotOnly) args.pop();
  const request = parseNativePrivateCiArgs(args);
  const reader = cacheImmutablePrivateEvidence(
    new GithubReader(process.env.GITHUB_API_URL ?? "https://api.github.com", token)
  );
  const verify = () => fetchAndVerifyPrivateCiForPull(reader, request);
  const wait = snapshotOnly
    ? undefined
    : configuredPrivateCiWait(process.env.AW_NATIVE_PRIVATE_CI_WAIT_SECONDS, 90_000);
  const result = snapshotOnly
    ? await verifyPrivateCiSnapshot(verify)
    : { result: wait ? await waitForPrivateCiEvidence(verify, wait) : await verify() };
  if ("pending" in result) {
    await appendLines(process.env.GITHUB_OUTPUT, ["native_private_ci_pending=true"]);
    console.log(JSON.stringify({ pending: true }));
    return;
  }
  if ("superseded" in result) {
    await appendLines(process.env.GITHUB_OUTPUT, ["native_private_ci_superseded=true"]);
    console.log(JSON.stringify({ superseded: true }));
    return;
  }
  const verified = result.result;
  if ("bootstrap" in verified) {
    await appendLines(process.env.GITHUB_OUTPUT, ["private_ci_bootstrap_verified=true"]);
    console.log(
      "Exact approved private CI caller initialization verified; no source code changed or executed."
    );
    return;
  }
  await appendLines(process.env.GITHUB_OUTPUT, [
    `native_private_ci_verified=true`,
    `native_private_ci_run_id=${verified.runId}`,
    `native_private_ci_attempt=${verified.runAttempt}`,
  ]);
  console.log(
    JSON.stringify({ verified: true, runId: verified.runId, attempt: verified.runAttempt })
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
