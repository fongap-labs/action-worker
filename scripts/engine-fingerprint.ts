import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { CliError, handleError, isMain } from "./runtime-command.ts";

/**
 * The fingerprint identifies one engine build input set: the locked rust-engine
 * source tree plus every external input that can change the produced binary.
 * It never contains a commit number, a run id, a downstream SHA or a timestamp,
 * so the same effective inputs always resolve to the same published artifact.
 */
export const FINGERPRINT_FORMAT = "aw-engine-fingerprint/v1";

/**
 * Normalized build command. Every producer, verifier and local fallback uses the
 * same locked release build; changing this string is a deliberate new fingerprint.
 */
export const BUILD_RECIPE = "cargo build --locked --release";

export type Toolchain = {
  channel: string;
  components: string[];
  profile: string;
};

export type FingerprintInputs = {
  rustTree: string;
  toolchain: Toolchain;
  buildRecipe?: string;
};

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const CHANNEL_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const COMPONENT_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** Parse the pinned toolchain file. Only exact stable channels are accepted. */
export function parseToolchain(source: string): Toolchain {
  let channel = "";
  let profile = "minimal";
  const components: string[] = [];
  for (const line of source.split(/\r?\n/)) {
    const match = /^\s*([a-z_]+)\s*=\s*(.+?)\s*$/.exec(line);
    if (!match) continue;
    const key = match[1];
    const raw = match[2] ?? "";
    if (key === "channel") {
      channel = raw.replace(/^"|"$/g, "");
    } else if (key === "profile") {
      profile = raw.replace(/^"|"$/g, "");
    } else if (key === "components") {
      const list = /^\[(.*)\]$/.exec(raw)?.[1] ?? "";
      for (const item of list.split(",")) {
        const component = item.trim().replace(/^"|"$/g, "");
        if (component) components.push(component);
      }
    }
  }
  components.sort();
  if (
    !CHANNEL_PATTERN.test(channel) ||
    !/^[a-z][a-z0-9-]*$/.test(profile) ||
    !components.every((component) => COMPONENT_PATTERN.test(component)) ||
    new Set(components).size !== components.length
  ) {
    throw new CliError("Rust toolchain pin is invalid.", 65);
  }
  return { channel, components, profile };
}

/**
 * Canonical byte order for hashing: fixed field order, LF endings, no padding.
 * Unknown fields are impossible because the builder is the only serializer.
 */
export function canonicalFingerprintText(inputs: FingerprintInputs): string {
  if (!SHA_PATTERN.test(inputs.rustTree)) {
    throw new CliError("Rust engine source tree is invalid.", 65);
  }
  const { channel, components, profile } = inputs.toolchain;
  if (!CHANNEL_PATTERN.test(channel) || !/^[a-z][a-z0-9-]*$/.test(profile)) {
    throw new CliError("Rust toolchain pin is invalid.", 65);
  }
  const recipe = inputs.buildRecipe ?? BUILD_RECIPE;
  if (!/^[a-z0-9][a-z0-9 .:/=+_-]*$/.test(recipe)) {
    throw new CliError("Engine build recipe is invalid.", 65);
  }
  return [
    FINGERPRINT_FORMAT,
    `rust_tree=${inputs.rustTree}`,
    `toolchain_channel=${channel}`,
    `toolchain_components=${components.join(",")}`,
    `toolchain_profile=${profile}`,
    `build_recipe=${recipe}`,
    "",
  ].join("\n");
}

export function computeFingerprint(inputs: FingerprintInputs): string {
  return createHash("sha256").update(canonicalFingerprintText(inputs)).digest("hex");
}

function git(root: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 8 * 1024 * 1024,
  }).trim();
}

/** Read the locked source identity for one central commit from the local clone. */
export function readCentralInputs(root: string, centralSha: string): FingerprintInputs {
  if (!SHA_PATTERN.test(centralSha)) {
    throw new CliError("Central commit SHA is invalid.", 65);
  }
  const rustTree = git(root, ["rev-parse", `${centralSha}:rust-engine`]);
  const toolchainSource = git(root, ["show", `${centralSha}:rust-engine/rust-toolchain.toml`]);
  return { rustTree, toolchain: parseToolchain(toolchainSource) };
}

export function engineFingerprint(root: string, centralSha: string): string {
  return computeFingerprint(readCentralInputs(root, centralSha));
}

function main(): void {
  const args = process.argv.slice(2);
  const centralSha = args[0] ?? "";
  const rootIndex = args.indexOf("--root");
  const root = rootIndex >= 0 ? (args[rootIndex + 1] ?? "") : process.cwd();
  const githubOutput = args.includes("--github-output");
  if (!centralSha || !root) {
    throw new CliError(
      "Usage: engine-fingerprint.ts <central-sha> [--root <repository-root>] [--github-output]",
      64
    );
  }
  const inputs = readCentralInputs(root, centralSha);
  const fingerprint = computeFingerprint(inputs);
  const lines = [
    `fingerprint=${fingerprint}`,
    `rust_tree=${inputs.rustTree}`,
    `toolchain_channel=${inputs.toolchain.channel}`,
  ];
  if (githubOutput) {
    const output = process.env.GITHUB_OUTPUT;
    if (!output) throw new CliError("GitHub output file is required.", 65);
    appendFileSync(output, `${lines.join("\n")}\n`, "utf8");
    return;
  }
  console.log(JSON.stringify({ fingerprint, ...inputs }, null, 2));
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    handleError(error);
  }
}
