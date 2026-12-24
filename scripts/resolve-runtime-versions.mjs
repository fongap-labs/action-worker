import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is string} */
function isExactVersion(value) {
  return typeof value === "string" && /^\d+\.\d+\.\d+$/.test(value);
}

/** @param {Record<string, unknown>} catalog @param {string} key */
function versionFor(catalog, key) {
  const entry = catalog[key];
  if (!isRecord(entry) || entry.class !== "toolchain" || typeof entry.version !== "string") {
    throw new Error("Required runtime baseline is missing.");
  }
  return entry.version;
}

/** @typedef {{node: string, python: string, pnpm: string, rust: string, actionlint: string, wrangler: string}} RuntimeVersions */

/** @param {unknown} value @returns {RuntimeVersions} */
export function parseRuntimeCatalog(value, platform = process.platform) {
  if (!isRecord(value) || value.schema_version !== 1 || !isRecord(value.catalog)) {
    throw new Error("Central runtime catalog is invalid.");
  }
  const node = versionFor(value.catalog, "tool:node");
  const pythonDefault = versionFor(value.catalog, "tool:python");
  const pythonLinux = versionFor(value.catalog, "tool:python-linux");
  const pnpm = versionFor(value.catalog, "tool:pnpm");
  const rust = versionFor(value.catalog, "tool:rust");
  const actionlint = versionFor(value.catalog, "tool:actionlint");
  const wrangler = versionFor(value.catalog, "tool:wrangler");
  const python =
    platform === "linux"
      ? pythonLinux
      : platform === "win32" || platform === "darwin"
        ? pythonDefault
        : undefined;
  if (
    !isExactVersion(node) ||
    !isExactVersion(pythonDefault) ||
    !isExactVersion(pythonLinux) ||
    !isExactVersion(python) ||
    !isExactVersion(pnpm) ||
    !isExactVersion(rust) ||
    !isExactVersion(actionlint) ||
    !isExactVersion(wrangler)
  ) {
    throw new Error("Central runtime catalog contains an invalid version.");
  }
  return {
    node,
    python: /** @type {string} */ (python),
    pnpm,
    rust,
    actionlint,
    wrangler,
  };
}

/**
 * Only the central catalog determines installed versions. Project metadata
 * determines whether pnpm is needed, not its version.
 * @param {unknown} policy
 * @param {string | undefined} packageManager
 */
export function resolveRuntimeVersions(policy, packageManager, platform = process.platform) {
  const runtime = parseRuntimeCatalog(policy, platform);
  return {
    ...runtime,
    requires_pnpm: packageManager?.startsWith("pnpm@") === true,
  };
}

/** @param {string} path @param {number} [maxBytes] */
function readOptionalFile(path, maxBytes = 262144) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
  if (!stat.isFile() || stat.size > maxBytes) throw new Error("Invalid project runtime declaration.");
  return readFileSync(path, "utf8");
}

/** @param {string | undefined} root @param {unknown} [policyValue] */
export function readRuntimePlan(root, policyValue) {
  const policy =
    policyValue ??
    JSON.parse(readFileSync(new URL("../policies/dependency-versions.json", import.meta.url), "utf8"));
  if (root === undefined) return resolveRuntimeVersions(policy, undefined);
  const manifest = readOptionalFile(join(root, "package.json"));
  let packageManager;
  if (manifest !== undefined) {
    const value = JSON.parse(manifest);
    if (!isRecord(value)) throw new Error("Invalid project package declaration.");
    if (typeof value.packageManager === "string") packageManager = value.packageManager;
  }
  return resolveRuntimeVersions(policy, packageManager);
}

