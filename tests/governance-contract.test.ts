import assert from "node:assert/strict";
import { access, readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { test } from "node:test";
import { parse } from "yaml";

async function text(path: string): Promise<string> {
  return await readFile(path, "utf8");
}

async function json(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await text(path)) as Record<string, unknown>;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function requireText(content: string, values: readonly string[]): void {
  for (const value of values) {
    assert.ok(content.includes(value), `missing contract text: ${value}`);
  }
}

test("optional Commitlint config matches the governed commit types", async () => {
  const require = createRequire(import.meta.url);
  const config = require("../commitlint.config.cjs") as {
    rules: Record<string, unknown>;
  };
  const releasePolicy = await json("policies/release.json");

  assert.deepEqual(config.rules["type-enum"], [2, "always", releasePolicy.change_types]);
  assert.deepEqual(config.rules["header-max-length"], [0]);
  assert.equal(await exists("commitlint.config.js"), false);
});

test("mechanically enforceable naming rules are versioned in naming.json", async () => {
  const naming = await json("policies/naming.json");
  assert.equal(naming.schema_version, 1);
  const files = naming.file_names as Record<string, unknown>;
  assert.equal(files.max_kebab_segments, 3);
  assert.equal(files.min_new_semantic_segments, 3);
  assert.ok(Array.isArray(files.lifecycle_banned_terms));
  const external = naming.external_configuration as Record<string, unknown>;
  assert.ok((external.system_prefixes as string[]).includes("AW_"));
  assert.deepEqual(external.boolean_required_prefixes, ["IS", "HAS", "CAN", "SHOULD"]);
  assert.ok((external.forbidden_credential_terms as string[]).includes("PAT"));
});

test("PR governance status binds its signed verdict to the current title", async () => {
  const workflow = await text(".github/workflows/handle-pr-dispatch.yml");
  const fingerprint = await text("scripts/pr-title-fingerprint.ts");
  const merger = await text("scripts/auto-merge-pr.ts");
  const intake = await text("scripts/intake-open-prs.ts");
  assert.match(workflow, /Fingerprint checked PR title/);
  assert.match(workflow, /title-sha256=\$TITLE_FINGERPRINT/);
  assert.match(fingerprint, /createHash\("sha256"\)/);
  assert.match(merger, /current PR title/);
  assert.match(intake, /fingerprintPrefix !== expectedPrefix/);
});

test("repository permissions use the configured policy with a versioned migration fallback", async () => {
  const authority = await json("policies/repository-access.json");
  assert.equal(authority.schema_version, 1);
  assert.equal(authority.organization, "fongap-labs");
  assert.deepEqual(authority.excluded_repositories, []);
  const grants = authority.grants as Record<string, string[]>;
  for (const excluded of authority.excluded_repositories as string[]) {
    assert.equal(
      Object.hasOwn(grants, excluded),
      false,
      `An explicitly excluded repository must not retain any Action Worker grant: ${excluded}`
    );
  }
  const required: Record<string, string[]> = {
    "fongap-labs/action-worker": ["pr", "task"],
    "fongap-labs/ai-gateway": ["pr", "task", "deploy", "merge-queue"],
    "fongap-labs/delta": ["pr", "task", "dev", "release-source", "release-target", "merge-queue"],
    "fongap-labs/delta-suite": ["pr", "task", "dev"],
    "fongap-labs/app-source": ["pr", "task", "dev", "release-source"],
    "fongap-labs/internal-vault": ["pr", "task", "release-source", "deploy"],
    "fongap-labs/external-vault": ["pr", "task", "release-source", "release-target", "merge-queue"],
    "fongap-labs/plugins": [
      "pr",
      "dev",
      "dev-merge-queue",
      "release-source",
      "release-target",
      "merge-queue",
    ],
    "fongap-labs/mcp-hub": ["pr", "task", "deploy", "merge-queue"],
  };
  for (const [repository, capabilities] of Object.entries(required)) {
    assert.deepEqual(grants[repository], capabilities);
  }
  for (const [repository, capabilities] of Object.entries(grants)) {
    assert.match(repository, /^fongap-labs\/[A-Za-z0-9_.-]+$/);
    if (!Object.hasOwn(required, repository)) assert.deepEqual(capabilities, ["pr"]);
  }
  const loader = await text("scripts/repository-policy.ts");
  assert.match(loader, /readRepositoryPolicyContext/);
  assert.match(loader, /readRepositoryPolicyOwner\(\)/);
  assert.match(loader, /readConfiguredRepositoryPolicyText\(/);
  assert.match(loader, /process\.env\.AW_REPOSITORY_POLICY/);
  assert.match(loader, /readFileSync\(canonicalPolicyFile, "utf8"\)/);
  const workflowPaths = (await readdir(".github/workflows")).filter((path) =>
    path.endsWith(".yml")
  );
  const environmentBackedWorkflows = new Set([
    "agent-task-ingress.yml",
    "apply-repository-settings.yml",
    "audit-config-scope.yml",
    "authorize-branch-transfer.yml",
    "central-ci-dispatch.yml",
    "cancel-pr-work.yml",
    "ci-follow-up.yml",
    "dependency-repair-dispatch.yml",
    "deploy-source-script.yml",
    "enroll-organization-repositories.yml",
    "handle-pr-dispatch.yml",
    "handle-pr-review.yml",
    "handle-release-dispatch.yml",
    "handle-task-dispatch.yml",
    "intake.yml",
    "publication-key-verify.yml",
    "prune-stale-state.yml",
    "recover-dev-write.yml",
    "release-app.yml",
    "release-tool.yml",
    "security-scan-dispatch.yml",
    "task-source-dispatch.yml",
  ]);
  let environmentVariableReferences = 0;
  for (const path of workflowPaths) {
    const workflow = await text(`.github/workflows/${path}`);
    const references = workflow.match(/vars\.AW_REPOSITORY_POLICY/g) ?? [];
    if (environmentBackedWorkflows.has(path)) {
      assert.ok(references.length > 0, path);
      assert.match(workflow, /name: (?:admin-ops|governance-policy)/);
      assert.match(workflow, /AW_REPOSITORY_POLICY: \$\{\{ vars\.AW_REPOSITORY_POLICY \}\}/);
      environmentVariableReferences += references.length;
    } else {
      assert.equal(references.length, 0, path);
    }
  }
  assert.ok(environmentVariableReferences > 0);
});

test("every policy-consuming workflow job binds the policy Environment", async () => {
  type PolicyJob = {
    environment?: string | { name?: string; deployment?: boolean };
    env?: Record<string, string>;
    steps?: Array<{ run?: string }>;
  };
  let policyJobCount = 0;
  const workflows = (await readdir(".github/workflows")).filter((path) => path.endsWith(".yml"));

  for (const path of workflows) {
    const parsed = parse(await text(`.github/workflows/${path}`)) as {
      jobs?: Record<string, PolicyJob>;
    };
    for (const [jobName, job] of Object.entries(parsed.jobs ?? {})) {
      const commands = (job.steps ?? []).map((step) => step.run ?? "");
      const consumesPolicy = commands.some(
        (command) =>
          command.includes("scripts/resolve-github-api-scope.ts") ||
          command.includes("scripts/repository-policy.ts") ||
          (command.includes("scripts/validate-pr-payload.ts") &&
            command.includes("--pr-governance"))
      );
      if (!consumesPolicy) continue;

      policyJobCount++;
      const environmentName =
        typeof job.environment === "string" ? job.environment : job.environment?.name;
      assert.ok(
        environmentName === "admin-ops" || environmentName === "governance-policy",
        `${path}: ${jobName} must bind a policy Environment`
      );
      assert.equal(
        job.env?.AW_REPOSITORY_POLICY,
        "${{ vars.AW_REPOSITORY_POLICY }}",
        `${path}: ${jobName} must inject the Environment policy variable`
      );
      if (environmentName === "governance-policy") {
        assert.equal(
          typeof job.environment === "object" && job.environment.deployment === false,
          true,
          `${path}: ${jobName} must not create a deployment record`
        );
      }
    }
  }

  assert.ok(policyJobCount > 0);
});

test("governance files and TypeScript control entries exist", async () => {
  const required = [
    "AGENTS.md",
    "CLAUDE.md",
    "docs/README.md",
    "docs/ARCHITECTURE.md",
    "docs/ARCHITECTURE_GOVERNANCE.md",
    "docs/00_GOVERNANCE_OVERVIEW.md",
    "docs/01_SHARED_GOVERNANCE.md",
    "docs/02_REPOSITORY_GOVERNANCE.md",
    "docs/03_NAMING_CONVENTIONS.md",
    "docs/04_CHANGELOG_CONVENTIONS.md",
    "docs/05_INTEGRATION_GUIDE.md",
    "docs/06_RELEASE_DEPLOY_GUIDE.md",
    "docs/07_MAIN_WRITE_GUARD.md",
    "docs/GOVERNANCE_CHANGE_CHECKLIST.md",
    "docs/TERMINOLOGY.md",
    "docs/DEVELOPMENT_GUIDE.md",
    "contracts/change-record.json",
    "contracts/dependency-repair.json",
    "contracts/deploy-dispatch.json",
    "contracts/deploy-manifest.json",
    "contracts/execution-manifest.json",
    "contracts/execution-request.json",
    "contracts/main-write-dispatch.json",
    "contracts/pr-task.json",
    "contracts/release-build.json",
    "contracts/release-dispatch.json",
    "contracts/release-manifest.json",
    "contracts/release-provenance.json",
    "contracts/security-scan.json",
    "contracts/task-dispatch.json",
    "contracts/task-source.json",
    "policies/deploy.json",
    "policies/naming.json",
    "policies/execution.json",
    "policies/runner.json",
    "policies/rulesets.json",
    "policies/triage.json",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "scripts/validate-change-record.ts",
    "scripts/validate-engineering-language.ts",
    "scripts/validate-config-naming.ts",
    "scripts/validate-pr-payload.ts",
    "scripts/repository-policy.ts",
    "scripts/deploy-manifest.ts",
    "scripts/intake-main-ci.ts",
    "scripts/intake-open-prs.ts",
    "scripts/intake-security-scans.ts",
    "scripts/intake-task-sources.ts",
    "scripts/validate-control-access.ts",
    "scripts/validate-ai-endpoint-access.ts",
    "scripts/validate-security.ts",
    "scripts/validate-deploy-source.ts",
    "scripts/dispatch-central-deploy.ts",
    "scripts/main-write-guard.ts",
    "scripts/audit-main-writes.ts",
    "scripts/wait-ci-evidence.ts",
    "scripts/validate-ci-evidence.ts",
    "scripts/wait-review-turn.ts",
    "scripts/check-review-target.ts",
    "scripts/dispatch-pr-review.ts",
    "scripts/github-api.ts",
    "scripts/ai-agent-config.ts",
    "scripts/collect-dependency-repair.ts",
    "scripts/dependency-repair.ts",
    "scripts/dispatch-security-scan.ts",
    "scripts/execution-contract.ts",
    "scripts/resolve-ci-capabilities.ts",
    "scripts/resolve-ci-control-ref.ts",
    "scripts/resolve-dependency-repair.ts",
    "scripts/resolve-release-build-ingress.ts",
    "scripts/resolve-pr-plan.ts",
    "scripts/resolve-security-scan.ts",
    "scripts/run-ai-triage.ts",
    "scripts/security-scan.ts",
    "scripts/runner-policy.ts",
    "scripts/runtime-command.ts",
    "scripts/apply-ai-triage.ts",
    "scripts/should-resume-ocr.ts",
    "scripts/install-ocr.ts",
    "scripts/set-pr-status.ts",
    "scripts/resolve-agent-skills.ts",
    "scripts/build-agent-prompt.ts",
    "scripts/publish-dependency-repair.ts",
    "scripts/publish-pr-review.ts",
    "scripts/publish-release.ts",
    "scripts/publish-security-scan.ts",
    "scripts/sync-tool-release.ts",
    "scripts/update-work-metrics.ts",
    "scripts/dispatch-scheduled-tasks.ts",
    "scripts/validate-task-publication.ts",
    "scripts/validate-release-request.ts",
    ".github/workflows/handle-pr-dispatch.yml",
    ".github/workflows/handle-pr-review.yml",
    ".github/workflows/handle-release-dispatch.yml",
    ".github/workflows/dependency-repair-dispatch.yml",
    ".github/workflows/intake.yml",
    ".github/workflows/main-write-guard.yml",
    ".github/workflows/release-app.yml",
    ".github/workflows/security-scan-dispatch.yml",
    ".github/workflows/deploy-source-script.yml",
    ".github/workflows/release-tool.yml",
    ".github/workflows/task-source-dispatch.yml",
    ".github/workflows/cancel-pr-work.yml",
    "skills/writing/SKILL.md",
  ];
  for (const path of required) {
    assert.equal(await exists(path), true, `missing governance file: ${path}`);
  }
  for (const directory of ["projects", "adapters", "profiles"]) {
    assert.equal(
      await exists(directory),
      false,
      `forbidden project-specific directory: ${directory}`
    );
  }
  assert.equal(await exists("policies/repositories.json"), false);
  const shellFiles = [
    ...(await readdir("scripts")).filter((name) => name.endsWith(".sh")),
    ...(await readdir("tests")).filter((name) => name.endsWith(".sh")),
  ];
  assert.deepEqual(shellFiles, []);
});

test("workflows use the canonical setup-node action runtime", async () => {
  const canonical = "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0";
  const retired = "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0";
  const workflows = (await readdir(".github/workflows")).filter(
    (name) => name.endsWith(".yml") || name.endsWith(".yaml")
  );

  for (const name of workflows) {
    const workflow = await text(`.github/workflows/${name}`);
    assert.equal(workflow.includes(retired), false, `retired setup-node pin in ${name}`);
    if (workflow.includes("actions/setup-node@")) {
      assert.equal(workflow.includes(canonical), true, `non-canonical setup-node pin in ${name}`);
    }
  }
});

test("Intake reconciles every kind of work on the heartbeat, never by hand", async () => {
  const workflow = await text(".github/workflows/intake.yml");
  requireText(workflow, [
    "push:",
    "branches: [main]",
    "types: [run-intake]",
    'cron: "*/15 * * * *"',
    "group: intake",
    "intake-open-prs.ts",
    "intake-main-ci.ts",
    "audit-main-writes.ts",
    "MAIN_WRITE_AUDIT_RUN_URL",
    "intake-task-sources.ts",
    "dispatch-scheduled-tasks.ts",
    'TASK_SOURCE_LOOKBACK_MINUTES: "720"',
    "intake-security-scans.ts",
  ]);
  assert.doesNotMatch(workflow, /workflow_dispatch/);
  // Policy changes can unblock existing PRs. Unrelated task and deploy scans stay excluded.
  // Main CI and write audit still run on push; repository_dispatch remains immediate.
  for (const job of ["task-sources", "task-schedules", "deploy-schedules"]) {
    assert.match(
      workflow,
      new RegExp(`^  ${job}:\\n    (?:#[^\\n]*\\n    )?if: github\\.event_name != 'push'`, "m"),
      `${job} must skip control-repository push fanout`
    );
  }
  // The weekly rescan dispatches without deduplication, so it never runs on the heartbeat.
  const securityScans = workflow.slice(workflow.indexOf("  security-scans:"));
  assert.match(securityScans, /if: github\.event\.schedule == '17 3 \* \* 1'/);
  assert.match(workflow, /cron: "17 3 \* \* 1"/);
  for (const retired of [
    "pr-intake.yml",
    "ci-intake.yml",
    "task-intake.yml",
    "security-scan-intake.yml",
    "main-write-audit.yml",
  ]) {
    assert.equal(
      await exists(`.github/workflows/${retired}`),
      false,
      `${retired} is part of Intake`
    );
  }

  const audit = await text("scripts/audit-main-writes.ts");
  requireText(audit, [
    "MAIN_WRITE_AUDIT_REPOSITORY",
    "resolveMainAuditRepositories(",
    "managedRepositories.includes(requested)",
    "return requested ? [requested] : managedRepositories",
  ]);
});

test("integration guidance matches the current credential and private-repository model", async () => {
  const guide = await text("docs/05_INTEGRATION_GUIDE.md");
  assert.doesNotMatch(guide, /`AW_EXECUTION_TOKEN` 仍在使用/);
  assert.match(guide, /`AW_EXECUTION_TOKEN` 已被删除/);
  assert.match(guide, /在 GitHub Free 套餐下，组织的私有仓库不支持 rulesets 或保护分支/);
});

test("the integration guide says which workflow starts a release or a deploy", async () => {
  const guide =
    (await text("docs/05_INTEGRATION_GUIDE.md")) + (await text("docs/06_RELEASE_DEPLOY_GUIDE.md"));
  const workflows: Record<string, string> = {
    "手动 · 发布应用": ".github/workflows/release-app.yml",
    "自动 · 工具发布": ".github/workflows/release-tool.yml",
    "手动 · 部署服务": ".github/workflows/deploy-source-script.yml",
  };
  for (const [displayName, path] of Object.entries(workflows)) {
    assert.match(await text(path), new RegExp(`^name: ${displayName}$`, "m"), path);
    requireText(guide, [`\`${displayName}\` (\`${path.split("/").pop()}\`)`]);
  }
});

test("test ownership points every governance document to the test packs", async () => {
  for (const path of [
    "docs/ARCHITECTURE_GOVERNANCE.md",
    "docs/ARCHITECTURE.md",
    "docs/DEVELOPMENT_GUIDE.md",
    "docs/EXECUTION_CONTRACT.md",
    "docs/05_INTEGRATION_GUIDE.md",
  ]) {
    assert.match(await text(path), /TEST_PACKS\.md/, `${path} must reference TEST_PACKS.md`);
  }
  requireText(await text("docs/TEST_PACKS.md"), [
    "## 6. 留在业务仓库中的测试",
    "Action Worker 持有每个受管业务仓库的测试",
  ]);
});

test("shared governance requires concise Chinese rules and contrasting examples", async () => {
  const gov = await text("docs/01_SHARED_GOVERNANCE.md");
  requireText(gov, [
    "## 2. 文档语言",
    "人类文档统一简体中文",
    "### ❌ 错误做法 / 反面教材",
    "### ✅ 正确做法 / 规范范例",
    "中央共用规范",
    "主分支来源证明",
    "独立最小权限凭据",
  ]);
  const dev = await text("docs/DEVELOPMENT_GUIDE.md");
  requireText(dev, ["没有项目背景的人也能读懂"]);
});

test("skills README is beginner-friendly", async () => {
  const readme = await text("skills/README.md");
  requireText(readme, ["## 技能说明", "## 使用方式", "## 新增技能", "agent_domain", "frontmatter"]);
  assert.ok(readme.includes("无需额外配置"));
});

test("runtime and machine policies preserve trust boundaries", async () => {
  const pkg = await json("package.json");
  assert.equal(pkg.private, true);
  const versions = await json("policies/dependency-versions.json");
  const catalog = versions.catalog as Record<string, { version: string | null }>;
  assert.deepEqual(pkg.engines, { node: catalog["tool:node"]?.version });
  const scripts = pkg.scripts as Record<string, unknown>;
  assert.equal(scripts.typecheck, "tsc --noEmit");
  assert.match(String(scripts.test), /^node --test/);

  const runnerPolicy = await json("policies/runner.json");
  const runnerProfiles = runnerPolicy.profiles as Record<string, Record<string, unknown>>;
  assert.deepEqual(runnerProfiles["production-deploy"], {
    enabled: true,
    backend: "github-hosted",
    trust_domain: "privileged",
    labels: ["ubuntu-24.04"],
    fallback_profiles: [],
  });

  const repositoryPolicy = await text("scripts/repository-policy.ts");
  requireText(repositoryPolicy, ['"deploy"']);

  const deployManifest = await text("scripts/deploy-manifest.ts");
  requireText(deployManifest, [
    ".github/deploy.json",
    'validateRepositoryCapability(repository, repositoryPolicyValue, "deploy")',
    "resolveRunnerProfile",
    "privileged",
  ]);
  assert.doesNotMatch(deployManifest, /fongap-labs\/(?:ai-gateway|internal-vault)/);

  const execution = await json("policies/execution.json");
  assert.deepEqual(execution.control, { execute_pr_code: false, allow_secrets: true });
  assert.deepEqual(execution.sandbox, { execute_pr_code: true, allow_secrets: false });
  const ciPolicy = execution.ci as Record<string, unknown>;
  assert.equal("workflow" in ciPolicy, false);
  assert.equal("gate_jobs" in ciPolicy, false);
  assert.equal("central_repositories" in ciPolicy, false);
  assert.equal(ciPolicy.status_context, "CI Evidence");
  assert.equal(ciPolicy.required_for_all_prs, true);
  assert.equal(ciPolicy.timeout_minutes, 120);

  const security = await json("policies/security.json");
  assert.equal(security.schema_version, 3);
  assert.ok(Array.isArray(security.privacy_patterns) && security.privacy_patterns.length > 0);
  assert.equal(security.require_pinned_actions, true);
  assert.ok(Array.isArray(security.secret_patterns));
  assert.ok(Array.isArray(security.workflow_forbidden_patterns));

  const release = await json("policies/release.json");
  assert.equal(release.schema_version, 2);
  assert.deepEqual(release.change_types, ["feat", "fix", "chore"]);
  assert.deepEqual(release.change_attributes, ["breaking", "security", "migration"]);
  assert.deepEqual(release.changelog_required_types, ["feat", "fix", "chore"]);
  assert.equal(release.changelog_summary_max_characters, 140);
  assert.equal(release.changelog_heading, "# 更新日志");
  assert.equal(release.unreleased_heading, "## [Unreleased]");
  assert.deepEqual(release.changelog_category_types, {
    feat: ["新增"],
    fix: ["修复"],
    chore: ["维护"],
  });
  assert.equal(
    Object.keys(release).some((key) => key.endsWith("_repositories")),
    false
  );

  const releaseReviewRule = await json("rules/release-review.json");
  assert.deepEqual(releaseReviewRule.include, ["**/*.jsonc", "CHANGELOG.md"]);

  const review = await json("policies/review.json");
  const runtime = review.runtime as Record<string, unknown>;
  assert.equal(runtime.concurrency, 1);
  assert.equal(runtime.resume_attempts, 3);
  assert.equal(runtime.resume_backoff_seconds, 15);
  assert.equal("retry" in runtime, false);
  const agents = review.agents as Record<string, Record<string, unknown>>;
  assert.equal(agents.workflow?.task_timeout_minutes, 10);
  assert.equal(agents.release?.task_timeout_minutes, 10);
  assert.equal(
    Object.values(agents).some((agent) => "model" in agent),
    false
  );
  const triage = await json("policies/triage.json");
  assert.equal("model" in triage, false);
  assert.equal("deep_model" in triage, false);
  const engine = review.engine as Record<string, unknown>;
  assert.equal(engine.repository, "fongap-labs/external-vault");
  assert.equal(engine.version, "1.12.9");
});

test("review policy maps to explicitly named review rule files", async () => {
  const review = await json("policies/review.json");
  const agents = review.agents as Record<string, Record<string, unknown>>;
  const declared = Object.values(agents)
    .map((agent) => String(agent.rule ?? ""))
    .sort();
  const files = (await readdir("rules")).filter((name) => name.endsWith(".json")).sort();

  for (const name of declared) {
    assert.match(name, /^[a-z]+-review\.json$/);
  }
  assert.deepEqual(files, declared);
});

test("PR workflow uses TypeScript controls and preserves ordering", async () => {
  const workflow = await text(".github/workflows/handle-pr-dispatch.yml");
  requireText(workflow, [
    "repository_dispatch:",
    "types: [run-pr-governance]",
    "AW_CONTROL_TOKEN",
    "AW_AI_AGENT_CONFIG",
    "persist-credentials: false",
    "node-version: ${{ steps.runtime.outputs.node }}",
    "validate-pr-payload.ts",
    "validate-control-access.ts",
    "set-pr-status.ts",
    "validate-engineering-language.ts",
    "publish-pr-review.ts",
    "wait-ci-evidence.ts",
    "validate-ci-evidence.ts",
    "validate-security.ts",
    'AI_REVIEW_STATE: ""',
    "Resolve governance ownership",
    "check-status-owner.ts",
    "Enforce main write CI contract",
    "steps.base_plan.outputs.ci_required != 'true'",
    "A managed PR must run verified central CI before merge",
  ]);
  assert.doesNotMatch(workflow, /scripts\/[A-Za-z0-9-]+\.sh/);
  assert.doesNotMatch(
    workflow,
    /@alibaba-group\/open-code-review|npm install -g|review_models|review-diff-fallback/
  );
  assert.doesNotMatch(workflow, /pr-governance-.*github\.sha/);
  assert.doesNotMatch(workflow, /bash\s+target\//);
  assert.doesNotMatch(workflow, /AW_REVIEW_ENGINE_REPOSITORY/);
  assert.doesNotMatch(
    workflow,
    /Publish explicit no-CI evidence|CI not run: the governance plan does not require CI/
  );
  assert.match(workflow, /AW_AI_AGENT_CONFIG:\s*\$\{\{ vars\.AW_AI_AGENT_CONFIG \}\}/);
  assert.doesNotMatch(workflow, /AW_IS_AI_REVIEW_ENABLED/);
  const order = [
    "- name: Enforce main write CI contract",
    "- name: Validate security gate",
    "- name: Collect CI evidence",
    "- name: Validate CI evidence",
    "- name: Mark deterministic gate passed",
    "- name: Update final gate",
    "- name: Publish PR review",
  ];
  const positions = order.map((value) => workflow.indexOf(value));
  assert.ok(positions.every((value) => value >= 0));
  assert.deepEqual(
    positions,
    [...positions].sort((left, right) => left - right)
  );
  // AI Review is never part of this run: it cannot queue, delay or change the gate.
  assert.doesNotMatch(
    workflow,
    /Wait for AI queue|Run AI Triage|Run AI review|wait-review-turn|run-ai-triage|run-ai-review|apply-ai-triage|install-ocr|validate-ai-endpoint-access|AIG_ACCESS_KEY_AGENT|AI_GATEWAY_URL/
  );
  // AI review remains an explicit, on-demand workflow, not an automatic post-CI action.
  assert.equal(workflow.includes("dispatch-pr-review.ts"), false);
  assert.equal(workflow.includes("- name: Dispatch AI review"), false);
  assert.ok(
    workflow.includes(
      "node scripts/resolve-pr-plan.ts @pr-context-file inherit off inherit auto auto"
    )
  );
  assert.match(
    workflow,
    /Validate CI evidence\n\s+if: steps\.trust\.outputs\.trusted == 'true' && steps\.base_plan\.outputs\.ci_required == 'true'/
  );
  assert.match(
    workflow,
    /STATE: \$\{\{ steps\.cancellation\.outputs\.cancelled != 'true' && steps\.gate\.outputs\.passed == 'true'/
  );
  const ciDispatcher = await text("scripts/dispatch-central-ci.ts");
  requireText(ciDispatcher, ["readRepositoryPolicyText", "validateRepositoryCapability", '"pr"']);
  assert.doesNotMatch(ciDispatcher, /central_repositories|Central CI dispatch skipped/);
  const ciEvidenceWaiter = await text("scripts/wait-ci-evidence.ts");
  requireText(ciEvidenceWaiter, ["waitForCentralStatus", "CI Evidence"]);
  assert.doesNotMatch(ciEvidenceWaiter, /central_repositories|actions\/workflows\/\$\{workflow\}/);
  const prWorkflow = await text(".github/workflows/handle-pr-dispatch.yml");
  assert.match(prWorkflow, /- name: Dispatch centralized CI[\s\S]*?dispatch-central-ci\.ts/);
  const reviewRunner = await text("scripts/run-ai-review.ts");
  assert.match(reviewRunner, /AI Review \(advisory\)/);
  assert.doesNotMatch(reviewRunner, /merge is blocked|blocking findings|blockSeverity/);
});

test("AI review runs as its own advisory workflow after the gate", async () => {
  const workflow = await text(".github/workflows/handle-pr-review.yml");
  requireText(workflow, [
    "repository_dispatch:",
    "types: [run-pr-review]",
    "group: pr-review-${{ github.event.client_payload.repository }}-${{ github.event.client_payload.pr_number }}",
    "cancel-in-progress: true",
    "AW_CONTROL_TOKEN",
    "AI_GATEWAY_URL",
    "AIG_ACCESS_KEY_AGENT",
    "persist-credentials: false",
    "node-version: ${{ steps.runtime.outputs.node }}",
    "validate-pr-payload.ts",
    "validate-control-access.ts",
    "check-review-target.ts",
    "wait-ci-evidence.ts",
    "validate-ai-endpoint-access.ts",
    "wait-review-turn.ts",
    '"handle-pr-review.yml"',
    "run-ai-triage.ts",
    "apply-ai-triage.ts",
    "install-ocr.ts",
    "run-ai-review.ts",
    "publish-pr-review.ts",
  ]);
  assert.match(workflow, /AW_AI_AGENT_CONFIG:\s*\$\{\{ vars\.AW_AI_AGENT_CONFIG \}\}/);
  assert.doesNotMatch(workflow, /scripts\/[A-Za-z0-9-]+\.sh/);
  assert.doesNotMatch(
    workflow,
    /@alibaba-group\/open-code-review|npm install -g|review-diff-fallback/
  );
  // The review workflow can never write a gate status, so it cannot change a merge decision.
  assert.doesNotMatch(
    workflow,
    /set-pr-status|validate-merge|PR_STATUS_CONTEXT|Update final gate|Mark deterministic gate/
  );
  assert.equal((workflow.match(/node scripts\/run-ai-review\.ts/g) ?? []).length, 1);
  assert.match(workflow, /if: needs\.prepare\.outputs\.current == 'true'/);
  const order = [
    "- name: Confirm the gate passed for the requested head",
    "- name: Checkout target PR",
    "- name: Resolve base plan",
    "- name: Wait for AI queue",
    "- name: Run AI Triage",
    "- name: Resolve final plan",
    "- name: Run AI review",
    "- name: Recheck review target",
    "- name: Publish PR review",
  ];
  const positions = order.map((value) => workflow.indexOf(value));
  assert.ok(positions.every((value) => value >= 0));
  assert.deepEqual(
    positions,
    [...positions].sort((left, right) => left - right)
  );
  const aiSteps = workflow.slice(
    workflow.indexOf("      - name: Validate AI endpoint access"),
    workflow.indexOf("      - name: Recheck review target")
  );
  const stepCount = (aiSteps.match(/^ {6}- name: /gm) ?? []).length;
  assert.ok(stepCount >= 8);
  // Optional triage and cache failures remain nonblocking; a failed actual review must be visible.
  assert.equal((aiSteps.match(/continue-on-error: true/g) ?? []).length, 2);
  const reviewStep = aiSteps.slice(aiSteps.indexOf("      - name: Run AI review"));
  assert.doesNotMatch(reviewStep, /continue-on-error: true/);
  assert.match(workflow, /\/tmp\/ocr-result\.json finished/);
  assert.doesNotMatch(aiSteps, /BLOCK_SEVERITY|block_severity/);
  const publishStep = workflow.slice(workflow.indexOf("      - name: Publish PR review"));
  assert.match(
    publishStep,
    /always\(\) && !cancelled\(\) && steps\.recheck\.outputs\.current == 'true'/
  );
  assert.match(publishStep, /publish-pr-review\.ts "\$REPOSITORY" "\$PR_NUMBER" success /);
});

test("a pull request merged while its AI review waited is still reviewed", async () => {
  const review = await text(".github/workflows/handle-pr-review.yml");
  assert.match(
    review,
    /- name: Fetch PR facts[\s\S]*?ALLOW_MERGED_PR: "true"[\s\S]*?resolve-pr-facts\.ts fetch/
  );
  // The authorization job must never accept merged PRs as fresh governance.
  // The separate merge executor can read an already merged PR strictly to
  // confirm the immutable head and original signed approval.
  const governanceWorkflow = await text(".github/workflows/handle-pr-dispatch.yml");
  const gateJob = governanceWorkflow.split("\n  auto-merge:\n", 1)[0] ?? "";
  const mergeJob = governanceWorkflow.split("\n  auto-merge:\n")[1] ?? "";
  assert.doesNotMatch(gateJob, /ALLOW_MERGED_PR/);
  assert.match(mergeJob, /ALLOW_MERGED_PR: "true"/);
  const cancel = await text(".github/workflows/cancel-pr-work.yml");
  requireText(cancel, [
    "merged: ${{ steps.closed.outputs.merged }}",
    "if: needs.validate.outputs.merged != 'true'",
  ]);
  assert.match(
    cancel,
    /Cancel PR Review\n\s+needs: validate\n\s+if: needs\.validate\.outputs\.merged/
  );
});

test("a pull request merged while its governance ran keeps the gate result", async () => {
  // The Main Write Guard proves a main write from the PR Governance status on the merged head.
  // Cancelling the governance run on merge left that status unpublished, so the repository main
  // stayed untrusted and every later intake reported the main write as unproven.
  const cancel = await text(".github/workflows/cancel-pr-work.yml");
  assert.match(
    cancel,
    /Cancel PR Governance\n\s+needs: validate\n\s+if: needs\.validate\.outputs\.merged != 'true'/
  );
  // An abandoned pull request still has its stale governance work cancelled.
  assert.match(
    cancel,
    /Cancel PR Governance[\s\S]*?group: pr-governance-[\s\S]*?cancel-in-progress: true/
  );
});

test("task dispatch keeps the publication credential in the central control step", async () => {
  const workflow = await text(".github/workflows/handle-task-dispatch.yml");
  requireText(workflow, [
    "AW_TASK_SECRET_SLOT_01:",
    "AW_TASK_SECRET_SLOT_32:",
    "REPOSITORY_VARS_JSON: ${{ toJSON(vars) }}",
    "node scripts/export-repository-variables.ts",
    "node scripts/validate-repository-variables.ts",
    "node scripts/validate-dispatch-payload.ts",
    "compgen -e",
    "action-worker-base-env.names",
    "action-worker-repository-vars.json",
    "node-version: ${{ steps.runtime.outputs.node }}",
    "Checkout private task source",
    "Checkout public task source",
    "repository: ${{ github.event.client_payload.repository }}",
    "ref: ${{ github.event.client_payload.bootstrap_ref }}",
    "path: task-source",
    "persist-credentials: false",
    "AW_SOURCE_DIR: ${{ github.workspace }}/task-source",
    'git -C "$AW_SOURCE_DIR" rev-parse HEAD',
    "node scripts/resolve-task-secret-plan.ts resolve",
    "node scripts/resolve-task-secret-plan.ts verify",
    "secrets[steps.task_secret_plan.outputs.secret_00]",
    "Restore previous task state",
    "AW_TASK_STATE_DIR",
    "Upload task state",
    "node scripts/validate-task-publication.ts",
    "Publish staged artifact",
    "AW_PUBLICATION_PRIVATE_KEY",
    "task-publication-envelope.ts",
  ]);
  const plan = await text("scripts/resolve-task-secret-plan.ts");
  requireText(plan, [".secrets.required", ".secrets.allowed", "policies/task-secrets.json"]);
  assert.doesNotMatch(workflow, /toJSON\s*\(\s*secrets\s*\)/);
  assert.doesNotMatch(workflow, /env:\s*\$\{\{\s*secrets\s*\}\}/);
  assert.doesNotMatch(workflow, /secrets\.AW_CONTROL_TOKEN/);
  const directSecrets = [
    ...workflow.matchAll(/\$\{\{\s*secrets\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g),
  ].map((match) => match[1]);
  assert.deepEqual([...new Set(directSecrets)].sort(), [
    "AW_APP_PRIVATE_KEY",
    "AW_ARTIFACT_KEY",
    "AW_CHECKOUT_TOKEN",
    "AW_PUBLICATION_PRIVATE_KEY",
    "AW_STATUS_KEYRING",
  ]);
  assert.match(workflow, /secrets\[needs\.validate\.outputs\.private_inbound_private_secret\]/);
  assert.match(workflow, /secrets\[needs\.validate\.outputs\.private_outbound_private_secret\]/);
  // The task itself never keeps the artifact key: it is checked like the central credentials.
  assert.match(
    workflow,
    /for central_name in [A-Z_ ]*AW_ARTIFACT_KEY AW_PUBLICATION_PRIVATE_KEY; do/
  );
  assert.doesNotMatch(workflow, /AW_EXECUTION_TOKEN|AW_EXECUTION_REPOSITORY/);
  assert.doesNotMatch(workflow, /raw\.githubusercontent\.com|Authorization: Bearer/);
  assert.doesNotMatch(workflow, /scripts\/[A-Za-z0-9-]+\.sh/);

  const publication = await text("scripts/validate-task-publication.ts");
  requireText(publication, [
    "release-source",
    "release-target",
    "action-worker-publication",
    "target_repository",
    "dest_dir",
  ]);
});

test("task publication lands through a governed pull request", async () => {
  const workflow = await text(".github/workflows/handle-task-dispatch.yml");
  requireText(workflow, [
    'branch="task-publication/${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"',
    "gh pr create",
    '--base "$target_branch"',
    "chore: ${COMMIT_MESSAGE#chore: }",
    "select-target",
    "validate-merge-dev",
    "validate-merge",
    "mergeStateStatus",
  ]);
  assert.doesNotMatch(workflow, /push origin "HEAD:\$branch"/);
  assert.doesNotMatch(workflow.split("  publish:")[1] ?? "", /gh pr (merge|update-branch)/);
  const publication = await text("scripts/validate-task-publication.ts");
  assert.match(
    publication,
    /validateRepositoryCapability\(manifest\.target_repository, policy, "pr"\)/
  );
});

test("task source ingress is source-owned and repository-agnostic", async () => {
  const workflow = await text(".github/workflows/task-source-dispatch.yml");
  requireText(workflow, [
    "workflow_dispatch:",
    "repository:",
    "project:",
    'repository-policy.ts validate "$repository" task',
    "AW_CONTROL_REPOSITORY",
    "Task Source",
  ]);
  assert.doesNotMatch(
    workflow,
    /fongap-labs\/internal-vault|MarketBrief|PharmaBrief|commits\/main/
  );
  // Scheduled projects are found by Intake; this workflow only handles a request.
  assert.doesNotMatch(workflow, /schedule:|dispatch-scheduled-tasks/);

  const scheduler = await text("scripts/dispatch-scheduled-tasks.ts");
  requireText(scheduler, [
    ".github/task-source.json",
    'repositoriesForCapability(policyValue, "task")',
    "projectsForSchedule",
    "projects/",
    "task.json",
    "run-task",
  ]);
  assert.doesNotMatch(scheduler, /fongap-labs\/internal-vault|MarketBrief|PharmaBrief/);

  const intake = await text("scripts/intake-task-sources.ts");
  requireText(intake, [
    'repositoriesForCapability(policyValue, "task")',
    ".github/task-source.json",
    "manifest.push",
    "Task Source",
    "run-task-source",
  ]);
  assert.doesNotMatch(intake, /fongap-labs\/internal-vault|MarketBrief|PharmaBrief/);

  const intakeWorkflow = await text(".github/workflows/intake.yml");
  requireText(intakeWorkflow, [
    "AW_CONTROL_TOKEN",
    "intake-task-sources.ts",
    "dispatch-scheduled-tasks.ts",
  ]);
  const taskSourceJob = intakeWorkflow.slice(
    intakeWorkflow.indexOf("  task-sources:"),
    intakeWorkflow.indexOf("  task-schedules:")
  );
  const reconcileStep = taskSourceJob.slice(
    taskSourceJob.indexOf("- name: Reconcile task sources")
  );
  // The status verifier rejects signed Task Source receipts without the signing keyring.
  // Check this specific job, not another intake job that already declares the secret.
  assert.ok(reconcileStep.includes("AW_STATUS_API_TOKEN: ${{ steps.status_app.outputs.token }}"));
  assert.ok(reconcileStep.includes("AW_STATUS_KEYRING: ${{ secrets.AW_STATUS_KEYRING }}"));
  assert.ok(reconcileStep.includes("run: node scripts/intake-task-sources.ts"));
});

test("release, source, deploy, merge, and repository settings contracts remain intact", async () => {
  const releaseBuild = await text(".github/workflows/release-app.yml");
  requireText(releaseBuild, [
    "types: [run-release-build]",
    "workflow_dispatch:",
    "source_repository:",
    "requested_version:",
    "-Version $env:RELEASE_VERSION",
    "resolve-release-build-ingress.ts",
    "steps.ingress.outputs.request_json",
    "validate-release-build-request.ts",
    "package-release-build.ts",
    "$GITHUB_WORKSPACE/source/$RELEASE_MANIFEST_PATH",
    "policies/runner.json",
    "fromJSON(matrix.runner_labels_json)",
    "AW_CONTROL_TOKEN",
    "actions/setup-python",
    "actions/setup-node",
    "actions/attest-build-provenance",
    "anchore/sbom-action",
    "run-release",
  ]);
  const releasePackager = await text("scripts/package-release-build.ts");
  requireText(releasePackager, [
    "release-manifest.json",
    "release-provenance.json",
    "artifact_run_id",
    "source_sha",
  ]);
  assert.equal(await exists("policies/release-build.json"), false);
  const releaseBuildValidator = await text("scripts/validate-release-build-request.ts");
  requireText(releaseBuildValidator, [
    "resolveReleaseBuildProduct",
    "discoverProducts",
    "selectProduct",
    "parseReleaseBuildManifest",
    "parseRunnerPolicy",
    "resolveRunnerProfile",
    "release-source",
    "release-target",
    "requireVerifiedCiEvidence",
  ]);
  assert.doesNotMatch(
    releaseBuildValidator,
    /repositories\[request\.source_repository\]|fongap-labs\/(?:delta|app-source)/
  );
  // The manifest path comes from product discovery, never from a fixed path in the validator.
  assert.doesNotMatch(releaseBuildValidator, /\.github\/release\.manifest\.json/);
  // The application version comes only from the version entered when the release is started.
  assert.doesNotMatch(releaseBuildValidator, /version_source|Cargo\.toml|parseCargo/);
  assert.doesNotMatch(await text("contracts/release-build.json"), /version_source/);
  // The entered version stays optional: an empty input computes the next version
  // from the Conventional Commits span of the release. Release notes come from the
  // manifest, or from the changelog version section at publication when it is empty.
  assert.match(releaseBuild, /requested_version:\n\s+description: [^\n]+\n\s+required: false/);
  assert.match(releaseBuild, /release_notes: \$\{\{ steps\.request\.outputs\.release_notes \}\}/);
  assert.doesNotMatch(releaseBuild, /RELEASE_COMPUTED_NOTES/);

  const release = await text(".github/workflows/handle-release-dispatch.yml");
  // GitHub keeps one pending run per concurrency group and cancels the rest, so the group must
  // name the artifact: releases of several tools from one sync run must not share it.
  assert.match(
    release,
    /concurrency:\n\s+group: release-\$\{\{ github\.event\.client_payload\.source_repository \}\}-\$\{\{ github\.event\.client_payload\.artifact_name \}\}\n\s+cancel-in-progress: false/
  );
  requireText(release, [
    "types: [run-release]",
    "source_repository",
    "source_sha",
    "artifact_run_id",
    "AW_CONTROL_TOKEN",
    "node-version: ${{ steps.runtime.outputs.node }}",
    "RELEASE_REQUEST_JSON",
    "node scripts/publish-release.ts",
  ]);
  assert.doesNotMatch(release, /AW_RELEASE_(?:SOURCE|TARGET)_ALLOWLIST/);
  const releaseValidator = await text("scripts/validate-release-request.ts");
  requireText(releaseValidator, ["readRepositoryPolicyText", "release-source", "release-target"]);
  assert.doesNotMatch(
    releaseValidator,
    /AW_(?:PR|EXECUTION|RELEASE_SOURCE|RELEASE_TARGET)_REPOSITORY_ALLOWLIST/
  );
  const prValidator = await text("scripts/validate-pr-payload.ts");
  requireText(prValidator, ["readRepositoryPolicyText"]);
  assert.doesNotMatch(prValidator, /AW_[A-Z_]*ALLOWLIST/);

  const ciDispatcher = await text("scripts/dispatch-central-ci.ts");
  requireText(ciDispatcher, ["readRepositoryPolicyText", "validateRepositoryCapability", '"pr"']);
  assert.doesNotMatch(ciDispatcher, /central_repositories|Central CI dispatch skipped/);
  const publisher = await text("scripts/publish-release.ts");
  requireText(publisher, [
    "release-manifest.json",
    "release-provenance.json",
    "artifact_repository",
    "artifact_run_id",
    "return `${releaseKey}-v${version}`",
    "await sha256File(assetPath)",
    "rollbackRelease",
    '"draft=true"',
    '"draft=false"',
    "target_commitish=${releaseSha}",
    "assertTrustedMainWrite",
    "Main Write Guard",
  ]);
  // The formal tag is created only by publishing the verified draft Release; no earlier git ref write.
  assert.doesNotMatch(publisher, /git\/refs/);
  assert.equal(await exists(".github/workflows/validate-release-policy.yml"), false);
  assert.equal(await exists(".github/workflows/publish-release.yml"), false);

  // Reusable workflows that no repository called any more.
  for (const removed of [
    "validate-central-merge.yml",
    "validate-deploy-policy.yml",
    "validate-source-policy.yml",
  ]) {
    assert.equal(await exists(`.github/workflows/${removed}`), false);
  }

  assert.equal(await exists(".github/actions/validate-merge-policy"), false);

  const repository = await json("policies/repository.json");
  const rulesetPolicy = await json("policies/rulesets.json");
  const managedRulesets = rulesetPolicy.rulesets as Array<Record<string, unknown>>;
  assert.deepEqual(
    managedRulesets.map((rule) => rule.name),
    ["Protect Main Branch", "Protect Legacy Branches", "Protect Dev Branch", "Protect Next Branch"]
  );
  const mainRules = managedRulesets[0]?.rules as Array<Record<string, unknown>>;
  const statusChecks = mainRules.find((rule) => rule.type === "required_status_checks");
  const statusParameters = statusChecks?.parameters as Record<string, unknown>;
  assert.equal(statusParameters.strict_required_status_checks_policy, true);
  assert.deepEqual(statusParameters.required_status_checks, [
    { context: "validate-merge", integration_id: 5609149 },
  ]);
  // The ruleset requires one merge gate name. Every workflow that posts the merge gate must post
  // that same name, or the required check never reports and the merge stays blocked.
  for (const workflow of [".github/workflows/handle-pr-dispatch.yml"]) {
    const postedContexts = [...(await text(workflow)).matchAll(/PR_STATUS_CONTEXT: (\S+)/g)].map(
      (match) => match[1]
    );
    assert.ok(postedContexts.length > 0, `${workflow} posts no merge gate status`);
    assert.deepEqual([...new Set(postedContexts)], ["validate-merge"], workflow);
  }
  assert.equal(repository.allow_merge_commit, false);
  assert.equal(repository.allow_squash_merge, true);
  assert.equal(repository.allow_auto_merge, true);
  const selfCI = await text(".github/workflows/validate-ci.yml");
  requireText(selfCI, [
    "automatic-squash-merge:",
    "needs: [validate-merge]",
    "needs.validate-merge.result == 'success'",
    "github.event.pull_request.draft == false",
    "github.event.pull_request.head.repo.full_name == github.repository",
    "ref: main",
    "permission-contents: write",
    "permission-pull-requests: write",
    "gh api --method PUT",
    "--arg sha",
    'merge_method:"squash"',
    ".merge_commit_sha == $merged",
    "base.sha == $base",
  ]);
  assert.equal(repository.delete_branch_on_merge, true);
  const prRule = mainRules.find((rule) => rule.type === "pull_request");
  const prRuleParameters = prRule?.parameters as Record<string, unknown>;
  assert.equal(prRuleParameters.required_approving_review_count, 0);
  assert.equal(prRuleParameters.require_code_owner_review, false);
  assert.equal(prRuleParameters.required_review_thread_resolution, false);
  const governance = await text(".github/workflows/handle-pr-dispatch.yml");
  requireText(governance, [
    "Mint automatic merge token",
    "Automatically merge CI-green PR",
    "node scripts/auto-merge-pr.ts",
    "permission-contents: write",
    "permission-pull-requests: write",
    "steps.ownership.outputs.current == 'true'",
    "steps.gate.outputs.passed == 'true'",
  ]);
  const autoMergeSource = await text("scripts/auto-merge-pr.ts");
  requireText(autoMergeSource, [
    "latestAttestedStatus",
    "requiredGateContexts",
    "loadGateContract",
    "squashManagedPull(repository, Number(number), headSha, writeToken)",
  ]);
  const squash = await text("scripts/managed-pr-squash.ts");
  requireText(squash, ["merge_method=squash", "sha=${headSha}", "result.merged !== true"]);
  assert.match(
    await text("scripts/dev-merge-execution.ts"),
    /squashManagedPull\(scope\.repository/
  );
  const { loadGateContract, requiredGateContexts } = await import(
    "../scripts/governance-gate-contract.ts"
  );
  const declaredContexts = requiredGateContexts(loadGateContract());
  assert.equal(declaredContexts.length, 3);
  for (const context of declaredContexts) {
    assert.equal(autoMergeSource.includes(`"${context}"`), false);
  }
  assert.ok(
    governance.indexOf("- name: Automatically merge CI-green PR") >
      governance.indexOf("- name: Validate CI evidence"),
    "Automatic merge must follow deterministic CI"
  );
  assert.equal(governance.includes("dispatch-pr-review.ts"), false);
  const settings = await text(".github/workflows/apply-repository-settings.yml");
  // The daily run corrects settings changed by hand, so drift never needs a manual run.
  requireText(settings, [
    "secrets.AW_ADMIN_TOKEN",
    "schedule:",
    "group: apply-repository-settings",
    "policies/rulesets.json",
    "scripts/apply-repository-settings.ts",
    "node scripts/apply-repository-settings.ts",
    "node scripts/repository-policy.ts list pr",
  ]);
});

test("closed PR cancellation validates policy and state before owning live concurrency groups", async () => {
  const workflow = await text(".github/workflows/cancel-pr-work.yml");
  requireText(workflow, [
    "types: [cancel-pr-work]",
    "Validate Cancellation Target",
    'node scripts/validate-pr-payload.ts "$PAYLOAD"',
    "steps.app_read.outputs.token",
    "permission-pull-requests: read",
    'gh api "repos/$REPOSITORY/pulls/$PR_NUMBER"',
    `state="$(jq -r '.state' <<< "$pull")"`,
    "Cancellation target is not closed",
    "needs: validate",
    "pr-governance-${{ needs.validate.outputs.repository }}-${{ needs.validate.outputs.pr_number }}",
    "pr-review-${{ needs.validate.outputs.repository }}-${{ needs.validate.outputs.pr_number }}",
    "central-ci-${{ needs.validate.outputs.repository }}-${{ needs.validate.outputs.head_sha }}",
    "cancel-in-progress: true",
  ]);
  assert.doesNotMatch(
    workflow,
    /group: (?:pr-governance|pr-review|central-ci)-\$\{\{ github\.event\.client_payload/
  );
  assert.doesNotMatch(
    workflow,
    /fongap-labs\/(?:ai-gateway|delta|delta-suite|app-source|internal-vault|external-vault)\|/
  );
});

test("security scanning is source-owned, centrally executed, and private-safe", async () => {
  const workflow = await text(".github/workflows/security-scan-dispatch.yml");
  requireText(workflow, [
    "types: [run-security-scan]",
    "resolve-security-scan.ts",
    "runner_labels_json",
    "github/codeql-action/init@",
    "github/codeql-action/analyze@",
    "upload: never",
    "publish-security-scan.ts",
    "AW_CONTROL_TOKEN",
    "AW_SECURITY_EVENTS_API_TOKEN",
  ]);
  // CodeQL runs without any secret and hands SARIF to the publish job as a one-day artifact.
  requireText(workflow, [
    "actions/upload-artifact@",
    "actions/download-artifact@",
    "retention-days: 1",
  ]);
  assert.doesNotMatch(
    workflow,
    /fongap-labs\/(?:ai-gateway|delta|delta-suite|app-source|internal-vault|external-vault)/
  );

  const dispatcher = await text("scripts/dispatch-security-scan.ts");
  requireText(dispatcher, [
    ".github/security-scan.json",
    "resolveSecurityScanFacts",
    "scanEnabled",
    "private source requires a private-safe executor",
  ]);
  assert.doesNotMatch(
    dispatcher,
    /fongap-labs\/(?:ai-gateway|delta|delta-suite|app-source|internal-vault|external-vault)/
  );

  const resolver = await text("scripts/resolve-security-scan.ts");
  requireText(resolver, [
    ".github/security-scan.json",
    "resolveRunnerProfile",
    "sandbox",
    "Private repository CodeQL is not enabled on the public control plane",
  ]);

  const publisher = await text("scripts/publish-security-scan.ts");
  requireText(publisher, [
    "code-scanning/sarifs",
    "gzipSync",
    "commit_sha",
    "processing_status",
    'tool_name: "CodeQL"',
    "AW_SECURITY_EVENTS_API_TOKEN",
  ]);
  assert.doesNotMatch(publisher, /AW_CONTROL_TOKEN|AW_ADMIN_TOKEN/);
  assert.doesNotMatch(workflow, /secrets\.AW_ADMIN_TOKEN/);
  assert.match(
    workflow,
    /- name: Publish SARIF to target repository[\s\S]*?AW_SECURITY_EVENTS_API_TOKEN: \$\{\{ steps\.sarif_app\.outputs\.token \}\}/
  );

  const intake = await text(".github/workflows/intake.yml");
  const securityScans = intake.slice(intake.indexOf("  security-scans:"));
  requireText(securityScans, [
    "if: github.event.schedule == '17 3 * * 1'",
    "contents: write",
    "intake-security-scans.ts",
    "AW_CONTROL_TOKEN",
  ]);

  const followUp = await text(".github/workflows/ci-follow-up.yml");
  requireText(followUp, [
    "Dispatch central security scan",
    "dispatch-security-scan.ts",
    "AW_CONTROL_REPOSITORY",
  ]);
});

test("central CI deploy dispatch is source-owned and adapter-routed", async () => {
  const policy = (await json("policies/deploy.json")) as Record<string, unknown>;
  assert.equal(policy.schema_version, 2);
  assert.equal("repositories" in policy, false);
  const adapters = policy.adapters as Record<string, Record<string, unknown>>;
  assert.deepEqual(Object.keys(adapters), ["source-script"]);
  assert.deepEqual(adapters["source-script"], { event_type: "run-source-script-deploy" });

  const manifestResolver = await text("scripts/deploy-manifest.ts");
  requireText(manifestResolver, [
    ".github/deploy.json",
    "validateRepositoryCapability",
    "resolveRunnerProfile",
  ]);

  const dispatcher = await text("scripts/dispatch-central-deploy.ts");
  requireText(dispatcher, [
    "resolveDeployManifest",
    "policies/runner.json",
    "manifest.automatic",
    "manifest.ignore_docs_only",
    "manifest.adapter",
  ]);
  assert.doesNotMatch(
    dispatcher,
    /policy\.repositories|fongap-labs\/(?:ai-gateway|delta|delta-suite|app-source|internal-vault|external-vault)/
  );

  const workflow =
    (await text(".github/workflows/central-ci-dispatch.yml")) +
    (await text(".github/workflows/central-ci-sandbox.yml")) +
    (await text(".github/workflows/ci-follow-up.yml"));
  requireText(workflow, [
    "Central CI / Security",
    "validate-security.ts",
    "SECURITY_RESULT",
    "node scripts/ci-required-jobs.ts",
    "run-ci-follow-up",
    "Attest deploy source main write",
    "MAIN_WRITE_AUDIT_REPOSITORY: ${{ github.event.client_payload.repository }}",
    "MAIN_WRITE_AUDIT_RUN_URL",
    "audit-main-writes.ts",
    "Dispatch automatic deploy",
    "dispatch-central-deploy.ts",
    "policies/deploy.json",
    "policies/runner.json",
    "github.event.client_payload.pr_number == 0",
    // A failed security scan dispatch must not silently skip the main write attestation and the
    // deploy, and an untrusted main write must never be deployed.
    "if: ${{ !cancelled() && steps.verified.outputs.current == 'true' && steps.verified.outputs.target_branch == 'main' && github.event.client_payload.pr_number == 0 }}",
    "Verify completed CI evidence and source revision",
    "if: ${{ !cancelled() && steps.verified.outputs.current == 'true' && steps.verified.outputs.target_branch == 'main' && steps.attest.outcome == 'success' }}",
    "contents: write",
    'repository-policy.ts validate "$REPOSITORY" pr',
    'resolve-ci-capabilities.ts "$REPOSITORY" "$CONTROL_REF"',
    "Resolve PR CI control",
    "resolve-ci-control-ref.ts",
    "steps.ci_control.outputs.control_ref",
    "candidate_control",
    "needs.prepare.outputs.has_windows == 'true'",
    "CENTRAL_CI_FAILURE_FILE",
    'source "$script" "$@"',
    'bash "$wrapper" "$script" "${script_args[@]}"',
    "trap record_failure ERR",
    "trap record_failure EXIT",
    "Trusted CI failed at line",
    "Detailed output is suppressed because the target repository is private.",
  ]);
  assert.doesNotMatch(workflow, /BASH_ENV=/);
  assert.doesNotMatch(workflow, /BASH_COMMAND|tail -n|cat "\$failure_meta"/);
  assert.doesNotMatch(
    workflow,
    /case "\$REPOSITORY"|needs\.prepare\.outputs\.repository == 'fongap-labs\/(?:ai-gateway|delta|delta-suite|app-source|internal-vault|external-vault)'|fongap-labs\/(?:ai-gateway|delta|delta-suite|app-source|internal-vault|external-vault)\|/
  );
  assert.match(workflow, /"CI Evidence"/);
  assert.doesNotMatch(workflow, /ci-evidence/);
});

test("source-script deploy execution is manifest-driven and repository-agnostic", async () => {
  const workflow = await text(".github/workflows/deploy-source-script.yml");
  requireText(workflow, [
    "types: [run-source-script-deploy]",
    "workflow_dispatch:",
    "source_repository:",
    "source_sha:",
    "validate-deploy-source.ts source-script true policies/runner.json",
    "runner_labels_json",
    "fromJSON(needs.prepare.outputs.runner_labels_json)",
    "name: ${{ needs.prepare.outputs.credential_environment }}",
    "DEPLOY_SOURCE_REPOSITORY",
    "DEPLOY_SOURCE_SHA",
    "DEPLOY_ENVIRONMENT",
    "DEPLOY_ENTRYPOINT",
    "REPOSITORY_VARS_JSON: ${{ toJSON(vars) }}",
    "resolve-deploy-secret-plan.ts",
    "stage-deploy-secret-bundle.ts",
    "run-scoped-deploy.ts",
    "secrets[steps.secret_plan.outputs.secret_00]",
    "AW_DEPLOY_SECRET_39",
    "deploy.secrets.required",
    "deploy.secrets.allowed",
    "Execute source-owned deploy entrypoint",
  ]);
  assert.doesNotMatch(workflow, /for central_name in[^\n]*AIG_ACCESS_KEY_AGENT/);
  assert.doesNotMatch(
    workflow,
    /SERVER_EDGE_|fongap-labs\/internal-vault|tailscale\/github-action/
  );
  assert.doesNotMatch(workflow, /toJSON\s*\(\s*secrets\s*\)/);
  assert.equal(workflow.includes("schedule:"), false);

  const policy = (await json("policies/deploy.json")) as {
    schema_version: number;
    adapters: Record<string, { event_type: string }>;
  };
  assert.deepEqual(policy, {
    schema_version: 2,
    adapters: {
      "source-script": { event_type: "run-source-script-deploy" },
    },
  });
  const manifestContract = await text("contracts/deploy-manifest.json");
  assert.doesNotMatch(manifestContract, /cloudflare-worker/);
  assert.equal(await exists(".github/workflows/aig-deploy.yml"), false);
  assert.equal(await exists(".github/workflows/model-discovery.yml"), false);
  assert.equal(await exists("tests/aig-deploy.test.ts"), false);
});

test("tool distribution sync runs only in the central control plane", async () => {
  const workflow = await text(".github/workflows/release-tool.yml");
  requireText(workflow, [
    "schedule:",
    "sync-tool-release.ts",
    "AW_CONTROL_TOKEN: ${{ steps.distribution_app.outputs.token }}",
    "Mint tool distribution read token",
    "run-release",
    'schema_version: "2"',
    "artifact_repository",
    "artifact_run_id",
  ]);
  const script = await text("scripts/sync-tool-release.ts");
  requireText(script, [
    "tools/catalog.json",
    "release-provenance.json",
    "CI Evidence",
    "hasVerifiedCiEvidence",
    "checksumForAsset",
    "selectStableRelease",
    "parseUrlToolMetadata",
  ]);
});

test("self CI requires deterministic security checks", async () => {
  const workflow = await text(".github/workflows/validate-ci.yml");
  requireText(workflow, [
    "Security checks",
    "validate-security.ts",
    "FAST_GOVERNANCE_RESULT",
    "validate-naming-rules.ts",
    "actionlint",
    "node-version: ${{ steps.runtime.outputs.node }}",
    "npm run typecheck",
    "npm test",
    "validate-merge",
  ]);
  assert.doesNotMatch(workflow, /shellcheck|tests\/test-[A-Za-z0-9-]+\.sh/);
  // Only a superseded pull request head is cancelled; a push to main always keeps its validation.
  assert.match(workflow, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/);
});

test("metrics workflow delegates branch and PR orchestration to TypeScript", async () => {
  const workflow = await text(".github/workflows/update-work-metrics.yml");
  for (const stage of ["changes", "branch", "pull", "cleanup", "ci"]) {
    assert.ok(workflow.includes(`node scripts/manage-work-metrics.ts ${stage}`));
  }
  assert.doesNotMatch(workflow, /shell:\s+bash|run:\s*\|/);
  assert.match(workflow, /METRICS_TOKEN:.*steps\.metrics_read_app\.outputs\.token/);
  assert.equal((workflow.match(/GH_TOKEN: \$\{\{ github\.token \}\}/g) ?? []).length, 1);
  assert.equal(
    (workflow.match(/GH_TOKEN: \$\{\{ steps\.control_write_app\.outputs\.token \}\}/g) ?? [])
      .length,
    3
  );
  assert.match(workflow, /GIT_PUSH_TOKEN: \$\{\{ steps\.control_write_app\.outputs\.token \}\}/);
  const pullStep = workflow.slice(
    workflow.indexOf("      - name: Create auto-update PR"),
    workflow.indexOf("      - name: Wait for CI")
  );
  assert.match(pullStep, /GH_TOKEN: \$\{\{ steps\.control_write_app\.outputs\.token \}\}/);
  assert.ok(!workflow.includes("node scripts/manage-work-metrics.ts merge"));
  assert.ok(workflow.includes("PR_NUMBER: ${{ steps.pr.outputs.number }}"));
  assert.match(workflow, /Cleanup failed metrics update/);
  assert.doesNotMatch(workflow, /secrets\.AW_CONTROL_TOKEN/);
  assert.match(workflow, /permission-pull-requests: write/);
  assert.match(workflow, /Sweep stale metrics branches/);
  assert.match(workflow, /node scripts\/manage-work-metrics\.ts sweep/);
  const sweepJob = workflow.slice(workflow.indexOf("  sweep:"), workflow.indexOf("  update:"));
  const updateJob = workflow.slice(workflow.indexOf("  update:"));
  assert.match(sweepJob, /node scripts\/manage-work-metrics\.ts sweep/);
  assert.doesNotMatch(updateJob, /node scripts\/manage-work-metrics\.ts sweep/);
  assert.match(workflow, /needs: sweep/);
  assert.match(workflow, /schedule:/);
  assert.match(workflow, /cron: "17 0 \* \* \*"/);
  assert.doesNotMatch(workflow, /workflow_run:/);
  assert.doesNotMatch(workflow, / {2}push:/);
  assert.match(workflow, /scripts\/manage-work-metrics\.ts/);
  assert.match(workflow, /scripts\/update-work-metrics\.ts/);
  assert.doesNotMatch(workflow, /gh workflow run validate-ci\.yml/);
  const metricsScript = await text("scripts/manage-work-metrics.ts");
  assert.match(metricsScript, /"api",\s*"--method",\s*"GET",\s*`repos\/\$\{repository\}\/pulls`/);
  const readToken = updateJob.slice(
    updateJob.indexOf("      - name: Mint control metrics read token"),
    updateJob.indexOf("      - name: Aggregate work metrics")
  );
  assert.match(readToken, /repositories: \$\{\{ github\.event\.repository\.name \}\}/);
  assert.match(readToken, /permission-actions: read/);
  assert.match(readToken, /permission-contents: read/);
  assert.doesNotMatch(readToken, /permission-[\w-]+: write/);
  assert.doesNotMatch(updateJob, /node scripts\/repository-policy\.ts list pr/);
});

test("main write guard is the post-merge provenance authority", async () => {
  const workflow = await text(".github/workflows/main-write-guard.yml");
  // Local provenance reads and signed status publication use separate credentials.
  requireText(workflow, [
    "push:",
    "branches: [main]",
    "Main Write Guard",
    'MAIN_WRITE_REQUIRE_CENTRAL_STATUSES: "false"',
    "MAIN_WRITE_TOKEN: ${{ steps.guard_read_app.outputs.token }}",
    "AW_NATIVE_TOKEN: ${{ github.token }}",
    "AW_STATUS_API_TOKEN: ${{ steps.status_app.outputs.token }}",
    "node scripts/main-write-guard.ts",
  ]);
  assert.doesNotMatch(workflow, /repository_dispatch/);
  assert.match(workflow, /AW_STATUS_KEYRING/);
  const guard = await text("scripts/main-write-guard.ts");
  requireText(guard, [
    'resolveManagedBranchMerge(reader, repository, "main", mainSha, commit)',
    "validate-merge",
    "github-actions",
    "PR Governance",
    "CI Evidence",
    "Main Write Guard",
    "assertTrustedMainWrite",
  ]);
  const attribution = await text("scripts/managed-branch-provenance.ts");
  assert.match(attribution, /getJsonString\(pr, "merge_commit_sha"\) !== writeSha/);
  assert.doesNotMatch(guard, /commit message|actor.*trusted/i);
  assert.match(guard, /await assertNoOpenMainWriteIncidents\(reader, repository\)/);
  assert.doesNotMatch(guard, /isIncidentBypassEnabled|MAIN_WRITE_GUARD_BYPASS/);
});

test("central main write audit is independent of business repository Actions", async () => {
  const intake = await text(".github/workflows/intake.yml");
  const workflow = intake.slice(
    intake.indexOf("  main-writes:"),
    intake.indexOf("  task-sources:")
  );
  requireText(workflow, ["AW_CONTROL_TOKEN", "node scripts/audit-main-writes.ts"]);
  assert.match(
    workflow,
    /MAIN_WRITE_AUDIT_REPOSITORY: \$\{\{ github\.event_name == 'repository_dispatch' && github\.event\.client_payload\.repository \|\| '' \}\}/
  );
  assert.match(intake, /cron: "\*\/15 \* \* \* \*"/);
  const script = await text("scripts/audit-main-writes.ts");
  requireText(script, [
    'repositoriesForCapability(policy, "pr")',
    "validateMainWriteProvenance",
    "Main Write Guard",
    "commits/main",
    "repository !== controlRepository",
    "GITHUB_REPOSITORY",
  ]);
  assert.doesNotMatch(
    workflow,
    /fongap-labs\/(?:ai-gateway|delta|delta-suite|app-source|internal-vault|external-vault)/
  );
  assert.doesNotMatch(
    script,
    /fongap-labs\/(?:ai-gateway|delta|delta-suite|app-source|internal-vault|external-vault)/
  );
});

test("dependency repair keeps compute and publication authority separated", async () => {
  const workflow = await text(".github/workflows/dependency-repair-dispatch.yml");
  requireText(workflow, [
    "types: [run-dependency-repair]",
    "resolve-dependency-repair.ts",
    "collect-dependency-repair.ts",
    "publish-dependency-repair.ts",
    "persist-credentials: false",
    "needs.compute.outputs.changed == 'true'",
    "AW_CONTROL_TOKEN",
  ]);
  assert.doesNotMatch(workflow, /fongap-labs\/delta|pyproject\.toml|uv\.lock/);

  const resolver = await text("scripts/resolve-dependency-repair.ts");
  requireText(resolver, [
    ".github/dependency-repair.json",
    "validateRepositoryCapability",
    "resolveRunnerProfile",
    "sandbox",
  ]);
  assert.doesNotMatch(resolver, /fongap-labs\/delta/);

  const publisher = await text("scripts/publish-dependency-repair.ts");
  requireText(publisher, ["resolveDependencyRepairFacts", "selectDependencyRepair", "git", "push"]);
  assert.doesNotMatch(publisher, /fongap-labs\/delta/);
});

test("PR governance enforces trust before it dispatches central CI", async () => {
  const workflow = await text(".github/workflows/handle-pr-dispatch.yml");
  assert.match(
    workflow,
    /- name: Enforce PR trust[\s\S]*?node scripts\/pr-trust\.ts "\$REPOSITORY" "\$PR_NUMBER" "\$HEAD_SHA"\n\n\s+- name: Dispatch centralized CI/
  );
});

test("deploy and task entrypoints execute with scoped credentials", async () => {
  const deploy = await text(".github/workflows/deploy-source-script.yml");
  assert.match(deploy, /node control\/scripts\/run-scoped-deploy\.ts/);
  assert.ok(deploy.includes("secrets[steps.secret_plan.outputs.secret_00]"));
  assert.ok(!deploy.includes("env: $" + "{{ secrets }}"));
  const deployRunner = await text("scripts/run-scoped-deploy.ts");
  assert.match(deployRunner, /spawnSync\("bash", \[entrypoint\]/);

  const task = await text(".github/workflows/handle-task-dispatch.yml");
  assert.match(task, /exec bash "\$TMP_SCRIPT" "\$PROJECT" "\$BOOTSTRAP_REF" "\$REQUEST_ID"\n/);
  assert.doesNotMatch(task, /\n\s+bash "\$TMP_SCRIPT"/);
  // Private task output stays out of this public repository's run logs.
  requireText(task, [
    "is_private: ${{ steps.visibility.outputs.is_private }}",
    "TASK_SOURCE_PRIVATE: ${{ needs.validate.outputs.is_private }}",
    '>"${RUNNER_TEMP}/action-worker-task.log" 2>&1',
    "Task output is suppressed because the task source repository is private.",
  ]);
  // Artifacts of this public repository are downloadable by any signed-in user: the plain log is
  // never uploaded, only the sealed copy, and only for a failed private task.
  assert.doesNotMatch(task, /path: .*action-worker-task\.log/);
  assert.match(
    task,
    /- name: Seal failed private task log\n\s+id: task_log\n\s+if: always\(\) && steps\.task\.outcome == 'failure' && env\.TASK_SOURCE_PRIVATE != 'false'\n/
  );
  assert.match(
    task,
    /- name: Upload sealed task log\n\s+if: always\(\) && steps\.task_log\.outputs\.path != ''[\s\S]*?path: \$\{\{ steps\.task_log\.outputs\.path \}\}/
  );
  assert.ok(
    task.indexOf("- name: Seal failed private task log") <
      task.indexOf("- name: Report task result"),
    "the log is sealed before the report step deletes it"
  );
  assert.match(
    task,
    /- name: Upload task state\n\s+if: steps\.task\.outcome == 'success' && steps\.state_upload\.outputs\.path != ''[\s\S]*?path: \$\{\{ steps\.state_upload\.outputs\.path \}\}/
  );
  // A failed task says whether its sealed log was kept, and whether the key is configured, without
  // ever printing the key: that is the first thing to check when run-task fails.
  const report = task.slice(task.indexOf("- name: Report task result"));
  assert.match(
    report,
    /ARTIFACT_KEY_STATE: \$\{\{ needs\.validate\.outputs\.is_private == 'true' && secrets\.AW_ARTIFACT_KEY != '' && 'configured' \|\| 'not configured' \}\}/
  );
  assert.match(
    report,
    /TASK_LOG_STATE: \$\{\{ steps\.task_log\.outputs\.path != '' && 'uploaded' \|\| 'not uploaded' \}\}/
  );
  assert.match(report, /## Task result[\s\S]*GITHUB_STEP_SUMMARY/);
  assert.doesNotMatch(report, /echo .*\$\{?AW_ARTIFACT_KEY\}?/);
});

test("a cancelled PR Governance run still resolves the status it owns", async () => {
  // A status left pending by a cancelled run blocks the Main Write Audit for that merged head.
  const governance = await text(".github/workflows/handle-pr-dispatch.yml");
  for (const step of ["Update final gate", "Finalize central merge gate"]) {
    const start = governance.indexOf(`- name: ${step}\n`);
    assert.ok(start >= 0, step);
    const block = governance.slice(start, governance.indexOf("\n      - name:", start + 1));
    assert.match(
      block,
      /if: \$\{\{ always\(\) && steps\.ownership\.outputs\.current == 'true' \}\}/
    );
    // cancelled() is only allowed in step conditions, so the gates read the cancellation step.
    assert.doesNotMatch(block, /cancelled\(\)/);
    assert.match(
      block,
      /STATE: \$\{\{ steps\.cancellation\.outputs\.cancelled != 'true' && steps\.gate\.outputs\.passed == 'true'/
    );
    assert.match(
      block,
      /DESCRIPTION: \$\{\{ steps\.cancellation\.outputs\.cancelled == 'true' && /
    );
  }
  assert.match(
    governance,
    /- name: Note cancellation\n\s+id: cancellation\n\s+if: \$\{\{ cancelled\(\) \}\}/
  );
});

test("unauthorized authors cannot use PR reviews to enter central CI", async () => {
  const governance = await text(".github/workflows/handle-pr-dispatch.yml");
  assert.match(
    governance,
    /- name: Enforce PR trust\n\s+id: trust\n\s+env:\n\s+PR_TRUST_UNTRUSTED: report\n/
  );
  const trustSource = await text("scripts/pr-trust.ts");
  assert.doesNotMatch(trustSource, /listPullReviews|APPROVED/);
  assert.ok(trustSource.includes("if (!decision.trusted) {"));
  for (const step of ["Collect CI evidence", "Validate CI evidence"]) {
    assert.ok(
      governance.includes(`- name: ${step}\n        if: steps.trust.outputs.trusted == 'true' && `),
      `${step} runs only for a trusted head`
    );
  }
  assert.match(
    governance,
    /- name: Dispatch centralized CI\n\s+id: ci_dispatch\n\s+if: steps\.trust\.outputs\.trusted == 'true' &&/
  );
  assert.match(
    governance,
    /- name: Mark deterministic gate passed\n\s+id: gate\n\s+if: steps\.trust\.outputs\.trusted == 'true' && steps\.ci_dispatch\.outputs\.deferred != 'true'\n/
  );

  // The Central CI that executes change code keeps failing closed on an untrusted head.
  const centralCi = await text(".github/workflows/central-ci-dispatch.yml");
  assert.doesNotMatch(centralCi, /PR_TRUST_UNTRUSTED/);
});

test("CI follow-ups are independent from the run that carries CI Evidence", async () => {
  const workflow = await text(".github/workflows/central-ci-dispatch.yml");
  const followUp = await text(".github/workflows/ci-follow-up.yml");
  assert.match(workflow, /"CI Evidence"/);
  assert.match(workflow, /run-ci-follow-up/);
  assert.doesNotMatch(workflow, /dispatch-security-scan|dispatch-central-deploy|audit-main-writes/);
  requireText(followUp, [
    "types: [run-ci-follow-up]",
    "verify-ci-follow-up.ts",
    "dispatch-security-scan.ts",
    "audit-main-writes.ts",
    "dispatch-central-deploy.ts",
  ]);
});

test("manual release, deploy and task entry points request central CI and explain bad input", async () => {
  const release = await text(".github/workflows/release-app.yml");
  const deploy = await text(".github/workflows/deploy-source-script.yml");
  const task = await text(".github/workflows/task-source-dispatch.yml");
  // All entry points ask for central CI and attest the main write.
  // Release and deploy must reject failed attestations. Task intake keeps its existing
  // nonblocking audit to avoid repeated dispatch for the same source SHA.
  for (const workflow of [release, deploy, task]) {
    requireText(workflow, [
      "- name: Request central CI for the source",
      "AW_CI_INTAKE_REPOSITORY:",
      "node scripts/intake-main-ci.ts",
      "- name: Attest the source main write",
      "MAIN_WRITE_AUDIT_REPOSITORY:",
      "node scripts/audit-main-writes.ts",
    ]);
  }
  for (const workflow of [release, deploy]) {
    const attest = workflow.slice(workflow.indexOf("- name: Attest the source main write"));
    assert.doesNotMatch(attest.split("\n").slice(0, 3).join("\n"), /continue-on-error: true/);
  }
  const taskAttest = task.slice(task.indexOf("- name: Attest the source main write"));
  assert.match(taskAttest.split("\n").slice(0, 3).join("\n"), /continue-on-error: true/);
  for (const [workflow, gate] of [
    [release, "- name: Validate release build request"],
    [deploy, "- name: Validate deploy source"],
    [task, "- name: Dispatch selected tasks"],
  ] as const) {
    assert.ok(
      workflow.indexOf("- name: Request central CI for the source") <
        workflow.indexOf("- name: Attest the source main write")
    );
    assert.ok(workflow.indexOf("- name: Attest the source main write") < workflow.indexOf(gate));
  }
  // The validation waits for the verdict for up to 20 minutes, so the job must outlive the wait.
  assert.match(release, /prepare:[\s\S]*?timeout-minutes: 30/);
  assert.match(deploy, /prepare:[\s\S]*?timeout-minutes: 30/);
  // A bad manual deploy input is named, never a silent exit; an empty SHA means the current HEAD.
  requireText(deploy, [
    'node scripts/repository-policy.ts validate "$SOURCE_REPOSITORY" deploy',
    "source_sha must be a full 40-character lowercase commit SHA",
  ]);
  assert.doesNotMatch(deploy, /\[\[ "\$SOURCE_SHA" =~ [^\n]*\]\]\n/);
  assert.match(deploy, /source_sha:\n\s+description: [^\n]+\n\s+required: false/);
});

test("an unfinished PR Governance status is resolved by a job that runs after a failed governance", async () => {
  const governance = await text(".github/workflows/handle-pr-dispatch.yml");
  const start = governance.indexOf("\n  resolve-unfinished:\n");
  assert.ok(start >= 0, "resolve-unfinished job");
  const job = governance.slice(start);
  assert.match(
    job,
    /needs: govern\n\s+if: \$\{\{ always\(\) && \(needs\.govern\.result == 'failure' \|\| needs\.govern\.result == 'cancelled'\) \}\}/
  );
  assert.match(
    job,
    /node scripts\/resolve-unfinished-governance\.ts "\$REPOSITORY" "\$PR_NUMBER" "\$RUN_URL"/
  );
  assert.doesNotMatch(job, /pull_request|checkout target/i);
});
