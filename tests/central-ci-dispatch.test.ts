import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workflow = readFileSync(".github/workflows/central-ci-dispatch.yml", "utf8");
const sandbox = readFileSync(".github/workflows/central-ci-sandbox.yml", "utf8");

test("PR preflight refreshes a stable head missing the current base even when GitHub reports it mergeable", () => {
  const governance = readFileSync(".github/workflows/handle-pr-dispatch.yml", "utf8");
  const preflight = governance.slice(
    governance.indexOf("- name: Check PR mergeability before expensive CI"),
    governance.indexOf("- name: Mint PR branch refresh token")
  );
  assert.match(preflight, /pr-merge-preflight[\s\S]*git\/ref\/heads\/\$ref_path/);
  assert.match(preflight, /compare\/\$live_base_sha\.\.\.\$HEAD_SHA/);
  assert.doesNotMatch(preflight, /compare\/\$BASE_SHA\.\.\.\$HEAD_SHA/);
  assert.match(preflight, /behind\|diverged\) echo 'needs_refresh=true'/);
  assert.match(preflight, /\.head\.sha == \$head[\s\S]*\.base\.sha == \$base/);
  assert.match(preflight, /\.draft == false and \.head\.repo\.full_name == \$repo/);
});

test("Central CI never cancels an active test for the same head SHA", () => {
  assert.match(
    workflow,
    /group: central-ci-\$\{\{ github\.event\.client_payload\.repository \}\}-\$\{\{ github\.event\.client_payload\.base_sha \|\| github\.event\.client_payload\.merge_group_base_sha \|\| github\.event\.client_payload\.head_sha \}\}-\$\{\{ github\.event\.client_payload\.head_sha \}\}/
  );
  assert.match(workflow, /cancel-in-progress: false/);
  assert.doesNotMatch(workflow, /cancel-in-progress: true/);
});

test("branch ref CI requires an explicit governed target branch", () => {
  assert.match(
    workflow,
    /REQUESTED_BRANCH: \$\{\{ github\.event\.client_payload\.target_branch \}\}/
  );
  assert.doesNotMatch(workflow, /outputs\.DEFAULT_BRANCH/);
  assert.doesNotMatch(workflow, /outputs\.STABLE_BRANCH/);
  assert.match(workflow, /Branch CI requires an explicit target_branch/);
});