/** @param {string} root @param {RuntimeVersions} runtime @param {{write?: boolean}} [options] */
export function syncDerivedRuntimeFiles(root, runtime, options = {}) {
  const shouldWrite = options.write !== false;
  const changes = [];
  /** @param {string} relativePath @param {(value: Record<string, unknown>) => void} update */
  const updateJson = (relativePath, update) => {
    const path = join(root, relativePath);
    const source = readOptionalFile(path, relativePath === "package-lock.json" ? 10 * 1024 * 1024 : undefined);
    if (source === undefined) throw new Error("Required derived toolchain file is missing.");
    let value;
    try {
      value = JSON.parse(source);
    } catch {
      throw new Error("Derived toolchain file is invalid.");
    }
    if (!isRecord(value)) throw new Error("Derived toolchain file is invalid.");
    update(value);
    const content = `${JSON.stringify(value, null, 2)}\n`;
    if (content !== source) {
      if (shouldWrite) writeFileSync(path, content, "utf8");
      changes.push(relativePath);
    }
  };
  updateJson("package.json", (manifest) => {
    const engines = isRecord(manifest.engines) ? manifest.engines : {};
    engines.node = runtime.node;
    manifest.engines = engines;
  });
  updateJson("package-lock.json", (lock) => {
    if (!isRecord(lock.packages) || !isRecord(lock.packages[""])) {
      throw new Error("Derived toolchain file is invalid.");
    }
    const rootPackage = lock.packages[""];
    const engines = isRecord(rootPackage.engines) ? rootPackage.engines : {};
    engines.node = runtime.node;
    rootPackage.engines = engines;
  });

  const rustPath = join(root, "rust-engine/rust-toolchain.toml");
  const rustSource = readOptionalFile(rustPath);
  if (rustSource === undefined) throw new Error("Required derived toolchain file is missing.");
  const channels = [...rustSource.matchAll(/^\s*channel\s*=\s*"([^"]+)"\s*$/gm)];
  if (channels.length !== 1) throw new Error("Derived Rust toolchain file is invalid.");
  const channelLine = channels[0]?.[0];
  const previousChannel = channels[0]?.[1];
  if (!channelLine || !previousChannel) throw new Error("Derived Rust toolchain file is invalid.");
  const rustContent = rustSource.replace(channelLine, channelLine.replace(previousChannel, runtime.rust));
  if (rustContent !== rustSource) {
    if (shouldWrite) writeFileSync(rustPath, rustContent, "utf8");
    changes.push("rust-engine/rust-toolchain.toml");
  }
  return changes.sort();
}

/** @param {string} value @param {string} name @param {boolean} isActions */
function requiredCentralSha(value, name, isActions) {
  if (!value) {
    if (isActions) throw new Error(`${name} is required in GitHub Actions.`);
    return null;
  }
  if (!/^[0-9a-f]{40}$/.test(value)) throw new Error(`${name} is invalid.`);
  return value;
}

/** @param {string} policyBytes @param {RuntimeVersions} runtime @param {NodeJS.ProcessEnv} [environment] */
export function buildRuntimeSnapshot(policyBytes, runtime, environment = process.env) {
  const centralSha = requiredCentralSha(
    environment.GITHUB_SHA ?? "",
    "Central commit SHA",
    environment.GITHUB_ACTIONS === "true"
  );
  const repository = environment.GITHUB_REPOSITORY ?? null;
  if (repository !== null && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error("Central repository identity is invalid.");
  }
  const policySha256 = createHash("sha256").update(policyBytes, "utf8").digest("hex");
  const snapshot = {
    schema_version: 1,
    repository,
    central_sha: centralSha,
    policy_path: "policies/dependency-versions.json",
    policy_sha256: policySha256,
    toolchain: {
      node: runtime.node,
      pnpm: runtime.pnpm,
      python: runtime.python,
      rust: runtime.rust,
      actionlint: runtime.actionlint,
      wrangler: runtime.wrangler,
    },
  };
  const snapshotJson = JSON.stringify(snapshot);
  return {
    snapshot,
    policy_sha256: policySha256,
    central_sha: centralSha ?? "",
    repository: repository ?? "",
    snapshot_json: snapshotJson,
    snapshot_sha256: createHash("sha256").update(snapshotJson, "utf8").digest("hex"),
  };
}

/** @param {string} path @param {string} content */
function appendGithubFile(path, content) {
  if (path) appendFileSync(path, content, "utf8");
}

