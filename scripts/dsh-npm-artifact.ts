import { createHash } from "node:crypto";
import { isJsonRecord } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";

/** Resolve and hash the exact official npm distribution, never reuse the baseline hash. */
export async function resolveDshNpmArtifact(version: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new CliError("Invalid DSH npm version.", 65);
  const origin = "https://registry.npmjs.org";
  const tarball = `${origin}/@deepseek-ai/dsh/-/dsh-${version}.tgz`;
  const get = (url: string) => fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
  const metadataResponse = await get(`${origin}/@deepseek-ai%2Fdsh/${version}`);
  if (!metadataResponse.ok) throw new CliError("Official DSH npm metadata unavailable.", 65);
  const metadata: unknown = await metadataResponse.json();
  if (!isJsonRecord(metadata) || metadata.name !== "@deepseek-ai/dsh" || metadata.version !== version ||
      !isJsonRecord(metadata.dist) || metadata.dist.tarball !== tarball ||
      typeof metadata.dist.integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(metadata.dist.integrity)) {
    throw new CliError("Official DSH npm metadata identity invalid.", 65);
  }
  const response = await get(tarball);
  if (!response.ok || !response.body) throw new CliError("Official DSH npm artifact unavailable.", 65);
  const h256 = createHash("sha256");
  const h512 = createHash("sha512");
  let size = 0;
  const reader = response.body.getReader();
  while (true) {
    const {done, value} = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 32 * 1024 * 1024) { await reader.cancel(); throw new CliError("DSH artifact exceeds verified size boundary.", 65); }
    h256.update(value); h512.update(value);
  }
  if (!size || `sha512-${h512.digest("base64")}` !== metadata.dist.integrity) throw new CliError("DSH artifact integrity mismatch.", 65);
  return `sha256:${h256.digest("hex")}`;
}
