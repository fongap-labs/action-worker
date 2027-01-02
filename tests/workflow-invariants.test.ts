import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";

type Step = {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  shell?: string;
  env?: Record<string, unknown>;
  with?: Record<string, unknown>;
  "continue-on-error"?: boolean;
};
type Job = {
  needs?: string | string[];
  outputs?: Record<string, unknown>;
  permissions?: Record<string, unknown>;
  "runs-on"?: unknown;
  steps?: Step[];
  secrets?: unknown;
  with?: Record<string, unknown>;
  uses?: string;
  if?: string;
  concurrency?: Record<string, unknown>;
};
type Workflow = {
  name?: string;
  on?: unknown;
  jobs: Record<string, Job>;
  concurrency?: Record<string, unknown>;
};

const workflowDirectory = ".github/workflows";

async function workflowNames(): Promise<string[]> {
  return (await readdir(workflowDirectory)).filter((name) => name.endsWith(".yml")).sort();
}

async function workflow(name: string): Promise<Workflow> {
  return parse(await readFile(`${workflowDirectory}/${name}`, "utf8")) as Workflow;
}

function secretNames(value: unknown): string[] {
  return [...JSON.stringify(value).matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map(
    (match) => match[1] ?? ""
  );
}

function usesWholeSecretsContext(value: unknown): boolean {
  return /\$\{\{\s*(?:toJSON\()?secrets\s*\)?\s*\}\}|secrets:\s*inherit/.test(
    JSON.stringify(value)
  );
}

const centralSecrets = ["AW_CONTROL_TOKEN", "AW_ADMIN_TOKEN", "AW_DISPATCH_TOKEN"];

test("all main CI intake entry points use separate App API and signing credentials", async () => {
  const found: string[] = [];
  for (const name of await workflowNames()) {
    const parsed = await workflow(name);
    for (const [jobName, job] of Object.entries(parsed.jobs)) {
      for (const [index, step] of (job.steps ?? []).entries()) {
        if (!step.run?.includes("scripts/intake-main-ci.ts")) continue;
        const key = `${name}#${jobName}#${step.name ?? ""}`;
        found.push(key);
        const statusToken = String(step.env?.AW_STATUS_API_TOKEN ?? "");
        const dispatchToken = String(step.env?.AW_DISPATCH_API_TOKEN ?? "");
        const statusStepId = /^\$\{\{ steps\.([a-z_]+)\.outputs\.token \}\}$/.exec(
          statusToken
        )?.[1];
        const dispatchStepId = /^\$\{\{ steps\.([a-z_]+)\.outputs\.token \}\}$/.exec(
          dispatchToken
        )?.[1];
        assert.ok(statusStepId, `${key} must forward a scoped App status token`);
        assert.ok(dispatchStepId, `${key} must forward a scoped App dispatch token`);
        const priorSteps = (job.steps ?? []).slice(0, index);
        const statusMint = priorSteps.find((candidate) => candidate.id === statusStepId);
        const dispatchMint = priorSteps.find((candidate) => candidate.id === dispatchStepId);
        assert.equal(statusMint?.uses, "./.github/actions/mint-app-token", `${key} status mint`);
        assert.equal(statusMint?.with?.["permission-statuses"], "write", `${key} status scope`);
        assert.equal(
          dispatchMint?.uses,
          "./.github/actions/mint-app-token",
          `${key} dispatch mint`
        );
        assert.equal(dispatchMint?.with?.["permission-contents"], "write", `${key} dispatch scope`);
        assert.equal(step.env?.AW_STATUS_KEYRING, "${{ secrets.AW_STATUS_KEYRING }}", key);
        assert.equal(
          step.env?.AW_DISPATCH_API_TOKEN,
          `\${{ steps.${dispatchStepId}.outputs.token }}`,
          key
        );
      }
    }
  }
  assert.deepEqual(
    found.sort(),
    [
      "deploy-source-script.yml#prepare#Request central CI for the source",
      "intake.yml#main-ci#Reconcile main CI",
      "release-app.yml#prepare#Request central CI for the source",
      "task-source-dispatch.yml#dispatch#Request central CI for the source",
    ].sort()
  );
});

test("closed pull request metadata never starts another heavy CI run", async () => {
  const validate = await workflow("validate-ci.yml");
  for (const name of ["change-governance", "security", "validate-merge"]) {
    assert.match(
      validate.jobs[name]?.if ?? "",
      /github\.event_name == 'pull_request' && github\.event\.pull_request\.state == 'open'/,
      `${name} must require an open pull request`
    );
  }
});

test("CI preserves main revisions and supersedes obsolete PR governance", async () => {
  const validate = await workflow("validate-ci.yml");
  assert.equal(
    validate.concurrency?.group,
    "validate-ci-${{ github.event_name == 'pull_request' && github.ref || github.sha }}"
  );
  assert.equal(
    validate.concurrency?.["cancel-in-progress"],
    "${{ github.event_name == 'pull_request' }}"
  );
  const changeRangeSteps = Object.values(validate.jobs).flatMap((job) =>
    (job.steps ?? []).filter((step) => step.run?.includes("resolve-ci-range"))
  );
  assert.equal(changeRangeSteps.length, 3);
  for (const step of changeRangeSteps) {
    assert.equal(step.env?.PR_BASE_REF, "${{ github.event.pull_request.base.ref }}");
  }
  for (const job of Object.values(validate.jobs)) {
    for (const step of job.steps ?? []) {
      const base = step.env?.BASE_SHA;
      if (typeof base !== "string") continue;
      assert.doesNotMatch(
        base,
        /github\.event\.before/,
        `${step.name ?? "step"} must resolve the push base through resolve-ci-range`
      );
    }
  }
  const dispatch = await workflow("handle-pr-dispatch.yml");
  assert.equal(
    dispatch.concurrency?.group,
    "pr-governance-${{ github.event.client_payload.repository }}-${{ github.event.client_payload.pr_number }}"
  );
  assert.equal(
    dispatch.concurrency?.["cancel-in-progress"],
    true,
    "a newer PR revision must cancel obsolete governance runs"
  );
  const cancellation = await workflow("cancel-pr-work.yml");
  assert.equal(
    cancellation.jobs.governance?.if,
    "needs.validate.outputs.merged != 'true'",
    "only unmerged closed PRs may cancel active governance"
  );
  assert.equal(cancellation.jobs.governance?.concurrency?.["cancel-in-progress"], true);
  assert.equal(
    cancellation.jobs.governance?.concurrency?.group,
    "pr-governance-${{ needs.validate.outputs.repository }}-${{ needs.validate.outputs.pr_number }}"
  );
});

test("static CI verifies central pnpm and actionlint pins", async () => {
  const validate = await workflow("validate-ci.yml");
  const steps = validate.jobs.static?.steps ?? [];
  const pnpm = steps.find((step) => step.name === "Verify pinned pnpm release");
  assert.equal(pnpm?.env?.PNPM_VERSION, "${{ steps.runtime.outputs.pnpm }}");
  assert.match(pnpm?.run ?? "", /npm exec --yes --package="pnpm@\$\{PNPM_VERSION\}"/);
  assert.match(pnpm?.run ?? "", /installed.*PNPM_VERSION/);
  const actionlint = steps.find((step) => step.name === "Install actionlint");
  assert.equal(actionlint?.env?.ACTIONLINT_VERSION, "${{ steps.runtime.outputs.actionlint }}");
  assert.match(actionlint?.run ?? "", /sha256sum --check --strict/);
  assert.match(actionlint?.run ?? "", /releases\/assets\/727138046/);
});

test("PR governance keeps advisory AI review outside the deterministic gate path", async () => {
  const governance = await readFile(`${workflowDirectory}/handle-pr-dispatch.yml`, "utf8");
  const advisory = await readFile(`${workflowDirectory}/handle-pr-review.yml`, "utf8");
  const dispatch = await workflow("handle-pr-dispatch.yml");
  const writing = dispatch.jobs.govern?.steps?.find((step) => step.name === "Validate PR and commit writing");
  const validate = await workflow("validate-ci.yml");
  const selfWriting = validate.jobs["change-governance"]?.steps?.find(
    (step) => step.name === "Validate PR change record"
  );
  assert.match(governance, /aw-engine" resolve-pr-plan @pr-context-file/);
  assert.match(governance, /aw-engine" validate-security/);
  assert.match(governance, /aw-engine" validate-change-record/);
  assert.match(writing?.run ?? "", /validate-pr-writing/);
  assert.equal(writing?.env?.PR_BODY_PATH, "${{ steps.resolved.outputs.body_path }}");
  assert.equal(writing?.env?.PR_AUTHOR_LOGIN, "${{ steps.resolved.outputs.author_login }}");
  assert.equal(writing?.env?.PR_AUTHOR_TYPE, "${{ steps.resolved.outputs.author_type }}");
  assert.match(writing?.run ?? "", /--author "\$PR_AUTHOR_LOGIN" "\$PR_AUTHOR_TYPE"/);
  assert.match(selfWriting?.run ?? "", /validate-pr-writing/);
  assert.equal(selfWriting?.env?.PR_BODY, "${{ github.event.pull_request.body }}");
  assert.equal(selfWriting?.env?.PR_AUTHOR_LOGIN, "${{ github.event.pull_request.user.login }}");
  assert.equal(selfWriting?.env?.PR_AUTHOR_TYPE, "${{ github.event.pull_request.user.type }}");
  assert.match(selfWriting?.run ?? "", /--author "\$PR_AUTHOR_LOGIN" "\$PR_AUTHOR_TYPE"/);
  assert.equal(governance.includes("dispatch-pr-review.ts"), false);
  assert.equal(governance.includes("run-pr-review"), false);
  assert.ok(governance.includes('AI_REVIEW_STATE: ""'));
  assert.ok(governance.includes("run: node scripts/auto-merge-pr.ts"));
  assert.ok(governance.includes("PR_STATUS_ROLE: merge_validation"));
  assert.ok(governance.includes('aw-engine" validate-ci-evidence'));
  assert.ok(governance.includes("Enforce main write CI contract"));
  assert.ok(governance.includes("steps.base_plan.outputs.ci_required != 'true'"));
  assert.equal(governance.includes("CI not run: the governance plan does not require CI"), false);
  assert.equal(governance.includes("Publish explicit no-CI evidence"), false);
  assert.ok(advisory.includes("types: [run-pr-review]"));
});

test("controller CI runs fast checks before detailed contract and integration validation", async () => {
  const validate = await workflow("validate-ci.yml");
  const fast = ["change-governance", "security", "static"].sort();
  for (const name of ["contracts", "private-sandbox-integration", "downstream-compatibility"]) {
    const needs = validate.jobs[name]?.needs;
    assert.ok(Array.isArray(needs), `${name} must declare fast-screen dependencies`);
    assert.deepEqual([...needs].sort(), fast, `${name} must wait for every fast check`);
  }
  const staticSteps = validate.jobs.static?.steps ?? [];
  const contractSteps = validate.jobs.contracts?.steps ?? [];
  const fastGovernanceSteps = validate.jobs.security?.steps ?? [];
  const rangeIndex = fastGovernanceSteps.findIndex(
    (step) => step.name === "Resolve security range"
  );
  const changeSetIndex = fastGovernanceSteps.findIndex(
    (step) => step.name === "Prepare shared governance change set"
  );
  const securityIndex = fastGovernanceSteps.findIndex(
    (step) => step.name === "Validate security gate"
  );
  assert.ok(rangeIndex >= 0 && rangeIndex < changeSetIndex);
  assert.ok(changeSetIndex < securityIndex);
  assert.equal(
    fastGovernanceSteps[securityIndex]?.env?.AW_CONTEXT_CHANGE_SET,
    "${{ runner.temp }}/action-worker-change-set.json"
  );
  assert.match(
    fastGovernanceSteps[securityIndex]?.if ?? "",
    /steps\.change_set\.outcome == 'success'/
  );
  assert.equal(
    staticSteps.some((step) => step.name === "Dry-run direct ingress Worker bundle"),
    false,
    "the network-backed Worker bundle belongs after the quick screen"
  );
  assert.ok(contractSteps.some((step) => step.name === "Dry-run direct ingress Worker bundle"));
});

test("Windows command resolution uses the current control plane with a pinned test pack", async () => {
  const sandbox = await workflow("central-ci-sandbox.yml");
  const steps = sandbox.jobs.windows?.steps ?? [];
  const security = steps.findIndex(
    (step) => step.name === "Materialize current central security worktree"
  );
  const pin = steps.findIndex((step) => step.name === "Pin central test pack");
  const run = steps.findIndex((step) => step.name === "Run trusted Windows CI");
  assert.ok(security >= 0 && security < pin && pin < run);
  const source = steps[run]?.run ?? "";
  assert.ok(source.includes("aw-security/scripts/resolve-ci-capabilities.ts"));
  assert.ok(source.includes("$awRoot"));
});

test("Linux contract tests install Bubblewrap before running the sandbox integration test", async () => {
  const config = await workflow("validate-ci.yml");
  const contract = config.jobs.contracts;
  const steps = contract?.steps ?? [];
  const install = steps.findIndex(
    (step) => step.name === "Install Bubblewrap for Linux sandbox integration test"
  );
  const tests = steps.findIndex((step) => step.name === "Run TypeScript unit tests");
  assert.equal(contract?.["runs-on"], "ubuntu-24.04");
  assert.ok(install >= 0 && tests > install);
  assert.equal(steps[install]?.run?.trim(), "bash scripts/setup-private-linux-sandbox.sh");
  const setup = await readFile("scripts/setup-private-linux-sandbox.sh", "utf8");
  assert.match(setup, /sudo apt-get update -qq/);
  assert.match(setup, /sudo apt-get install -y bubblewrap apparmor-profiles apparmor-utils/);
  assert.match(setup, /profile=\/usr\/share\/apparmor\/extra-profiles\/bwrap-userns-restrict/);
  assert.match(setup, /dpkg-query -S "\$profile"/);
  assert.match(setup, /sudo apparmor_parser --replace \/etc\/apparmor\.d\/bwrap-userns-restrict/);
  assert.equal((setup.match(/sysctl -n kernel\.apparmor_restrict_unprivileged_userns/g) ?? []).length, 2);
  assert.match(setup, /if unshare --user --map-root-user \/bin\/true; then[\s\S]*exit 1/);
  assert.doesNotMatch(setup, /sysctl -w|apparmor_restrict_unprivileged_userns=0|setcap|chmod|curl|wget|--allow-unauthenticated/);
});

test("private Windows CI builds and invokes the AppContainer engine", async () => {
  const sandbox = await workflow("central-ci-sandbox.yml");
  const steps = sandbox.jobs.windows?.steps ?? [];
  const rust = steps.findIndex((step) => step.name === "Install pinned Rust toolchain for private Windows sandbox");
  const build = steps.findIndex((step) => step.name === "Build trusted Windows sandbox engine");
  const run = steps.findIndex((step) => step.name === "Run trusted Windows CI");
  assert.ok(rust >= 0 && build > rust && run > build);
  assert.equal(steps[rust]?.if, "inputs.is_private == 'true'");
  assert.equal(steps[build]?.if, "inputs.is_private == 'true'");
  const source = steps[run]?.run ?? "";
  assert.match(source, /aw-security\/rust-engine\/target\/release\/aw-engine\.exe/);
  assert.match(source, /private-windows-ci \$configPath/);
  assert.match(source, /write_roots = @\(\$targetRoot\)/);
  for (const variable of [
    "AW_PYTHON_VERSION",
    "AW_RUST_VERSION",
    "AW_ACTIONLINT_VERSION",
    "AW_WRANGLER_VERSION",
    "AW_TOOLCHAIN_POLICY_SHA256",
    "AW_TOOLCHAIN_CENTRAL_SHA",
  ]) {
    assert.ok(source.includes(`'${variable}'`), `private Windows sandbox must forward ${variable}`);
  }
  assert.ok(source.indexOf("private-windows-ci $configPath") < source.indexOf("& $executable"));
});

test("the CI sandbox references only the App key used to mint a scoped read token", async () => {
  const sandbox = await workflow("central-ci-sandbox.yml");
  assert.deepEqual([...new Set(secretNames(sandbox))], ["app_private_key"]);
  assert.equal(usesWholeSecretsContext(sandbox), false);
  const privateTokenStep = sandbox.jobs.linux?.steps?.find(
    (step) => step.name === "Mint scoped private target read token"
  );
  assert.equal(
    privateTokenStep?.uses,
    "actions/create-github-app-token@bcd2ba49218906704ab6c1aa796996da409d3eb1"
  );
  assert.equal(privateTokenStep?.with?.["permission-contents"], "read");
  assert.equal(privateTokenStep?.with?.repositories, "${{ inputs.repository_name }}");
  assert.equal(privateTokenStep?.with?.["skip-token-revoke"], true);
  for (const platform of ["linux", "windows"] as const) {
    const steps = sandbox.jobs[platform]?.steps ?? [];
    const mint = steps.find((step) => step.name === "Mint scoped private target read token");
    const revoke = steps.findIndex(
      (step) => step.name === "Revoke private target read token before CI execution"
    );
    const execute = steps.findIndex((step) => step.name?.startsWith("Run trusted "));
    assert.equal(mint?.with?.["skip-token-revoke"], true, `${platform} owns token revocation`);
    assert.ok(revoke >= 0 && execute > revoke, `${platform} revokes before target CI`);
    assert.equal(
      steps[revoke]?.env?.AW_PRIVATE_CI_READ_TOKEN,
      "${{ steps.private_read.outputs.token }}"
    );
    assert.equal(
      steps[revoke]?.run,
      `node ${platform === "linux" ? "aw-runtime" : "aw-security"}/scripts/revoke-private-ci-read-token.ts`
    );
    assert.equal(steps[execute]?.env?.AW_PRIVATE_CI_READ_TOKEN, undefined);
  }
});

test("private Linux target CI runs through the Bubblewrap namespace wrapper", async () => {
  const sandbox = await workflow("central-ci-sandbox.yml");
  const linuxRun = sandbox.jobs.linux?.steps?.find((step) => step.name === "Run trusted Linux CI");
  const install = sandbox.jobs.linux?.steps?.find(
    (step) => step.name === "Install Bubblewrap for Linux CI isolation"
  );
  assert.equal(
    install?.if,
    "inputs.is_private == 'true' || (inputs.is_private == 'false' && inputs.repository == 'fongap-labs/delta')"
  );
  assert.equal(install?.env?.TARGET_PRIVATE, "${{ inputs.is_private }}");
  assert.match(install?.run ?? "", /if \[\[ "\$TARGET_PRIVATE" == "true" \]\]; then\n\s+bash "\$GITHUB_WORKSPACE\/aw-runtime\/scripts\/setup-private-linux-sandbox\.sh"\nelse/);
  assert.match(install?.run ?? "", /else\n\s+sudo apt-get update -qq\n\s+sudo apt-get install -y bubblewrap\n\s+dpkg-query --show bubblewrap\nfi/);
  assert.doesNotMatch(install?.run ?? "", /sysctl|apparmor|setcap|chmod|curl|wget|--allow-unauthenticated/);
  const steps = sandbox.jobs.linux?.steps ?? [];
  assert.ok(install && linuxRun);
  assert.ok(steps.indexOf(install) >= 0);
  assert.ok(steps.indexOf(install) < steps.indexOf(linuxRun));
  assert.match(linuxRun?.run ?? "", /TARGET_PRIVATE.*true/);
  assert.match(linuxRun?.run ?? "", /run-private-linux-ci\.ts/);
  assert.match(linuxRun?.run ?? "", /bash "\$wrapper"/);
});

test("the CI dispatch hands the sandbox the App key only for private targets", async () => {
  const dispatch = await workflow("central-ci-dispatch.yml");
  const callers = Object.entries(dispatch.jobs).filter(
    ([, job]) => job.uses === "./.github/workflows/central-ci-sandbox.yml"
  );
  assert.ok(callers.length >= 2, "linux and windows both call the sandbox");
  for (const [name, job] of callers) {
    assert.deepEqual(Object.keys(job.secrets as object), ["app_private_key"], name);
    assert.deepEqual(secretNames(job.secrets), ["AW_APP_PRIVATE_KEY"], name);
    assert.equal(job.with?.owner, "${{ needs.prepare.outputs.owner }}", name);
    assert.equal(job.with?.repository_name, "${{ needs.prepare.outputs.repository_name }}", name);
    assert.equal(job.with?.app_client_id, "${{ vars.AW_APP_CLIENT_ID }}", name);
  }
  const checkout = dispatch.jobs.security?.steps?.find((step) => step.with?.path === "target");
  assert.deepEqual(secretNames(checkout), []);
  assert.equal(checkout?.with?.token, "${{ steps.security_read_app.outputs.token }}");
});

test("dependency repair computes without any central write credential", async () => {
  const repair = await workflow("dependency-repair-dispatch.yml");
  assert.deepEqual(
    secretNames(repair.jobs.compute).filter((name) => centralSecrets.includes(name)),
    []
  );
  assert.deepEqual([...new Set(secretNames(repair.jobs.compute))], ["AW_CHECKOUT_TOKEN"]);
  assert.equal(usesWholeSecretsContext(repair.jobs.compute), false);
});

test("every checkout drops its credentials", async () => {
  const persisted = new Set<string>([]);
  const found: string[] = [];
  const violations: string[] = [];
  for (const name of await workflowNames()) {
    const parsed = await workflow(name);
    for (const [jobName, job] of Object.entries(parsed.jobs)) {
      for (const step of job.steps ?? []) {
        if (!step.uses?.startsWith("actions/checkout@")) continue;
        const key = `${name}#${jobName}#${step.name ?? ""}`;
        if (step.with?.["persist-credentials"] === false) continue;
        found.push(key);
        if (!persisted.has(key)) violations.push(key);
      }
    }
  }
  assert.deepEqual(violations, []);
  assert.deepEqual(found, [...persisted], "the allowlist has no stale entry");
});

test("the security scan keeps SARIF publish credentials away from the CodeQL job", async () => {
  const scan = await workflow("security-scan-dispatch.yml");
  for (const [name, job] of Object.entries(scan.jobs)) {
    const hasSarifWriter = job.steps?.some(
      (step) => step.env?.AW_SECURITY_EVENTS_API_TOKEN === "${{ steps.sarif_app.outputs.token }}"
    );
    assert.equal(Boolean(hasSarifWriter), name === "publish", `${name} SARIF writer use`);
  }
  assert.deepEqual(secretNames(scan.jobs.analyze), []);
  assert.equal(secretNames(scan.jobs.publish).includes("AW_ADMIN_TOKEN"), false);
  assert.equal(usesWholeSecretsContext(scan.jobs.analyze), false);
  assert.deepEqual(
    scan.jobs.publish?.steps?.filter((step) => step.uses?.includes("codeql")),
    []
  );
});

test("deleted plugins npm release chain is absent", async () => {
  const workflowSource = await readFile(".github/workflows/handle-release-dispatch.yml", "utf8");
  const release = await workflow("handle-release-dispatch.yml");
  const source = await readFile("scripts/publish-release.ts", "utf8");
  assert.ok(release.jobs.release);
  assert.ok(release.jobs["beta-release"]);
  const publish = release.jobs.release?.steps?.find(
    (step) => step.name === "Publish governed release"
  );
  assert.equal(publish?.run, "node scripts/publish-release.ts");
  assert.equal(publish?.env?.AW_NPM_TOKEN, undefined);
  assert.equal(publish?.env?.AW_NPM_DISPATCH_TOKEN, undefined);
  assert.equal(existsSync(".github/workflows/release-npm-auto.yml"), false);
  assert.doesNotMatch(workflowSource, /npm_required|npm_dispatch_app|npm_asset/);
  assert.doesNotMatch(source, /dispatchAndWaitForNpm|verifyPublishedNpmBeforeTag|AW_NPM_DISPATCH_TOKEN/);
  assert.match(source, /is_prerelease=\$\{isPrerelease/);
});

test("manual source deploy resolves default HEAD without spending the control PAT REST quota", async () => {
  const deploy = await workflow("deploy-source-script.yml");
  const step = deploy.jobs.prepare?.steps?.find(
    (item) => item.name === "Resolve manual deploy request"
  );
  assert.ok(step, "manual deploy resolver must exist");
  assert.equal(step.env?.AW_DEPLOY_SOURCE_READ_TOKEN, "${{ steps.app_read.outputs.token }}");
  assert.equal(step.env?.AW_REPOSITORY_POLICY, undefined);
  assert.match(step.run ?? "", /aw-engine" repository-policy validate/);
  assert.match(step.run ?? "", /git ls-remote --exit-code/);
  assert.match(step.run ?? "", /GIT_CONFIG_KEY_0=http\.https:\/\/github\.com\/\.extraheader/);
  assert.match(step.run ?? "", /GIT_TERMINAL_PROMPT=0/);
  assert.match(step.run ?? "", /Missing scoped GitHub App read token/);
  assert.match(step.run ?? "", /source_sha=\$SOURCE_SHA/);
  assert.doesNotMatch(step.run ?? "", /gh api|secrets\.AW_CONTROL_TOKEN/);
});

test("manual release and deploy cannot bypass unresolved main-write incidents", async () => {
  for (const name of ["release-app.yml", "deploy-source-script.yml"]) {
    const source = await readFile(`.github/workflows/${name}`, "utf8");
    const pipeline = await workflow(name);
    const auditStep = pipeline.jobs.prepare?.steps?.find(
      (step) => step.run === "node scripts/audit-main-writes.ts"
    );
    assert.ok(auditStep, `${name} must attest stable writes before validation`);
    assert.equal(
      (auditStep as Step & { "continue-on-error"?: boolean })["continue-on-error"],
      undefined,
      `${name} cannot ignore a failed main-write attestation`
    );
    assert.doesNotMatch(source, /main_write_guard_bypass|MAIN_WRITE_GUARD_BYPASS/);
  }
  for (const name of [
    "scripts/audit-main-writes.ts",
    "scripts/main-write-guard.ts",
    "scripts/publish-release.ts",
    "scripts/validate-deploy-source.ts",
  ]) {
    const code = await readFile(name, "utf8");
    assert.doesNotMatch(
      code,
      /isIncidentBypassEnabled|bypassIncidents|MAIN_WRITE_GUARD_BYPASS/,
      name
    );
    if (name.endsWith("audit-main-writes.ts")) {
      assert.match(
        code,
        /await assertNoOpenMainWriteIncidents\(reader, repository, issueToken(?:, \w+)?\)/,
        name
      );
    } else if (name.endsWith("main-write-guard.ts")) {
      assert.match(
        code,
        /await assertNoOpenMainWriteIncidents\(reader, repository(?:, \w+)?(?:, \w+)?\)/,
        name
      );
    }
  }
});

test("automatic control PR merge atomically pins the validated head SHA", async () => {
  const config = await workflow("validate-ci.yml");
  const automaticMerge = config.jobs["automatic-squash-merge"];
  assert.match(automaticMerge?.if ?? "", /always\(\)/);
  assert.match(automaticMerge?.if ?? "", /github\.event_name == 'pull_request'/);
  assert.doesNotMatch(automaticMerge?.if ?? "", /needs\.validate-merge\.result/);
  assert.doesNotMatch(automaticMerge?.if ?? "", /workflow_ref/);
  const steps = automaticMerge?.steps ?? [];
  const eligibility = steps.find((step) => step.name === "Resolve automatic merge eligibility");
  assert.ok(eligibility?.run);
  assert.match(eligibility.run, /automatic-merge-eligibility/);
  assert.match(eligibility.run, /WORKFLOW_REF/);
  assert.match(eligibility.run, /GOVERNANCE_RESULT/);
  assert.equal(steps.find((step) => step.name === "Checkout trusted stable controller")?.if,
    "${{ steps.eligibility.outputs.eligible == 'true' }}");
  assert.equal(steps.find((step) => step.name === "Mint narrowly scoped merge token")?.if,
    "${{ steps.eligibility.outputs.eligible == 'true' }}");
  // Refreshing a behind branch writes the base's workflow changes into the head.
  assert.equal(
    steps.find((step) => step.name === "Mint narrowly scoped merge token")?.with?.[
      "permission-workflows"
    ],
    "write"
  );
  assert.equal(steps.find((step) => step.name === "Merge the exact validated PR head")?.if,
    "${{ steps.eligibility.outputs.eligible == 'true' }}");
  const merge = config.jobs["automatic-squash-merge"]?.steps?.find(
    (step) => step.name === "Merge the exact validated PR head"
  );
  assert.ok(merge?.run, "the automatic merge step must be present");
  assert.match(merge.run, /gh api --method PUT "repos\/\$REPOSITORY\/pulls\/\$PR_NUMBER\/merge"/);
  assert.match(merge.run, /--arg sha "\$HEAD_SHA"/);
  assert.match(merge.run, /merge_method:"squash"/);
  assert.match(merge.run, /\.head\.sha == \$head and \.merge_commit_sha == \$merged/);
  assert.doesNotMatch(merge.run, /gh pr merge/);
  // Strict required checks need an up-to-date head: refresh instead of attempting a stale merge.
  assert.match(merge.run, /git\/ref\/heads\/\$encoded_stable/);
  assert.match(merge.run, /compare\/\$live_base\.\.\.\$HEAD_SHA/);
  assert.match(merge.run, /"\$live_base" != "\$BASE_SHA"/);
  assert.match(merge.run, /pulls\/\$PR_NUMBER\/update-branch/);
  assert.match(merge.run, /expected_head_sha="\$HEAD_SHA"/);
  assert.ok(
    merge.run.indexOf("update-branch") < merge.run.indexOf("pulls/$PR_NUMBER/merge"),
    "the ancestry refresh must precede the merge attempt"
  );
  assert.match(merge.run, /Base advanced during the merge attempt/);
});

test("retired development merge path is absent and the merge gate publishes after checks", async () => {
  const dispatch = await workflow("handle-pr-dispatch.yml");
  const steps = dispatch.jobs.govern?.steps ?? [];
  assert.equal(
    steps.some((step) => step.name === "Verify dev merge admission without write access"),
    false
  );
  assert.equal(dispatch.jobs["dev-merge"], undefined);
  const finalGateIndex = steps.findIndex((step) => step.name === "Finalize central merge gate");
  assert.ok(finalGateIndex >= 0);
  const finalGate = steps[finalGateIndex];
  assert.match(String(finalGate?.if), /always\(\)/);
  assert.doesNotMatch(String(finalGate?.env?.STATE), /dev_admission/);
  const status = steps.find((step) => step.name === "Update final gate");
  assert.ok(status);
  assert.match(
    String(status?.if),
    /steps\.ownership\.outputs\.current == 'true'/,
  );
  assert.match(
    String(status?.env?.PR_STATUS_NOTIFICATION_CONTEXT),
    /fongap-labs\/delta/,
  );
  assert.match(
    String(status?.env?.PR_STATUS_NOTIFICATION_CONTEXT),
    /target_is_default == 'true'/,
  );
  assert.equal(status?.env?.STATE, finalGate?.env?.STATE);
  assert.match(status?.run ?? "", /title-sha256=/);
  assert.equal(
    steps.some(
      (step) => step.name === "Finalize Delta notification governance status",
    ),
    false,
  );
});
test("legacy next notifications route only to next governance", async () => {
  const dispatch = await workflow("handle-pr-dispatch.yml");
  const route = dispatch.jobs["route-legacy"];
  assert.ok(route);
  assert.match(
    route.if ?? "",
    /target_branch == null && github.event.client_payload.head_sha == null/
  );
  assert.equal(dispatch.jobs.govern?.needs, "route-legacy");
  assert.match(dispatch.jobs.govern?.if ?? "", /wake_next == 'false'/);
  assert.match(dispatch.jobs["resolve-unfinished"]?.if ?? "", /result == 'failure'/);
  assert.equal(
    route.steps?.some((step) => (step.name ?? "").includes("development")),
    false
  );
  const wake = route.steps?.find((step) => step.name === "Wake central governance for next PR");
  assert.match(wake?.run ?? "", /run-pr-governance/);
  assert.doesNotMatch(wake?.run ?? "", /event_type:"run-intake"/);
});

test("auto merge uses the same admitted PR identity as governance during bridge migration", async () => {
  const dispatch = await workflow("handle-pr-dispatch.yml");
  const gate = dispatch.jobs.govern?.steps?.find((step) => step.name === "Validate PR request");
  const merge = dispatch.jobs["auto-merge"]?.steps?.find((step) => step.name === "Validate PR request");
  assert.ok(gate?.run && merge?.run);
  assert.deepEqual(merge.env, gate.env);
  assert.equal(merge.run, gate.run);
  assert.match(String(merge.env?.ROUTED_HEAD_SHA), /needs\.route-legacy\.outputs\.head_sha/);
  const execute = dispatch.jobs["auto-merge"]?.steps?.find(
    (step) => step.name === "Automatically merge CI-green PR"
  );
  assert.equal(execute?.env?.HEAD_SHA, "${{ steps.payload.outputs.head_sha }}");
  const dependency = await workflow("dependency-repair-dispatch.yml");
  const repair = dependency.jobs.finalize?.steps?.find(
    (step) => step.name === "Publish repair status and continue intake"
  );
  assert.match(repair?.run ?? "", /target_branch="\$\(jq -er \.base\.ref/);
  assert.match(repair?.run ?? "", /if \$event_type == "run-pr-governance" then \.client_payload\.target_branch = \$target_branch/);
});

test("production workflows install a trusted engine before engine-dependent scripts", async () => {
  const engineCallers: Array<[string, string, string]> = [
    ["deploy-source-script.yml", "prepare", "Validate deploy source"],
    ["release-app.yml", "prepare", "Validate release build request"],
    ["release-app.yml", "package", "Resolve release package source scope"],
    ["handle-pr-dispatch.yml", "auto-merge", "Automatically merge CI-green PR"],
    ["handle-release-dispatch.yml", "release", "Resolve release source API scope"],
    ["handle-release-dispatch.yml", "beta-release", "Resolve release source API scope"],
    ["cancel-pr-work.yml", "validate", "Resolve cancellation read scope"],
    ["task-source-dispatch.yml", "dispatch", "Resolve task source read scope"],
    ["handle-pr-dispatch.yml", "resolve-unfinished", "Resolve unfinished status scope"],
    ["handle-task-dispatch.yml", "publish", "Resolve publication target App scope"],
    ["release-tool.yml", "sync", "Resolve release source repositories"],
    ["apply-repository-settings.yml", "resolve-managed", "Resolve repository policy"],
    ["prune-stale-state.yml", "branches", "Resolve branch prune repository scope"],
    ["security-scan-dispatch.yml", "prepare", "Resolve security scan read scope"],
    ["security-scan-dispatch.yml", "publish", "Resolve SARIF target repository scope"],
    ["dependency-repair-dispatch.yml", "prepare", "Resolve dependency repair status scope"],
    ["dependency-repair-dispatch.yml", "publish", "Resolve dependency repair publish scope"],
    ["dependency-repair-dispatch.yml", "finalize", "Resolve final dependency repair status scope"],
    ["ci-follow-up.yml", "follow-up", "Resolve CI evidence repository scope"],
    ["audit-config-scope.yml", "propose-dependencies", "Resolve managed PR scope"],
    ["intake.yml", "main-ci", "Resolve PR repository scope"],
    ["intake.yml", "main-writes", "Resolve PR repository scope"],
    ["intake.yml", "task-sources", "Resolve task repository scope"],
    ["intake.yml", "task-schedules", "Resolve task repository scope"],
    ["intake.yml", "deploy-schedules", "Resolve deploy repository scope"],
    ["intake.yml", "security-scans", "Resolve PR repository scope"],
    [
      "apply-repository-settings.yml",
      "verify-ai-gateway",
      "Validate Audit-Code endpoint access",
    ],
    [
      "apply-repository-settings.yml",
      "apply-review-model",
      "Apply AI Review model with verified gateway access",
    ],
  ];
  for (const [workflowName, jobName, stepName] of engineCallers) {
    const parsed = await workflow(workflowName);
    const steps = parsed.jobs[jobName]?.steps ?? [];
    const caller = steps.findIndex((step) => step.name === stepName);
    assert.ok(caller >= 0, `${workflowName}#${jobName} must keep ${stepName}`);
    const setup = steps.findIndex(
      (step) =>
        step.uses === "./.github/actions/fetch-engine" ||
        step.uses === "./control/.github/actions/fetch-engine" ||
        step.run?.includes('cargo build --manifest-path "$GITHUB_WORKSPACE/rust-engine/Cargo.toml"')
    );
    assert.ok(
      setup >= 0 && setup < caller,
      `${workflowName}#${jobName} must install or build the Rust engine before ${stepName}`
    );
  }
});

test("engine-dependent steps never outrun their trusted engine condition", async () => {
  for (const name of await workflowNames()) {
    const parsed = await workflow(name);
    for (const [jobName, job] of Object.entries(parsed.jobs)) {
      const steps = job.steps ?? [];
      const users = steps
        .map((step, index) => ({ step, index }))
        .filter(({ step }) => /\baw-engine\b|\$ENGINE_PATH/.test(step.run ?? ""));
      if (users.length === 0) continue;
      const fetches = steps
        .map((step, index) => ({ step, index }))
        .filter(({ step }) => step.uses?.endsWith("/fetch-engine"));
      if (!fetches.length) continue;
      for (const user of users) {
        const fetch = fetches.length === 1 ? fetches[0] : fetches.find(({ step }) => {
          const output = step.with?.output;
          return typeof output === "string" && user.step.run?.includes(`$GITHUB_WORKSPACE/${output}"`);
        });
        assert.ok(fetch, `${name}#${jobName}: no trusted engine for ${user.step.name}`);
        const fetchCondition = (fetch.step.if ?? "").trim();
        const userCondition = (user.step.if ?? "").trim();
        assert.ok(
          fetch.index < user.index,
          `${name}#${jobName}: ${user.step.name} runs before the trusted engine is fetched`
        );
        // Accessing a non-null product or a named format implies a packaging object.
        const packagingOnly = fetchCondition === "${{ matrix.packaging != null }}" && (
          userCondition === "${{ matrix.packaging.product != null }}" ||
          userCondition === "${{ matrix.packaging.format == 'aab' }}" ||
          userCondition === "${{ matrix.packaging.format == 'appimage' || matrix.packaging.format == 'aab' }}"
        );
        assert.ok(
          fetchCondition === "" || fetchCondition === "always()" || fetchCondition === userCondition || packagingOnly,
          `${name}#${jobName}: ${user.step.name} (${userCondition || "success()"}) runs outside the trusted engine condition (${fetchCondition || "success()"})`
        );
      }
    }
  }
});

test("every Rust toolchain setup pins the repository toolchain", async () => {
  const toolchain = /^channel\s*=\s*"([^"]+)"/m.exec(
    await readFile("rust-engine/rust-toolchain.toml", "utf8")
  )?.[1];
  assert.ok(toolchain, "the repository must declare one Rust toolchain");
  const policy = JSON.parse(await readFile("policies/dependency-versions.json", "utf8")) as {
    catalog: Record<string, { version: string | null }>;
  };
  assert.equal(toolchain, policy.catalog["tool:rust"]?.version);
  for (const name of await workflowNames()) {
    const parsed = await workflow(name);
    for (const [jobName, job] of Object.entries(parsed.jobs)) {
      const steps = job.steps ?? [];
      for (const [index, step] of steps.entries()) {
        if (!step.uses?.startsWith("dtolnay/rust-toolchain")) continue;
        const resolved = step.with?.toolchain;
        // The distribution resolves the channel from rust-toolchain.toml itself.
        if (name === "engine-distribution.yml" && resolved === "${{ needs.fingerprint.outputs.toolchain_channel }}") {
          continue;
        }
        if (name === "release-app.yml") {
          assert.equal(resolved, "${{ needs.prepare.outputs.rust_version }}", `${name}#${jobName}`);
          continue;
        }
        assert.equal(resolved, "${{ steps.runtime.outputs.rust }}", `${name}#${jobName}`);
        const resolverIndex = steps.findIndex((candidate) => candidate.id === "runtime");
        assert.ok(resolverIndex >= 0 && resolverIndex < index, `${name}#${jobName}: runtime must resolve before Rust setup`);
      }
    }
  }
});

test("release builds verify and preserve the central toolchain snapshot", async () => {
  const parsed = await workflow("release-app.yml");
  const prepare = parsed.jobs.prepare;
  const build = parsed.jobs.build;
  assert.ok(prepare?.outputs?.toolchain_snapshot_json);
  assert.ok(prepare?.outputs?.toolchain_snapshot_sha256);
  const snapshotValidation = (build?.steps ?? []).find(
    (step) => step.name === "Validate central toolchain snapshot"
  );
  assert.ok(snapshotValidation?.run?.includes("SNAPSHOT_SHA256"));
  assert.ok(snapshotValidation?.run?.includes("central-toolchain-snapshot.json"));
  const snapshotArtifact = (build?.steps ?? []).find(
    (step) => step.name === "Upload central toolchain snapshot"
  );
  assert.equal(snapshotArtifact?.with?.["retention-days"], 90);
});

test("bash-style environment variables require an explicit bash shell", async () => {
  // A literal Linux or macOS runner defaults to bash. Any other runner may be Windows
  // (pwsh default), where $GITHUB_* / $RUNNER_* expand as empty PowerShell variables.
  const bashVariable = /\$\{?(?:GITHUB|RUNNER)_[A-Z0-9_]+/;
  for (const name of await workflowNames()) {
    const parsed = await workflow(name);
    for (const [jobName, job] of Object.entries(parsed.jobs)) {
      const runsOn = typeof job["runs-on"] === "string" ? job["runs-on"] : "";
      if (/^(ubuntu|macos)-/.test(runsOn)) continue;
      for (const step of job.steps ?? []) {
        if (step.run === undefined || step.shell === "bash") continue;
        assert.doesNotMatch(
          step.run,
          bashVariable,
          `${name}#${jobName} step "${step.name ?? "<unnamed>"}" uses a bash-style variable without shell: bash`
        );
      }
    }
  }
});

test("superseded PR heads are cancelled through their own Central CI group", async () => {
  const dispatch = await workflow("handle-pr-dispatch.yml");
  const cancel = dispatch.jobs["cancel-superseded"];
  assert.ok(cancel, "the superseded cancellation job must exist");
  assert.equal(
    cancel.concurrency?.group,
    "central-ci-${{ github.event.client_payload.repository }}-${{ matrix.head }}-${{ needs.govern.outputs.target_branch }}"
  );
  assert.equal(cancel.concurrency?.["cancel-in-progress"], true);
  assert.deepEqual(cancel.permissions, {});
  const discover = dispatch.jobs.govern?.steps?.find(
    (step) => step.name === "Discover superseded PR heads"
  );
  assert.ok(discover, "governance must discover superseded heads");
  assert.equal(discover["continue-on-error"], true);
  assert.match(String(discover.env?.HEAD_SHA), /steps\.resolved\.outputs\.head_sha/);
  assert.match(String(discover.env?.AW_CONTROL_TOKEN), /steps\.app_read\.outputs\.token/);
});

test("manual previews only read existing evidence and cannot publish or deploy", async () => {
  for (const name of ["release-app.yml", "deploy-source-script.yml"]) {
    const parsed = await workflow(name);
    const jobs = parsed.jobs;
    const isRelease = name === "release-app.yml";
    const steps = jobs.prepare?.steps ?? [];
    const source = steps.find((step) => step.id === "manual_source");
    assert.equal(source?.if, isRelease ? undefined : "github.event_name == 'workflow_dispatch'");
    assert.equal(source?.env?.SOURCE_INPUT, "${{ inputs.source_repository }}");
    const scope = steps.find((step) => step.env?.TARGET_REPOSITORY);
    assert.equal(scope?.env?.TARGET_REPOSITORY, isRelease
      ? "${{ steps.manual_source.outputs.repository }}"
      : "${{ github.event.client_payload.source_repository || steps.manual_source.outputs.repository }}");
    const validator = steps.find((step) => step.id === (jobs.build ? "request" : "source"));
    assert.equal(validator?.if, undefined);
    assert.equal(validator?.env?.AW_VALIDATION_ONLY, isRelease
      ? "${{ inputs.validation_only }}"
      : "${{ github.event_name == 'workflow_dispatch' && inputs.validation_only }}");
    for (const step of steps) {
      if (Object.values(step.with ?? {}).includes("write") ||
          /scripts\/(intake-main-ci|audit-main-writes)\.ts/.test(step.run ?? "")) {
        assert.ok(step.if?.endsWith(isRelease
          ? "&& !inputs.validation_only"
          : "&& !(github.event_name == 'workflow_dispatch' && inputs.validation_only)"), step.name);
      }
    }
    if (isRelease) {
      assert.deepEqual(Object.keys(parsed.on ?? {}), ["workflow_dispatch"]);
      assert.match(jobs.prepare?.if ?? "", /github\.event\.sender\.type == 'User'/);
      assert.equal(jobs.build?.if, "${{ !inputs.validation_only }}");
      for (const id of ["verify", "attest", "package"]) {
        assert.ok(jobs[id]?.needs?.includes("build"));
        assert.equal(jobs[id]?.if, undefined);
      }
    } else {
      assert.match(jobs.deploy?.if ?? "", /validation_only == 'false'/);
      assert.match(jobs.record_production_deployment?.if ?? "", /needs.deploy.result == 'success'/);
    }
  }
});

test("workflow display names use a uniform prefix and 4-6 neutral words", async () => {
  const prefixes = ["\u624b\u52a8", "\u81ea\u52a8", "\u590d\u7528"];
  const productNames = /delta|ai-gateway|mcp-hub|app-source|internal-vault|dsh|\u7f51\u5173/i;
  for (const name of await workflowNames()) {
    const parsed = await workflow(name);
    const display = parsed.name ?? "";
    const match = new RegExp(`^(${prefixes.join("|")}) \\u00b7 (.+)$`).exec(display);
    assert.ok(match, `${name}: missing or unsupported prefix in '${display}'`);
    const words = match?.[2]?.match(/[\u4e00-\u9fff]|[A-Za-z][A-Za-z0-9._-]*/g) ?? [];
    assert.ok(words.length >= 4 && words.length <= 6, `${name}: '${display}' has ${words.length} words`);
    assert.doesNotMatch(display, productNames, `${name}: display name must stay product-neutral`);
    const on = (Object.entries(parsed).find(([key]) => key === "on" || key === "true")?.[1] ??
      {}) as Record<string, unknown>;
    const triggers = Object.keys(on);
    const isReusable = triggers.length === 1 && triggers[0] === "workflow_call";
    assert.equal(match?.[1] === "\u590d\u7528", isReusable, `${name}: reusable prefix and workflow_call trigger must agree`);
  }
});

test("workflow_run triggers reference existing workflow display names", async () => {
  const parsed = await Promise.all(
    (await workflowNames()).map(async (name) => [name, await workflow(name)] as const)
  );
  const displayNames = new Set(parsed.map(([, value]) => value.name));
  for (const [name, value] of parsed) {
    const on = (Object.entries(value).find(([key]) => key === "on" || key === "true")?.[1] ??
      {}) as Record<string, { workflows?: string[] } | undefined>;
    for (const referenced of on.workflow_run?.workflows ?? []) {
      assert.ok(displayNames.has(referenced), `${name}: unknown workflow_run trigger '${referenced}'`);
    }
  }
});
