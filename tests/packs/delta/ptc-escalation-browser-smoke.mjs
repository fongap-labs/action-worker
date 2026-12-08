#!/usr/bin/env node
/** Trusted browser regression for Delta PTC sandbox escalation. */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { once } from "node:events";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const targetRoot = resolve(process.argv[2] ?? process.cwd());
const targetRequire = createRequire(join(targetRoot, "package.json"));
const webRequire = createRequire(join(targetRoot, "apps/web/package.json"));
const cliEntry = join(targetRoot, "apps/cli/src/bin.ts");
const tsxLoader = targetRequire.resolve("tsx/esm");
const { chromium } = webRequire("playwright");
const browserExecutable = [
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/opt/google/chrome/chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].find(existsSync);
const permissionPatch = join(here, "ptc-escalation-permission.patch.yml");

assert.ok(existsSync(cliEntry), "Delta Web CLI source is missing");
assert.ok(browserExecutable, "Central Linux runner requires an installed Chromium/Chrome executable");
assert.ok(existsSync(permissionPatch), "Trusted PTC permission fixture is missing");

const denialMarker = "EXPECTED_SANDBOX_DENIAL";
const promptPrefix =
  "Use run_code with timeoutMs 120000 to create approved.txt in the working directory containing exactly \"approved\\n\". "
  + "Use await import(\"node:fs/promises\") and writeFile. First attempt the write without escalation. "
  + "Catch only filesystem errors with code EPERM, EACCES or EROFS and use inspect(...) to display exactly "
  + JSON.stringify(denialMarker) + "; rethrow any other error. "
  + "If the sandbox denies it, explicitly retry with sandbox_permissions \"workspace-write\" and justification "
  + "\"Create the file requested by the user\". I will answer the approval prompt. ";

function toolStep(id, args) {
  return [
    { type: "message_start", message: { id: "msg_" + id, model: "deepseek-v4-flash", usage: { input_tokens: 12, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_" + id, name: "run_code", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(args) } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
}

function textStep(id, text) {
  return [
    { type: "message_start", message: { id: "msg_" + id, model: "deepseek-v4-flash", usage: { input_tokens: 12, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
}

function eventStream(events) {
  return events.map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join("");
}

async function readRequestBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

async function startModelServer(steps) {
  const requests = [];
  const failures = [];
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "GET" && url.pathname === "/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" }] }));
        return;
      }
      if (request.method !== "POST" || !url.pathname.endsWith("/v1/messages")) {
        response.writeHead(404).end("not found");
        return;
      }
      const body = JSON.parse(await readRequestBody(request));
      requests.push({ path: url.pathname, body });
      const events = steps.shift();
      if (events === undefined) {
        failures.push(new Error("Unexpected model request"));
        response.writeHead(500).end("unexpected model request");
        return;
      }
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
      });
      response.end(eventStream(events));
    })().catch(error => {
      failures.push(error instanceof Error ? error : new Error(String(error)));
      response.writeHead(500).end("local model fixture failed");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string", "Local model fixture did not bind");
  return {
    requests,
    failures,
    remainingSteps: steps,
    baseURL: "http://127.0.0.1:" + address.port + "/anthropic",
    async close() {
      const closed = new Promise((resolveClose, reject) => {
        server.close(error => error ? reject(error) : resolveClose());
      });
      server.closeAllConnections();
      await closed;
    },
  };
}

function loginUrlFrom(text) {
  for (const match of text.matchAll(/https?:\/\/[^\s]+/gu)) {
    const candidate = match[0].replace(/[),.;]+$/u, "");
    if (!URL.canParse(candidate)) continue;
    const url = new URL(candidate);
    if (url.searchParams.has("token")) return url.href;
  }
  return undefined;
}

function redact(text) {
  return text.replace(/([?&]token=)[^&\s]+/giu, "$1[redacted]");
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise(resolveExit => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      resolveExit(value);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", onExit);
  });
}

async function stopProcess(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  if (await waitForExit(child, 5_000)) return;
  child.kill("SIGKILL");
  await waitForExit(child, 3_000);
}

