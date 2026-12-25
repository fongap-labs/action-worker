import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const originalExecFileSync = childProcess.execFileSync;
const statePath = process.env.MOCK_STATE_FILE;
const logPath = process.env.MOCK_CALL_LOG;
const fixtures = JSON.parse(process.env.MOCK_FIXTURES ?? "{}");

function log(entry) {
  if (logPath) appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
}

function fail(message, stderr = "") {
  const error = new Error(message);
  error.status = 1;
  error.stderr = stderr;
  throw error;
}

function loadState() {
  if (!statePath || !existsSync(statePath)) return { repos: {}, refs: {}, pulls: {}, nextNumber: 1 };
  return JSON.parse(readFileSync(statePath, "utf8"));
}

const state = loadState();
state.repos ??= {};
state.refs ??= {};
state.pulls ??= {};
state.nextNumber ??= 1;

function saveState() {
  if (statePath) writeFileSync(statePath, JSON.stringify(state, null, 2));
}

function blobSha(content) {
  return createHash("sha1").update(content).digest("hex");
}

function repoSummary(repo) {
  return {
    id: repo.id,
    full_name: repo.full_name,
    private: Boolean(repo.private),
    fork: Boolean(repo.fork),
    archived: Boolean(repo.archived),
    ...(repo.visibility ? { visibility: repo.visibility } : {}),
    default_branch: repo.default_branch,
  };
}

function pullList(repo, query) {
  let pulls = state.pulls[repo.full_name] ?? [];
  const pullState = query.get("state");
  if (pullState === "open" || pullState === "closed") {
    pulls = pulls.filter((pull) => pull.state === pullState);
  }
  const base = query.get("base");
  if (base) pulls = pulls.filter((pull) => pull.base.ref === base);
  return pulls;
}

