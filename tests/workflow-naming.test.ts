import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";

type Workflow = { name?: string; on?: Record<string, unknown> };

const workflowDirectory = ".github/workflows";
const deployPolicyPath = "policies/deploy.json";
// Workflow file names have at most three kebab-case segments (scripts/validate-naming-rules.ts).
const maxSegments = 3;

// Files that keep a name outside the rule. Each entry says why renaming is not worth it; an entry
// that already follows the rule, or names a missing file, fails the test, so the list stays exact.
const dispatchNameExceptions: Record<string, string> = {
  "handle-pr-dispatch.yml":
    "its path is a CI Evidence trust anchor (scripts/ci-evidence.ts) and a work metrics key",
  "handle-pr-review.yml":
    "the AI Review queue counts runs of this file (scripts/wait-review-turn.ts)",
};

// Chinese display names (手动/自动 prefix + verb-object) for the Actions UI. A new workflow
// without an entry, or a name that drifts from its entry, fails the test, so the list stays exact.
const chineseDisplayNames: Record<string, string> = {
  "agent-task-ingress.yml": "手动 · 私有 Agent 任务入口",
  "repair-public-intake.yml": "手动 · 公开修复任务入库",
  "release-app.yml": "手动 · 发布应用",
  "release-npm-auto.yml": "自动 · npm 发包",
  "deploy-source-script.yml": "手动 · 部署服务",
  "ai-gateway-ops.yml": "手动 · 管理网关密钥",
  "verify-github-app.yml": "手动 · 验证 GitHub App",
  "runner-isolation-canary.yml": "手动 · 验证 Runner 隔离",
  "status-signing-recovery.yml": "手动 · 恢复签名密钥",
  "recover-dev-write.yml": "手动 · 恢复已审核开发写入凭证",
  "authorize-branch-transfer.yml": "手动 · 分支授权",
  "task-source-dispatch.yml": "手动 · 派发任务",
  "intake.yml": "自动 · 总控调度",
  "cancel-pr-work.yml": "自动 · PR 清理",
  "apply-repository-settings.yml": "自动 · 仓库设置",
  "audit-config-scope.yml": "自动 · 组织配置作用域审计",
  "delta-macos-smoke.yml": "自动 · macOS 验收",
  "enroll-organization-repositories.yml": "自动 · 组织仓库接入",
  "publication-key-verify.yml": "自动 · 发布密钥预检",
  "packaging-native-integration.yml": "自动 · 打包原生产物集成验收",
  "prune-stale-state.yml": "自动 · 状态清理",
  "repair-failure-discovery.yml": "自动 · 故障发现",
  "sync-upstream-mirror.yml": "自动 · 上游镜像",
  "update-work-metrics.yml": "自动 · 指标更新",
  "central-ci-dispatch.yml": "自动 · CI 分发",
  "ci-follow-up.yml": "自动 · CI 后续",
  "central-ci-sandbox.yml": "自动 · CI 沙箱",
  "private-source-security.yml": "自动 · 私有源码安全沙箱",
  "private-release-preflight.yml": "自动 · 私有发布预检",
  "private-ref-ci.yml": "自动 · 私有仓库 main 原生 CI",
  "private-source-ci.yml": "自动 · 私有仓库原生 CI",
  "validate-ci.yml": "自动 · CI 验证",
  "main-write-guard.yml": "自动 · 主分支审计",
  "dependency-repair-dispatch.yml": "自动 · 依赖修复",
  "handle-task-dispatch.yml": "自动 · 任务分发",
  "security-scan-dispatch.yml": "自动 · 安全扫描",
  "handle-release-dispatch.yml": "自动 · 发布分发",
  "release-tool.yml": "自动 · 工具发布",
  "handle-pr-dispatch.yml": "自动 · PR 分发",
  "handle-pr-review.yml": "自动 · PR 处理",
};

// What a release workflow releases. A new kind is a deliberate edit here and in
// docs/03_NAMING_CONVENTIONS.md, never a repository or product name.
const releaseKinds = ["app", "npm-auto", "tool"];