async function waitForLoginUrl(child) {
  const ready = Promise.withResolvers();
  let stdout = "";
  let stderr = "";
  let timer;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    stdout = (stdout + chunk).slice(-20_000);
    const url = loginUrlFrom(stdout);
    if (url !== undefined) ready.resolve(url);
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-5_000); });
  child.once("error", error => ready.reject(error));
  child.once("exit", (code, signal) => {
    ready.reject(new Error(
      "Delta Web exited before announcing its login URL (" + String(code ?? signal) + "). "
      + redact(stdout + "\n" + stderr),
    ));
  });
  try {
    return await Promise.race([
      ready.promise,
      new Promise((resolveTimeout, rejectTimeout) => {
        timer = setTimeout(() => rejectTimeout(new Error(
          "Delta Web did not announce its login URL. " + redact(stdout + "\n" + stderr),
        )), 120_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function connectWorkspace(page, workspacePath) {
  await page.getByRole("button", { name: "Add workspace", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Select Workspace Directory" });
  await dialog.waitFor({ timeout: 10_000 });
  await dialog.getByRole("button", { name: "Edit path" }).click();
  const pathInput = dialog.getByRole("textbox", { name: "Edit path" });
  await pathInput.fill(workspacePath);
  await pathInput.press("Enter");
  await dialog.getByRole("button", { name: "Open", exact: true }).click();
  await page.locator('[data-composer-input][contenteditable="true"]').first().waitFor({ timeout: 15_000 });
}

function modePatch(executionMode) {
  return [
    "- id: session-title-llm",
    "  disabled: true",
    "- id: session-telemetry-otel",
    "  disabled: true",
    "- id: agent-instructions",
    "  disabled: true",
    "- id: agent-preset-registry",
    "  config:",
    "    default: ptc",
    "- id: ptc-runtime",
    "  config:",
    "    executionMode: " + JSON.stringify(executionMode),
    "",
  ].join("\n");
}

async function runVariant(executionMode) {
  const root = await mkdtemp(join(tmpdir(), "delta-ptc-browser-"));
  const home = join(root, "home");
  const launchCwd = join(root, "launch");
  const workspacePath = join(root, "workspace");
  const modePatchPath = join(root, "runtime.patch.yml");
  await Promise.all([
    mkdir(home, { recursive: true }),
    mkdir(launchCwd, { recursive: true }),
    mkdir(workspacePath, { recursive: true }),
    mkdir(join(root, "agents"), { recursive: true }),
    mkdir(join(root, "bundled-skills"), { recursive: true }),
  ]);

  const firstProgram =
    'const fs = await import("node:fs/promises"); try { await fs.writeFile("approved.txt", "approved\\n"); } '
    + 'catch (error) { if (["EPERM", "EACCES", "EROFS"].includes(error?.code)) inspect("'
    + denialMarker + '"); else throw error; }';
  const retryProgram =
    'const fs = await import("node:fs/promises"); '
    + (executionMode === "persistent-in-memory" ? 'const escalationMarker = "ESCALATED"; ' : "")
    + 'await fs.writeFile("approved.txt", "approved\\n");';
  const steps = [
    toolStep(1, { code: firstProgram, description: "Attempt the first workspace write" }),
    toolStep(2, {
      code: retryProgram,
      description: "Retry the requested file write",
      sandbox_permissions: "workspace-write",
      justification: "Create the file requested by the user",
    }),
  ];
  if (executionMode === "persistent-in-memory") {
    steps.push(toolStep(3, {
      code: "inspect({ escalationMarker: typeof escalationMarker, fs: typeof fs })",
      description: "Inspect the persistent REPL bindings",
    }));
  }
  steps.push(textStep(steps.length + 1, "DONE"));

  const model = await startModelServer(steps);
  let child;
  let browser;
  let failure;
  const cleanupFailures = [];
  try {
    await writeFile(modePatchPath, modePatch(executionMode), "utf8");
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      TMPDIR: root,
      LANG: "C.UTF-8",
      CI: "true",
      DSH_HOME: join(home, ".dsh"),
      DSH_AGENTS_HOME: join(root, "agents"),
      DSH_BUNDLED_SKILL_DIR: join(root, "bundled-skills"),
      DSH_TELEMETRY_DISABLED: "1",
      DEEPSEEK_API_KEY: "central-ptc-loopback-fixture",
      DEEPSEEK_BASE_URL: model.baseURL,
      TSX_TSCONFIG_PATH: join(targetRoot, "tsconfig.json"),
    };
    child = spawn(process.execPath, [
      "--import", tsxLoader, cliEntry,
      "--profile", "web",
      "--patch", permissionPatch,
      "--patch", modePatchPath,
      "--no-open",
      "--port", "0",
    ], {
      cwd: launchCwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const loginUrl = await waitForLoginUrl(child);
    browser = await chromium.launch({ executablePath: browserExecutable, headless: true });
    const context = await browser.newContext({
      viewport: { width: 1680, height: 1000 },
      locale: "en-US",
      timezoneId: "Asia/Shanghai",
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    await page.goto(loginUrl, { waitUntil: "load" });
    await page.locator('[class*="frame"]').first().waitFor({ timeout: 30_000 });
    await connectWorkspace(page, workspacePath);

    await page.locator('[aria-label^="Access mode"]').first().click();
    await page.getByRole("menuitem", { name: "Request approval", exact: true }).click();
    await page.locator('[aria-label="Access mode, current: Request approval"]').waitFor({ timeout: 10_000 });

    const prompt = promptPrefix + (executionMode === "persistent-in-memory"
      ? "In the approved retry, also declare const escalationMarker = \"ESCALATED\". "
        + "Then run one more program without escalation that inspects escalationMarker and fs. "
      : "")
      + "After the file is written, reply DONE and stop.";
    const input = page.locator("[data-composer-input]").first();
    await input.fill(prompt);
    await input.press("Enter");

    const approval = page.locator("[data-approval-key]");
    await approval.waitFor({ timeout: 120_000 });
    assert.equal(model.requests.length, 2, "The local model did not reach the escalation request");
    assert.match(JSON.stringify(model.requests[0]?.body.tools ?? []), /run_code/u,
      "The selected Web preset did not expose run_code");
    assert.ok(JSON.stringify(model.requests[1]?.body.messages ?? []).includes(denialMarker),
      "The read-only denial was missing from the model-visible tool result");
    await assert.rejects(
      readFile(join(workspacePath, "approved.txt"), "utf8"),
      error => error?.code === "ENOENT",
      "The initial read-only execution wrote approved.txt",
    );

    await approval.getByRole("button", { name: "Allow once", exact: true }).click();
    await page.getByText("DONE", { exact: true }).waitFor({ timeout: 120_000 });
    assert.equal(await readFile(join(workspacePath, "approved.txt"), "utf8"), "approved\n",
      "The approved PTC program did not write the expected file");
    await approval.waitFor({ state: "detached", timeout: 30_000 });
    assert.equal(await page.locator('[aria-label="Access mode, current: Request approval"]').count(), 1,
      "The one-time approval changed the standing permission mode");
    assert.deepEqual(pageErrors, [], "The Web page raised an uncaught error");

    const expectedRequests = executionMode === "persistent-in-memory" ? 4 : 3;
    assert.equal(model.requests.length, expectedRequests, "The local model request count changed");
    assert.equal(model.remainingSteps.length, 0, "The local model fixture was not fully consumed");
    if (executionMode === "persistent-in-memory") {
      assert.ok(
        JSON.stringify(model.requests[3]?.body.messages ?? []).includes("escalationMarker: 'undefined'"),
        "The post-escalation PTC program did not preserve the standing REPL bindings",
      );
    }
    assert.deepEqual(model.failures, [], "The local model fixture failed");
    console.log("Delta PTC browser escalation smoke passed (" + executionMode + ")");
  } catch (error) {
    failure = error;
  }

  if (browser !== undefined) {
    try { await browser.close(); } catch (error) {
      cleanupFailures.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (child !== undefined) {
    try { await stopProcess(child); } catch (error) {
      cleanupFailures.push(error instanceof Error ? error.message : String(error));
    }
  }
  try { await model.close(); } catch (error) {
    cleanupFailures.push(error instanceof Error ? error.message : String(error));
  }
  try { await rm(root, { recursive: true, force: true }); } catch (error) {
    cleanupFailures.push(error instanceof Error ? error.message : String(error));
  }
  const messages = [];
  if (failure !== undefined) messages.push(failure instanceof Error ? failure.message : String(failure));
  messages.push(...cleanupFailures);
  if (messages.length > 0) throw new Error(redact(messages.join("\n")));
}

await runVariant("per-call");
await runVariant("persistent-in-memory");
