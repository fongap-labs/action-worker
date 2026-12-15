import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { isStableWorkflowRef } from "./branch-publication-policy.ts";
import { appJwt, authHeaders } from "./gateway-repository-vars.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";

const apiBase = "https://api.github.com";
const repository = "fongap-labs/action-worker";
const requiredWriteError =
  "GitHub App installation lacks repository Actions Variables: write; approve this permission in GitHub App settings before syncing AI Review models.";

function validResponsePermission(issued: unknown): string {
  if (!issued || typeof issued !== "object") {
    throw new CliError("GitHub App installation token response is invalid.", 77);
  }
  const value = issued as { token?: unknown; permissions?: Record<string, unknown> };
  if (typeof value.token !== "string" || value.token.length < 10) {
    throw new CliError("GitHub App installation token response is invalid.", 77);
  }
  if (
    value.permissions?.actions_variables !== "write" ||
    Object.keys(value.permissions).some(
      (key) => key !== "actions_variables" && key !== "metadata"
    )
  ) {
    throw new CliError("GitHub App token has unexpected repository permissions.", 77);
  }
  return value.token;
}

async function main(): Promise<void> {
  const clientId = process.env.AW_APP_CLIENT_ID ?? "";
  const privateKey = process.env.AW_APP_PRIVATE_KEY ?? "";
  const gatewayUrl = process.env.AI_GATEWAY_URL ?? "";
  const gatewayToken = process.env.AI_GATEWAY_TOKEN ?? "";
  const targetRepository = process.env.TARGET_REPOSITORY ?? "";
  if (
    process.env.GITHUB_ACTIONS !== "true" ||
    process.env.GITHUB_REPOSITORY !== repository ||
    !isStableWorkflowRef() ||
    targetRepository !== repository ||
    !clientId ||
    !privateKey ||
    !gatewayUrl ||
    !gatewayToken
  ) {
    throw new CliError(
      "AI Review model sync requires approved main-branch Actions with the protected ai-gateway-ops Environment.",
      77
    );
  }
  const enginePath = resolve(
    process.env.AW_ENGINE_PATH || "rust-engine/target/debug/aw-engine"
  );
  const jwt = appJwt(clientId, privateKey, Math.floor(Date.now() / 1000));
  const installationResponse = await fetch(`${apiBase}/repos/${repository}/installation`, {
    headers: authHeaders(jwt),
    signal: AbortSignal.timeout(15_000),
  });
  if (!installationResponse.ok) {
    throw new CliError("GitHub App installation for Action Worker could not be verified.", 77);
  }
  const installation = (await installationResponse.json()) as { id?: unknown };
  if (
    typeof installation.id !== "number" ||
    !Number.isSafeInteger(installation.id) ||
    installation.id <= 0
  ) {
    throw new CliError("GitHub App installation ID is invalid.", 77);
  }
  const minted = await fetch(`${apiBase}/app/installations/${installation.id}/access_tokens`, {
    method: "POST",
    headers: { ...authHeaders(jwt), "Content-Type": "application/json" },
    body: JSON.stringify({
      repositories: ["action-worker"],
      permissions: { actions_variables: "write" },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!minted.ok) {
    throw new CliError(
      minted.status === 422 || minted.status === 403
        ? requiredWriteError
        : `Unable to mint repository Variables write token (HTTP ${minted.status}).`,
      77
    );
  }
  const token = validResponsePermission(await minted.json());
  let operationError: unknown;
  let exitCode = 1;
  try {
    const result = spawnSync(enginePath, ["apply-review-models", targetRepository], {
      env: { ...process.env, GH_TOKEN: token },
      stdio: "inherit",
      timeout: 120_000,
    });
    if (result.error) throw result.error;
    if (result.signal) {
      throw new CliError(`AI Review model sync terminated by signal ${result.signal}.`, 1);
    }
    exitCode = result.status ?? 1;
  } catch (error) {
    operationError = error;
  }
  let revokeError: unknown;
  try {
    const revoked = await fetch(`${apiBase}/installation/token`, {
      method: "DELETE",
      headers: authHeaders(token),
      signal: AbortSignal.timeout(15_000),
    });
    if (revoked.status !== 204) {
      throw new CliError(
        "GitHub App Variables write token could not be revoked; AI Review model sync refused.",
        77
      );
    }
  } catch (error) {
    revokeError = error;
  }
  if (revokeError) throw revokeError;
  if (operationError) throw operationError;
  if (exitCode !== 0) {
    throw new CliError("AI Review model synchronization failed.", exitCode || 1);
  }
  console.log("AI Review model synchronization completed with a revoked short-lived App token.");
}

if (isMain(import.meta.url)) main().catch(handleError);