/** @param {RuntimeVersions & {requires_pnpm?: boolean}} runtime @param {ReturnType<typeof buildRuntimeSnapshot>} evidence */
function exportGithubRuntime(runtime, evidence) {
  const output = process.env.GITHUB_OUTPUT;
  if (!output) throw new Error("GitHub output file is required.");
  const lines = [
    ...Object.entries(runtime).map(([key, value]) => `${key}=${value}`),
    `central_sha=${evidence.central_sha}`,
    `policy_sha256=${evidence.policy_sha256}`,
    `repository=${evidence.repository}`,
    `snapshot_json=${evidence.snapshot_json}`,
    `snapshot_sha256=${evidence.snapshot_sha256}`,
  ];
  appendGithubFile(output, `${lines.join("\n")}\n`);
  if (process.env.GITHUB_ENV) {
    const environment = [
      `AW_NODE_VERSION=${runtime.node}`,
      `AW_PNPM_VERSION=${runtime.pnpm}`,
      `AW_PYTHON_VERSION=${runtime.python}`,
      `AW_RUST_VERSION=${runtime.rust}`,
      `AW_ACTIONLINT_VERSION=${runtime.actionlint}`,
      `AW_WRANGLER_VERSION=${runtime.wrangler}`,
      `AW_TOOLCHAIN_POLICY_SHA256=${evidence.policy_sha256}`,
      `AW_TOOLCHAIN_CENTRAL_SHA=${evidence.central_sha}`,
    ];
    appendGithubFile(process.env.GITHUB_ENV, `${environment.join("\n")}\n`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendGithubFile(
      process.env.GITHUB_STEP_SUMMARY,
      [
        "## Central toolchain snapshot",
        "",
        `- Control revision: \`${evidence.central_sha || "local"}\``,
        `- Policy SHA-256: \`${evidence.policy_sha256}\``,
        `- Snapshot SHA-256: \`${evidence.snapshot_sha256}\``,
        `- Node.js ${runtime.node}; pnpm ${runtime.pnpm}; Python ${runtime.python}; Rust ${runtime.rust}; actionlint ${runtime.actionlint}; Wrangler ${runtime.wrangler}`,
        "",
      ].join("\n"),
    );
  }
}

/** @param {string} tool @param {RuntimeVersions} runtime */
function verifyInstalledTool(tool, runtime) {
  if (tool === "node") {
    if (process.versions.node !== runtime.node) {
      throw new Error("Installed node does not match the central toolchain.");
    }
    return process.versions.node;
  }
  if (!["python", "pnpm", "rust"].includes(tool)) {
    throw new Error("Unsupported exact runtime check.");
  }
  const { command, args } =
    tool === "pnpm" && process.platform === "win32"
      ? {
          // Windows npm shims are .cmd files that Node cannot spawn without a shell.
          command: process.env.ComSpec || "cmd.exe",
          args: ["/d", "/s", "/c", "pnpm --version"],
        }
      : { command: tool === "rust" ? "rustc" : tool, args: ["--version"] };
  let output;
  try {
    output = execFileSync(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10000,
    }).trim();
  } catch {
    throw new Error(`Installed ${tool} could not be verified.`);
  }
  const match =
    tool === "rust"
      ? /^rustc (\d+\.\d+\.\d+)\b/.exec(output)
      : tool === "python"
        ? /^Python (\d+\.\d+\.\d+)\b/.exec(output)
        : /^(\d+\.\d+\.\d+)$/.exec(output);
  const actual = match?.[1] ?? "";
  const expected = tool === "python" ? runtime.python : tool === "pnpm" ? runtime.pnpm : runtime.rust;
  if (actual !== expected) {
    throw new Error(`Installed ${tool} does not match the central toolchain.`);
  }
  return actual;
}

/** @param {string} value @param {RuntimeVersions} runtime */
export function verifyRuntimeVersions(value, runtime) {
  const tools = value.split(",").map((tool) => tool.trim()).filter(Boolean);
  const allowed = new Set(["node", "python", "pnpm", "rust"]);
  if (!tools.length || new Set(tools).size !== tools.length || tools.some((tool) => !allowed.has(tool))) {
    throw new Error("Exact runtime verification request is invalid.");
  }
  return Object.fromEntries(tools.map((tool) => [tool, verifyInstalledTool(tool, runtime)]));
}

function main() {
  const args = process.argv.slice(2);
  const githubOutput = args[0] === "--github-output";
  const syncDerived = args[0] === "--sync-derived";
  const checkDerived = args[0] === "--check-derived";
  const verify = args[0] === "--verify";
  if (githubOutput && (args.length !== 2 || !args[1])) {
    throw new Error("Usage: resolve-runtime-versions.mjs --github-output <project-directory>");
  }
  if ((syncDerived || checkDerived) && (args.length !== 2 || !args[1])) {
    throw new Error("Derived toolchain sync requires a project directory.");
  }
  if (verify && (args.length < 2 || args.length > 3 || !args[1])) {
    throw new Error("Exact runtime verification requires a tool list and optional project directory.");
  }
  if (!githubOutput && !syncDerived && !checkDerived && !verify && args.length > 1) {
    throw new Error("Usage: resolve-runtime-versions.mjs [project-directory]");
  }
  const policyBytes = readFileSync(new URL("../policies/dependency-versions.json", import.meta.url), "utf8");
  const policy = JSON.parse(policyBytes);
  if (syncDerived || checkDerived) {
    const runtime = parseRuntimeCatalog(policy);
    const changed = syncDerivedRuntimeFiles(args[1] ?? "", runtime, { write: syncDerived });
    if (checkDerived && changed.length > 0) {
      throw new Error("Derived toolchain files are out of sync.");
    }
    console.log(JSON.stringify({ changed }));
    return;
  }
  const root = githubOutput ? args[1] : verify ? args[2] : args[0];
  const plan = readRuntimePlan(root, policy);
  if (verify) {
    const verified = verifyRuntimeVersions(args[1] ?? "", parseRuntimeCatalog(policy));
    console.log(JSON.stringify({ verified }));
    return;
  }
  const evidence = buildRuntimeSnapshot(policyBytes, plan);
  if (githubOutput) exportGithubRuntime(plan, evidence);
  else console.log(JSON.stringify({ ...plan, ...evidence }, null, 2));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    main();
  } catch {
    // Avoid printing project paths or private manifest content.
    console.error(
      "Runtime plan could not be resolved; check the central policy and project declarations."
    );
    process.exitCode = 1;
  }
}