function handleGh(args, options) {
  const path = args[1];
  const method = args.includes("POST") ? "POST" : args.includes("PATCH") ? "PATCH" : "GET";
  const input = options?.input ? JSON.parse(String(options.input)) : undefined;
  log({ type: "gh", method, path, ...(input === undefined ? {} : { body: input }) });

  const failSubstring = process.env.MOCK_FAIL_SUBSTRING;
  if (failSubstring && path.includes(failSubstring)) {
    fail(
      "mock gh failure",
      process.env.MOCK_FAIL_STDERR ?? "HTTP 500: mock failure",
    );
  }

  const [pathname, queryString = ""] = path.split("?");
  const query = new URLSearchParams(queryString);
  const segments = pathname.replace(/^\/+|\/+$/g, "").split("/");

  if (segments[0] === "orgs" && segments[2] === "repos") {
    if ((query.get("page") ?? "1") !== "1") return JSON.stringify([]);
    return JSON.stringify(Object.values(state.repos).map(repoSummary));
  }

  if (segments[0] !== "repos") fail("mock gh route not implemented", `unsupported path ${path}`);
  const fullName = `${segments[1]}/${segments[2]}`;
  const repo = state.repos[fullName];
  if (!repo) fail("mock gh not found", `HTTP 404: ${fullName}`);
  const rest = segments.slice(3);

  if (rest.length === 0 && method === "GET") return JSON.stringify(repoSummary(repo));

  if (rest[0] === "branches" && method === "GET") {
    if ((query.get("page") ?? "1") !== "1") return JSON.stringify([]);
    return JSON.stringify(
      (repo.branches ?? []).map((branch) => ({
        name: branch.name,
        commit: { sha: branch.sha },
      })),
    );
  }

  if (rest[0] === "pulls" && method === "GET") {
    if ((query.get("page") ?? "1") !== "1") return JSON.stringify([]);
    return JSON.stringify(pullList(repo, query));
  }

  if (rest[0] === "pulls" && method === "POST") {
    const number = state.nextNumber++;
    const pull = {
      number,
      state: "open",
      title: input.title,
      updated_at: "2026-01-01T00:00:00Z",
      head: { ref: input.head, repo: { full_name: fullName } },
      base: { ref: input.base },
      html_url: `https://github.com/${fullName}/pull/${number}`,
    };
    state.pulls[fullName] = [...(state.pulls[fullName] ?? []), pull];
    saveState();
    return JSON.stringify(pull);
  }

  if (rest[0] === "git" && rest[1] === "commits" && rest.length === 3 && method === "GET") {
    return JSON.stringify({
      sha: rest[2],
      tree: { sha: `base-tree-${rest[2].slice(0, 12)}` },
    });
  }

  if (rest[0] === "git" && rest[1] === "trees" && rest.length === 3 && method === "GET") {
    const entries = Object.entries(repo.files ?? {}).map(([filePath, content]) => ({
      path: filePath,
      type: "blob",
      sha: blobSha(content),
    }));
    return JSON.stringify({ sha: rest[2], truncated: false, tree: entries });
  }

  if (rest[0] === "git" && rest[1] === "trees" && rest.length === 2 && method === "POST") {
    if (process.env.MOCK_UNCHANGED_TREE === "true") {
      return JSON.stringify({ sha: input.base_tree });
    }
    const sha = `tree-${createHash("sha1").update(JSON.stringify(input)).digest("hex")}`;
    return JSON.stringify({ sha });
  }

  if (rest[0] === "git" && rest[1] === "blobs" && rest.length === 3 && method === "GET") {
    const entry = Object.entries(repo.files ?? {}).find(
      ([, content]) => blobSha(content) === rest[2],
    );
    if (!entry) fail("mock gh not found", `HTTP 404: blob ${rest[2]}`);
    return JSON.stringify({
      content: Buffer.from(entry[1]).toString("base64"),
      encoding: "base64",
    });
  }

  if (rest[0] === "git" && rest[1] === "matching-refs" && rest[2] === "heads") {
    const prefix = `refs/heads/${rest.slice(3).join("/")}`;
    const key = `${fullName}|`;
    const refs = Object.entries(state.refs)
      .filter(([refKey]) => refKey.startsWith(key))
      .map(([refKey, sha]) => ({ ref: refKey.slice(key.length), sha }))
      .filter((entry) => entry.ref.startsWith(prefix))
      .map((entry) => ({ ref: entry.ref, object: { sha: entry.sha } }));
    return JSON.stringify(refs);
  }

  if (rest[0] === "git" && rest[1] === "commits" && rest.length === 2 && method === "POST") {
    return JSON.stringify({
      sha: `commit-${createHash("sha1").update(JSON.stringify(input)).digest("hex")}`,
    });
  }

  if (rest[0] === "git" && rest[1] === "refs" && rest.length === 2 && method === "POST") {
    state.refs[`${fullName}|${input.ref}`] = input.sha;
    saveState();
    return JSON.stringify({ ref: input.ref, object: { sha: input.sha } });
  }

  if (rest[0] === "git" && rest[1] === "refs" && rest.length > 2 && method === "PATCH") {
    const ref = `refs/${rest.slice(2).join("/")}`;
    state.refs[`${fullName}|${ref}`] = input.sha;
    saveState();
    return JSON.stringify({ ref, object: { sha: input.sha } });
  }

  fail("mock gh route not implemented", `unsupported ${method} ${path}`);
}

function patchedExecFileSync(command, args = [], options = {}) {
  if (command === "gh" && args[0] === "api") {
    return handleGh(args, options);
  }
  if (command === "git" && args[0] === "fetch") {
    const remoteIndex = args.findIndex((arg) =>
      /^https:\/\/github\.com\/[^/]+\/[^/]+(?:\.git)?$/.test(String(arg)),
    );
    if (remoteIndex >= 0) {
      const repo = String(args[remoteIndex])
        .replace(/^https:\/\/github\.com\//, "")
        .replace(/\.git$/, "");
      const fixture = fixtures[repo];
      log({ type: "git-fetch", repo, hasFixture: Boolean(fixture) });
      if (!fixture) fail("mock git fetch missing fixture", `no fixture for ${repo}`);
      const rewritten = [...args];
      rewritten[remoteIndex] = fixture;
      return originalExecFileSync.call(this, command, rewritten, options);
    }
  }
  return originalExecFileSync.call(this, command, args, options);
}

childProcess.execFileSync = patchedExecFileSync;
syncBuiltinESMExports();
