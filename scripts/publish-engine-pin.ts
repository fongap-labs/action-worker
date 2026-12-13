import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { CliError, handleError, isMain } from "./runtime-command.ts";
import { engineVersion, updatedEnginePolicy } from "./update-engine-pin.ts";

const REPOSITORY = "fongap-labs/action-worker";

function api(method: string, path: string, body?: Record<string, unknown>): string {
  const args = ["api", "--method", method, `repos/${REPOSITORY}/${path}`];
  if (body) args.push("--input", "-");
  return execFileSync("gh", args, {
    encoding: "utf8",
    input: body ? JSON.stringify(body) : undefined,
  });
}

function main(): void {
  const [runId = ""] = process.argv.slice(2);
  const id = Number(runId);
  if (!Number.isSafeInteger(id) || id < 1) throw new CliError("Engine run id is invalid.", 64);
  if (!process.env.GH_TOKEN) throw new CliError("GitHub token is missing.", 77);

  const path = "policies/engine-distribution.json";
  const version = engineVersion(readFileSync("rust-engine/Cargo.toml", "utf8"));
  const content = updatedEnginePolicy(readFileSync(path, "utf8"), runId, version);
  const branch = `chore/engine-pin-${id}`;

  const mainRef = JSON.parse(api("GET", "git/ref/heads/main")) as { object: { sha: string } };
  try {
    api("POST", "git/refs", { ref: `refs/heads/${branch}`, sha: mainRef.object.sha });
  } catch {
    // Branch already exists from a retried run; reuse it.
  }
  const existing = JSON.parse(api("GET", `contents/${path}?ref=${branch}`)) as {
    sha?: string;
    content?: string;
  };
  const current = existing.content
    ? Buffer.from(existing.content.replace(/\s/g, ""), "base64").toString("utf8")
    : "";
  if (current === content) {
    console.log("Engine pin already current.");
    return;
  }
  api("PUT", `contents/${path}`, {
    message: "chore(engine): update pinned build run",
    content: Buffer.from(content).toString("base64"),
    branch,
    ...(existing.sha ? { sha: existing.sha } : {}),
  });
  api("POST", "pulls", {
    title: "chore(engine): update pinned build run",
    head: branch,
    base: "main",
    body: `自动生成的引擎固定版本更新，来自成功的中央构建运行 ${id}。`,
  });
  console.log(`engine pin PR created for run ${id}`);
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    handleError(error);
  }
}