// A workflow that releases or deploys is named by what it does (`release-<kind>.yml`,
// `deploy-<adapter>.yml`), so a person finds it by the work they want done; the dispatch-event rule
// below does not apply to it. Which of them a person may start is decided by its class
// (tests/workflow-classes.test.ts).
const operationPattern = /^(release|deploy)-(.+)\.yml$/;

async function workflows(): Promise<Array<{ file: string; workflow: Workflow }>> {
  const files = (await readdir(workflowDirectory)).filter((file) => file.endsWith(".yml")).sort();
  return Promise.all(
    files.map(async (file) => ({
      file,
      workflow: parse(await readFile(`${workflowDirectory}/${file}`, "utf8")) as Workflow,
    }))
  );
}

// A workflow that is started by repository_dispatch and not by push is a dispatch entry point.
function dispatchEvent(workflow: Workflow): string | undefined {
  const triggers = workflow.on ?? {};
  if (!("repository_dispatch" in triggers) || "push" in triggers) return undefined;
  const dispatch = triggers.repository_dispatch as { types?: unknown } | null;
  const types = Array.isArray(dispatch?.types) ? dispatch.types : [];
  assert.equal(typeof types[0], "string", "a dispatch entry point declares its event types");
  return types[0] as string;
}

// The most complete name that fits: handle-<subject>-dispatch, then <subject>-dispatch, then
// <subject>, where the subject is the event name without its run- prefix.
export function expectedDispatchFile(event: string): string {
  const subject = event.replace(/^run-/, "");
  const candidates = [`handle-${subject}-dispatch`, `${subject}-dispatch`, subject];
  const fitting = candidates.find((name) => name.split("-").length <= maxSegments);
  assert.ok(fitting, `the subject of ${event} has more than ${maxSegments} segments`);
  return `${fitting}.yml`;
}

test("the dispatch file name keeps as much of the rule as three segments allow", () => {
  assert.equal(expectedDispatchFile("run-task"), "handle-task-dispatch.yml");
  assert.equal(expectedDispatchFile("run-security-scan"), "security-scan-dispatch.yml");
  assert.equal(expectedDispatchFile("run-source-script-deploy"), "source-script-deploy.yml");
  assert.equal(expectedDispatchFile("cancel-pr-work"), "cancel-pr-work.yml");
});

test("workflow files are named after the dispatch event they handle", async () => {
  for (const { file, workflow } of await workflows()) {
    if (operationPattern.test(file)) continue;
    const event = dispatchEvent(workflow);
    if (event === undefined) continue;
    const expected = expectedDispatchFile(event);
    if (file in dispatchNameExceptions) {
      assert.notEqual(file, expected, `${file} follows the rule; remove its exception`);
      continue;
    }
    assert.equal(file, expected, `${file} handles ${event}`);
  }
});

test("every workflow display name matches its Chinese display name entry", async () => {
  for (const { file, workflow } of await workflows()) {
    assert.equal(workflow.name, chineseDisplayNames[file], `display name of ${file}`);
  }
});

test("release and deploy workflows are named by kind", async () => {
  const deploy = JSON.parse(await readFile(deployPolicyPath, "utf8")) as {
    adapters: Record<string, unknown>;
  };
  const operations = (await workflows()).filter(({ file }) => operationPattern.test(file));
  assert.deepEqual(
    operations.map(({ file }) => file),
    ["deploy-source-script.yml", "release-app.yml", "release-npm-auto.yml", "release-tool.yml"]
  );
  for (const { file } of operations) {
    const match = operationPattern.exec(file);
    assert.ok(match, file);
    const [, verb, subject = ""] = match;
    if (verb === "deploy") {
      assert.ok(subject in deploy.adapters, `${file}: ${subject} is not a deploy adapter`);
    } else {
      assert.ok(releaseKinds.includes(subject), `${file}: ${subject} is not a release kind`);
    }
  }
});

test("every naming exception points at an existing workflow", async () => {
  const files = new Set((await workflows()).map(({ file }) => file));
  for (const file of Object.keys(dispatchNameExceptions)) {
    assert.equal(files.has(file), true, `stale naming exception: ${file}`);
  }
});