test("central CI classifies failed logs before publishing a signed retry marker", () => {
  const finalize = workflow.slice(
    workflow.indexOf("  finalize:"),
    workflow.indexOf("  prepare-failure:")
  );
  assert.match(finalize, /Classify failed CI evidence/);
  assert.match(finalize, /needs\.prepare\.outputs\.branch_role != 'unmanaged'/);
  assert.doesNotMatch(
    finalize,
    /Classify failed CI evidence\n\s+if: >-\n\s+always\(\) && needs\.prepare\.outputs\.target_branch == needs\.prepare\.outputs\.default_branch/
  );
  assert.match(finalize, /CI_FAILURE_TARGET_REPOSITORY/);
  assert.match(finalize, /CI_FAILURE_SOURCE_SHA/);
  assert.match(finalize, /CI_FAILURE_REPAIR_OPERATION/);
  assert.match(finalize, /aw-engine" diagnose-ci-failure/);
  assert.match(finalize, /continue-on-error: true/);
  assert.match(finalize, /Publish target status[\s\S]*?if: always\(\)/);
  assert.match(finalize, /actions: read/);
});

test("Central CI skips expensive jobs when current evidence can be reused", () => {
  assert.match(
    workflow,
    /should_run: \$\{\{ steps\.central_dedupe\.outputs\.should_run == 'false'/
  );
  assert.match(
    workflow,
    /Central CI \/ Linux[\s\S]*?needs\.prepare\.outputs\.run_linux == 'true'[\s\S]*?needs\.prepare\.outputs\.should_run != 'false'/
  );
  assert.match(
    workflow,
    /Central CI \/ Security[\s\S]*?if: needs\.prepare\.outputs\.should_run != 'false'/
  );
  assert.match(
    workflow,
    /Publish Central CI[\s\S]*?needs\.prepare\.outputs\.should_run != 'false'/
  );
});

test("platform CI starts after planning while security remains mandatory for publication", () => {
  const prepare = workflow.slice(workflow.indexOf("  prepare:\n"), workflow.indexOf("\n  linux:"));
  const security = workflow.slice(
    workflow.indexOf("  security:"),
    workflow.indexOf("\n  windows:")
  );
  assert.match(prepare, /- name: Resolve trusted CI execution plan/);
  assert.match(prepare, /run_linux: \$\{\{ steps\.execution_plan\.outputs\.run_linux \}\}/);
  assert.match(prepare, /full_ci_required: \$\{\{ steps\.execution_plan\.outputs\.full_ci_required \}\}/);
  assert.doesNotMatch(security, /controller_dev/);
  assert.match(prepare, /central-ci-plan/);
  assert.match(security, /- name: Fast source syntax screen/);
  assert.match(security, /node scripts\/fast-screen-target\.ts/);
  assert.match(security, /- name: Scan the change for secrets/);
  assert.match(security, /- name: Check dependency lockfile integrity/);
  for (const job of ["linux", "windows"]) {
    const start = workflow.indexOf(`  ${job}:\n`);
    const end = workflow.indexOf(job === "linux" ? "\n  security:" : "\n  finalize:", start);
    assert.match(workflow.slice(start, end), /needs: prepare/);
  }
  const finalize = workflow.slice(workflow.indexOf("  finalize:"), workflow.indexOf("  prepare-failure:"));
  assert.match(finalize, /- security/);
  assert.match(finalize, /SECURITY_RESULT: \$\{\{ needs\.security\.result \}\}/);
});

test("Linux CI fans out over the shards resolved from the trusted manifest", () => {
  assert.match(workflow, /linux_shards: \$\{\{ steps\.capabilities\.outputs\.linux_shards \}\}/);
  assert.match(
    workflow,
    /Central CI \/ Linux \(\$\{\{ matrix\.shard \}\}\)[\s\S]*?fail-fast: false[\s\S]*?shard: \$\{\{ fromJSON\(needs\.prepare\.outputs\.linux_shards \|\| '\["all"\]'\) \}\}/
  );
  assert.match(workflow, /shard: \$\{\{ matrix\.shard \}\}/);
  assert.match(sandbox, /CENTRAL_CI_SHARD: \$\{\{ inputs\.shard \}\}/);
});

test("an unsharded project keeps the exact target argument through the trusted CI wrapper", () => {
  assert.match(sandbox, /script_args=\("\$GITHUB_WORKSPACE\/target"\)/);
  assert.match(
    sandbox,
    /if \[ "\$CENTRAL_CI_SHARD" != "all" \]; then\n\s+script_args\+=\("\$CENTRAL_CI_SHARD"\)/
  );
  assert.match(sandbox, /source "\$script" "\$@"/);
  assert.match(sandbox, /bash "\$wrapper" "\$script" "\$\{script_args\[@\]\}" >"\$log" 2>&1/);
  assert.match(sandbox, /trap record_failure ERR/);
  assert.match(sandbox, /trap record_failure EXIT/);
  assert.doesNotMatch(sandbox, /BASH_ENV=/);
});

test("finalization waits for every Linux shard", () => {
  assert.match(workflow, /LINUX_RESULT: \$\{\{ needs\.linux\.result \}\}/);
  const finalize = workflow.slice(
    workflow.indexOf("  finalize:"),
    workflow.indexOf("  prepare-failure:")
  );
  assert.match(finalize, /HAS_WINDOWS: \$\{\{ needs\.prepare\.outputs\.has_windows \}\}/);
  assert.match(
    finalize,
    /ci-required-jobs "\$LINUX_RESULT" "\$SECURITY_RESULT" "\$WINDOWS_RESULT" "\$HAS_WINDOWS" "\$FULL_CI_REQUIRED"/
  );
  assert.ok(finalize.includes("FULL_CI_REQUIRED: ${{ needs.prepare.outputs.full_ci_required }}"));
});

test("the final verdict fetches the trusted engine regardless of the event shape", () => {
  const finalize = workflow.slice(
    workflow.indexOf("  finalize:"),
    workflow.indexOf("  prepare-failure:")
  );
  const fetchStep = finalize.slice(
    finalize.indexOf("- name: Fetch trusted engine"),
    finalize.indexOf("- name: Resolve status publication scope")
  );
  assert.match(fetchStep, /if: always\(\)/);
  assert.doesNotMatch(fetchStep, /needs\.prepare\.outputs\./);
});

test("an unavailable trusted engine is an error verdict, not a CI failure", () => {
  const finalize = workflow.slice(
    workflow.indexOf("  finalize:"),
    workflow.indexOf("  prepare-failure:")
  );
  assert.match(finalize, /verdict_status=0/);
  assert.match(finalize, /verdict_status=\$\?/);
  assert.match(finalize, /verdict_status=127/);
  assert.match(finalize, /elif \[\[ "\$verdict_status" -ne 75 \]\]; then\s*state=error/);
  assert.match(finalize, /Central CI verdict unavailable \(engine exit \$verdict_status\)/);
  assert.match(finalize, /\n          state=failure\n/);
});

test("both platform sandboxes receive the validated target branch", () => {
  const start = workflow.indexOf("  linux:\n");
  const end = workflow.indexOf("\n  security:", start);
  assert.match(
    workflow.slice(start, end),
    /target_branch: \$\{\{ needs\.prepare\.outputs\.target_branch \}\}/
  );
  assert.equal(
    (sandbox.match(/CENTRAL_CI_TARGET_BRANCH: \$\{\{ inputs\.target_branch \}\}/g) ?? []).length,
    2
  );
});

test("fast-only change plans are published and validated by the final gate", () => {
  const finalize = workflow.slice(
    workflow.indexOf("  finalize:"),
    workflow.indexOf("  prepare-failure:")
  );
  assert.ok(finalize.includes("FULL_CI_REQUIRED: ${{ needs.prepare.outputs.full_ci_required }}"));
  assert.ok(finalize.includes('"$HAS_WINDOWS" "$FULL_CI_REQUIRED"'));
  assert.ok(finalize.includes('description="Central CI passed (fast-only)"'));
});

test("jobs that execute change code reference no central credential", () => {
  assert.deepEqual(
    [...new Set(sandbox.match(/secrets\.[A-Za-z_]+/g))],
    ["secrets.app_private_key"]
  );
  assert.match(sandbox, /private-key: \$\{\{ secrets\.app_private_key \}\}/);
  assert.match(sandbox, /token: \$\{\{ steps\.private_read\.outputs\.token \}\}/);
  assert.match(sandbox, /token: \$\{\{ github\.token \}\}/);
  assert.doesNotMatch(sandbox, /secrets\.app_private_key \|\| github\.token/);
  assert.match(sandbox, /repositories: \$\{\{ inputs\.repository_name \}\}/);
  assert.match(sandbox, /permission-contents: read/);
  assert.match(sandbox, /workflow_call:/);
  const privateOnlyToken =
    "app_private_key: ${{ needs.prepare.outputs.is_private == 'true' && secrets.AW_APP_PRIVATE_KEY || '' }}";
  for (const job of ["linux", "windows"]) {
    const start = workflow.indexOf(`\n  ${job}:\n`);
    assert.notEqual(start, -1, `missing ${job} job`);
    const next = workflow.slice(start + 1).search(/\n {2}[a-z]+:\n/);
    const body = workflow.slice(start, next === -1 ? undefined : start + 1 + next);
    assert.match(body, /uses: \.\/\.github\/workflows\/central-ci-sandbox\.yml/);
    assert.ok(
      body.includes(privateOnlyToken),
      `${job} must pass the token only for private targets`
    );
    assert.doesNotMatch(body, /\n\s+steps:/);
  }
});

test("central CI re-checks PR trust before resolving what to execute", () => {
  assert.match(
    workflow,
    /- name: Enforce PR trust\n\s+if: github\.event\.action == 'run-central-ci'[\s\S]*?node scripts\/pr-trust\.ts "\$REPOSITORY" "\$PR_NUMBER" "\$EXPECTED_HEAD_SHA"[\s\S]*?- name: Resolve PR CI control/
  );
});

test("CI follow-ups are dispatched independently when Windows is skipped", () => {
  const windows = workflow.slice(
    workflow.indexOf("\n  windows:\n"),
    workflow.indexOf("  finalize:")
  );
  assert.match(
    windows,
    /needs\.prepare\.outputs\.run_windows == 'true'/,
    "the execution plan controls Windows scheduling"
  );
  assert.match(
    windows,
    /has_windows == 'true'/,
    "the trusted manifest still controls Windows capability"
  );
  const finalize = workflow.slice(
    workflow.indexOf("  finalize:"),
    workflow.indexOf("  prepare-failure:")
  );
  assert.match(finalize, /Dispatch asynchronous CI follow-ups/);
  assert.match(finalize, /run-ci-follow-up/);
  assert.match(finalize, /if: success\(\)/);
});

test("a pull request CI that fails in prepare still publishes a failure verdict", () => {
  const job = workflow.slice(workflow.indexOf("  prepare-failure:"), workflow.length);
  assert.match(
    job,
    /if: always\(\) && needs\.prepare\.result == 'failure' && \(github\.event\.action == 'run-central-ci' \|\| github\.event\.action == 'run-central-ci-ref' \|\| github\.event\.action == 'run-central-ci-merge-group'\)/
  );
  assert.match(job, /permissions: \{\}/);
  assert.match(job, /\[ "\$current_head" != "\$REQUESTED_HEAD_SHA" \]/);
  assert.match(job, /if \[ "\$PR_NUMBER" = "0" \]; then/);
  assert.match(job, /encoded_branch=.*TARGET_BRANCH/);
  assert.doesNotMatch(job, /default_branch=/);
  assert.match(job, /permission-contents: read/);
  assert.match(
    job,
    /steps\.prepare_publish\.outputs\.published == 'true' && needs\.prepare\.outputs\.pr_number != '0'/
  );
  assert.match(job, /write-commit-status\.ts "\$REPOSITORY" "\$REQUESTED_HEAD_SHA" failure/);
  assert.match(job, /ci_evidence/);
  assert.doesNotMatch(job, /central-ci\.sh/);
});

test("a pull request is tested at a pinned merge SHA, not at a mutable merge ref", () => {
  const checkoutTemplate =
    "ref: ${{ inputs.pr_number != '0' && (steps.identities.outputs[inputs.merge_sha] || inputs.merge_sha) || (steps.identities.outputs[inputs.head_sha] || inputs.head_sha) }}";
  assert.equal(sandbox.split(checkoutTemplate).length, 5);
  assert.doesNotMatch(sandbox, /format\('refs\/pull\/\{0\}\/merge'/);
  assert.doesNotMatch(sandbox, /ref: \$\{\{ inputs\.head_sha \}\}/);
  assert.match(workflow, /merge_sha: \$\{\{ steps\.merge_ref\.outputs\.merge_sha/);
  assert.equal(
    workflow.split("merge_sha: ${{ needs.prepare.outputs.merge_sha }}").length,
    3,
    "Linux and Windows receive the same prepared merge commit"
  );
  assert.match(sandbox, /node aw-runtime\/scripts\/verify-ci-checkout\.ts/);
  assert.match(sandbox, /node aw-security\/scripts\/verify-ci-checkout\.ts/);
  assert.doesNotMatch(
    sandbox,
    /run: node aw\/scripts\/verify-ci-checkout\.ts[^\n]*\$\{\{ inputs\./
  );

  const security = workflow.slice(
    workflow.indexOf("  security:\n"),
    workflow.indexOf("\n  windows:\n")
  );
  assert.ok(security.includes("ref: ${{ steps.identities.outputs[needs.prepare.outputs.head_sha] || needs.prepare.outputs.head_sha }}"));
});

test("branch CI transfers intake's short lease to the active Central CI run", () => {
  const prepareSection = workflow.slice(
    workflow.indexOf("  prepare:\n"),
    workflow.indexOf("\n  linux:\n")
  );
  assert.match(prepareSection, /Attach branch CI lease to active Central CI run/);
  assert.match(
    prepareSection,
    /if: steps\.central_dedupe\.outputs\.should_run == 'true' && \(github\.event\.action == 'run-central-ci-ref' \|\| \(github\.event\.action == 'run-central-ci' && github\.event\.client_payload\.pr_number == 0\)\) && steps\.ref_facts\.outputs\.should_run == 'true'/
  );
  assert.match(
    prepareSection,
    /AW_STATUS_API_TOKEN: \$\{\{ steps\.api_scope\.outputs\.is_control_repository == 'true' && github\.token \|\| steps\.app_read\.outputs\.token \}\}/
  );
  assert.match(prepareSection, /write-commit-status\.ts "\$REPOSITORY" "\$HEAD_SHA"/);
  assert.match(prepareSection, /ci_evidence/);
  assert.match(prepareSection, /"\$RUN_URL"/);
  assert.match(prepareSection, /AW_STATUS_KEYRING: \$\{\{ secrets\.AW_STATUS_KEYRING \}\}/);
  assert.doesNotMatch(prepareSection, /AW_STATUS_API_TOKEN \|\|/);
});

test("synthetic PR merge ref lag is retried but a changed PR head still fails closed", () => {
  const pinStep = workflow.slice(
    workflow.indexOf("- name: Pin PR merge snapshot"),
    workflow.indexOf("- name: Validate requested revision")
  );
  assert.match(pinStep, /snapshot_delays=\(3 3 5 5 10 10 15 15 20\)/);
  assert.match(pinStep, /attempts=\$\(\(\$\{#snapshot_delays\[@\]\} \+ 1\)\)/);
  assert.match(pinStep, /sleep "\$delay"/);
  assert.match(pinStep, /PR target branch or head changed while preparing the CI snapshot/);
  assert.match(pinStep, /PR target branch changed during CI snapshot retry/);
  assert.match(pinStep, /compare\/\$current_base_sha\.\.\.\$EXPECTED_HEAD_SHA/);
  assert.match(pinStep, /PR head does not contain the current target branch/);
  assert.ok(pinStep.indexOf("PR head does not contain") < pinStep.indexOf('sleep "$delay"'));
  assert.match(pinStep, /merge snapshot remains stale after \$attempts attempts/);
  assert.match(pinStep, /exit 75/);
  assert.ok(
    pinStep.indexOf('echo "merge_sha=$merge_sha"') > pinStep.indexOf("merge snapshot remains stale")
  );
});

test("PR diff base and pinned merge base remain separate", () => {
  const pinnedBase =
    "base_sha: ${{ steps.merge_ref.outputs.base_sha || steps.facts.outputs.base_sha || steps.ref_facts.outputs.base_sha || steps.queue_facts.outputs.base_sha }}";
  const reviewedBase =
    "diff_base_sha: ${{ steps.facts.outputs.base_sha || steps.ref_facts.outputs.base_sha || steps.queue_facts.outputs.base_sha }}";
  assert.ok(workflow.includes(pinnedBase));
  assert.ok(workflow.includes(reviewedBase));
  const pinStep = workflow.slice(
    workflow.indexOf("- name: Pin PR merge snapshot"),
    workflow.indexOf("- name: Validate requested revision")
  );
  assert.ok(pinStep.includes("branches/$encoded_base_ref"));
  assert.ok(pinStep.includes("git/commits/$merge_sha"));
  assert.ok(pinStep.includes(".parents[0].sha"));
  assert.ok(pinStep.includes(".parents[1].sha"));
  assert.ok(pinStep.includes('"$merge_base_sha" != "$current_base_sha"'));
  assert.ok(pinStep.includes('"$merge_head_sha" != "$EXPECTED_HEAD_SHA"'));
  assert.ok(pinStep.includes('echo "base_sha=$merge_base_sha"'));
  assert.ok(workflow.includes("diff_base_sha: ${{ needs.prepare.outputs.diff_base_sha }}"));
  assert.ok(workflow.includes("BASE_SHA: ${{ steps.identities.outputs[needs.prepare.outputs.diff_base_sha] || needs.prepare.outputs.diff_base_sha }}"));
  assert.ok(workflow.includes("SCAN_BASE_SHA: ${{ steps.identities.outputs[needs.prepare.outputs.diff_base_sha] || needs.prepare.outputs.diff_base_sha }}"));
  assert.ok(workflow.includes("SCAN_HEAD_SHA: ${{ steps.identities.outputs[needs.prepare.outputs.head_sha] || needs.prepare.outputs.head_sha }}"));
  assert.ok(sandbox.includes("PINNED_BASE_SHA: ${{ steps.identities.outputs[inputs.base_sha] || inputs.base_sha }}"));
});

test("central CI downstream jobs reconstruct masked repository from validated API scope", () => {
  const downstream = workflow.slice(workflow.indexOf("  native-private-pilot:"));
  assert.doesNotMatch(downstream, /needs\.prepare\.outputs\.repository(?!_name)/);
  const validatedRepo =
    "format('{0}/{1}', needs.prepare.outputs.owner, needs.prepare.outputs.repository_name)";
  assert.ok(downstream.includes(validatedRepo));
  assert.ok(workflow.includes("owner: ${{ steps.api_scope.outputs.owner }}"));
  assert.ok(workflow.includes("repository_name: ${{ steps.api_scope.outputs.repository_name }}"));
});

test("CI verdict receives the immutable PR snapshot for signed scope receipts", () => {
  const finalize = workflow.slice(
    workflow.indexOf("  finalize:"),
    workflow.indexOf("  prepare-failure:")
  );
  assert.ok(finalize.includes("AW_CI_SCOPE_BRANCH: ${{ needs.prepare.outputs.target_branch }}"));
  assert.ok(finalize.includes("AW_CI_SCOPE_PR_NUMBER: ${{ needs.prepare.outputs.pr_number }}"));
  assert.ok(finalize.includes("AW_CI_SCOPE_BASE_SHA: ${{ steps.identities.outputs[needs.prepare.outputs.base_sha] || needs.prepare.outputs.base_sha }}"));
  assert.ok(finalize.includes("AW_CI_SCOPE_MERGE_SHA: ${{ steps.identities.outputs[needs.prepare.outputs.merge_sha] || needs.prepare.outputs.merge_sha }}"));
});

test("PR CI reuse and final merge require the current signed snapshot", () => {
  const merge = readFileSync("scripts/auto-merge-pr.ts", "utf8");
  assert.match(merge, /await assertCurrentMergeCiScope\(/);
  assert.match(merge, /originalStatusDescription\(status\) !== prCiScopeDescription\(scope\)/);
});

test("private managed CI requires native evidence and resumes managed pull requests", () => {
  assert.ok(
    workflow.includes('aw-engine" validate-pr-payload "$PAYLOAD" --central-ci')
  );
  assert.equal(workflow.includes("Require source-owned private development CI"), false);
  assert.ok(workflow.includes("Require public Beta CI"));
  assert.ok(workflow.includes("CI control revision advanced from"));
  assert.ok(workflow.includes('expected_control_sha="$merge_head_sha"'));
  assert.ok(workflow.includes('expected_control_sha="$merge_base_sha"'));
  assert.ok(workflow.includes('[[ "$CI_CONTROL_REF" != "$expected_control_sha" ]]'));
  assert.ok(workflow.includes('echo "control_ref=$expected_control_sha"'));
  assert.ok(
    workflow.includes(
      "control_ref: ${{ steps.merge_ref.outputs.control_ref || steps.ci_control.outputs.control_ref"
    )
  );
  assert.ok(
    workflow.includes(
      "CONTROL_REF: ${{ steps.merge_ref.outputs.control_ref || steps.ci_control.outputs.control_ref"
    )
  );
  assert.equal(workflow.includes("CI control revision changed before snapshot pinning"), false);
  assert.ok(
    workflow.indexOf("- name: Resolve CI capabilities") >
      workflow.indexOf("- name: Pin PR merge snapshot")
  );
  assert.doesNotMatch(workflow, /outputs\.control_ref \|\| 'main'/);
  assert.match(workflow, /context=ci_evidence/);
  for (const name of [
    "Dispatch asynchronous CI follow-ups",
    "Send CI follow-up event",
    "Resume PR governance after failed CI",
    "Resume PR governance after CI prepare failure",
  ]) {
    const step = workflow.slice(workflow.indexOf(`- name: ${name}`));
    const condition = step.split("\n").slice(0, 3).join("\n");
    assert.ok(condition.includes("branch_role != 'unmanaged'"));
  }
});

test("retired controller dev path is absent while self PR merge pins the live PR snapshot", () => {
  assert.equal(workflow.includes("controller-dev-ci"), false);
  assert.equal(workflow.includes("controller_dev"), false);
  const self = readFileSync(".github/workflows/validate-ci.yml", "utf8");
  assert.doesNotMatch(self, /dev_merge_sha/);
  assert.doesNotMatch(self, /workflow_call:/);
  assert.ok(self.includes("github.event_name == 'pull_request'"));
  assert.ok(self.includes("github.event.pull_request.head.sha"));
  assert.ok(self.includes(".head.sha == $head and .base.sha == $base"));
  assert.doesNotMatch(self, /Require private inventory validation before controller contract changes/);
});



test("branch policy resolves non-runnable pushes before branch-specific gate lookup", () => {
  const resolver = workflow.indexOf("id: ref_facts");
  const dedupe = workflow.indexOf("id: central_dedupe");
  assert.ok(resolver >= 0 && resolver < dedupe);
  const step = workflow.slice(dedupe, workflow.indexOf("run: node scripts/central-ci-dedupe.ts"));
  assert.match(step, /if: steps\.ref_facts\.outputs\.should_run != 'false' && steps\.queue_facts\.outputs\.should_run != 'false' && \(/);
  assert.match(step, /github\.event\.action == 'run-central-ci-merge-group'/);
  assert.match(step, /github\.event\.action == 'run-central-ci'/);
  assert.match(step, /github\.event\.action == 'run-central-ci-ref'/);
  assert.match(workflow, /Validate requested branch base revision\n +if: steps\.ref_facts\.outputs\.should_run != 'false' && /);
  assert.match(workflow, /should_run: .*steps\.ref_facts\.outputs\.should_run == 'false' && 'false'/);
});

test("runtime governance stays current when a target pins an older project test pack", () => {
  const linux = sandbox.slice(sandbox.indexOf("  linux:"), sandbox.indexOf("  windows:"));
  const windows = sandbox.slice(sandbox.indexOf("  windows:"));
  assert.match(linux, /git worktree add --detach --quiet ..\/aw-runtime "\$GITHUB_SHA"/);
  assert.match(linux, /node aw-runtime\/scripts\/prepare-test-pack\.ts/);
  assert.match(linux, /node "\$GITHUB_WORKSPACE\/aw-runtime\/scripts\/execute-linux-ci\.ts"[\s\S]*?"\$CENTRAL_CI_SHARD" "\$CENTRAL_CI_AW_ROOT"/);
  assert.doesNotMatch(linux, /node "\$CENTRAL_CI_AW_ROOT\/scripts\/execute-linux-ci\.ts"/);
  assert.match(linux, /node "\$GITHUB_WORKSPACE\/aw-runtime\/scripts\/delta-clean-root\.ts"/);
  assert.match(linux, /"\$CENTRAL_CI_AW_ROOT\/tests\/packs\/delta\/desktop-build-ci\.sh"/);
  assert.match(linux, /"\$CENTRAL_CI_AW_ROOT\/tests\/run-pack\.mjs"/);
  assert.match(windows, /node aw-security\/scripts\/prepare-test-pack\.ts/);
  assert.match(windows, /aw-security\/scripts\/resolve-ci-capabilities\.ts/);
});


test("native and intake queue delivery use the same verified scope after live resolution", () => {
  const dedupe = workflow.slice(workflow.indexOf("- name: Deduplicate central CI task"), workflow.indexOf("- name: Validate requested branch base revision"));
  assert.match(dedupe, /QUEUE_REF:.*run-central-ci-merge-group.*head_ref/);
  assert.match(dedupe, /steps\.queue_facts\.outputs\.should_run != 'false'/);
  assert.ok(workflow.indexOf("- name: Resolve the queued combined commit for CI") < workflow.indexOf("- name: Deduplicate central CI task"));
  assert.match(dedupe, /node scripts\/central-ci-dedupe\.ts/);
});
