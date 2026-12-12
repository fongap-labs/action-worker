import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isPrivateCiCompletionWake } from "../scripts/dispatch-central-ci.ts";

const workflow = readFileSync(".github/workflows/central-ci-dispatch.yml", "utf8");
const sandbox = readFileSync(".github/workflows/central-ci-sandbox.yml", "utf8");
const dispatcher = readFileSync("scripts/dispatch-central-ci.ts", "utf8");

test("Central CI never cancels an active test for the same head SHA", () => {
  assert.match(
    workflow,
    /group: central-ci-\$\{\{ github\.event\.client_payload\.repository \}\}-\$\{\{ github\.event\.client_payload\.head_sha \}\}/
  );
  assert.match(workflow, /cancel-in-progress: false/);
  assert.doesNotMatch(workflow, /cancel-in-progress: true/);
});

test("central CI classifies failed logs before publishing a signed retry marker", () => {
  const finalize = workflow.slice(
    workflow.indexOf("  finalize:"),
    workflow.indexOf("  prepare-failure:")
  );
  assert.match(finalize, /Classify failed CI evidence/);
  assert.match(finalize, /CI_FAILURE_TARGET_REPOSITORY/);
  assert.match(finalize, /CI_FAILURE_SOURCE_SHA/);
  assert.match(finalize, /CI_FAILURE_REPAIR_OPERATION/);
  assert.match(finalize, /run: node scripts\/diagnose-ci-failure\.ts/);
  assert.match(finalize, /continue-on-error: true/);
  assert.match(finalize, /Publish target status[\s\S]*?if: always\(\)/);
  assert.match(finalize, /actions: read/);
});

test("main CI reuses successful evidence before heavy jobs", () => {
  assert.match(workflow, /should-run-central-ci\.ts/);
  assert.match(workflow, /"CI Evidence"/);
  assert.doesNotMatch(workflow, /ci-evidence/);
  assert.match(
    workflow,
    /should_run: \$\{\{ steps\.ref_facts\.outputs\.should_run \|\| steps\.queue_facts\.outputs\.should_run \|\| 'true' \}\}/
  );
  assert.match(
    workflow,
    /Central CI \/ Linux[\s\S]*?needs\.security\.outputs\.run_linux == 'true'[\s\S]*?needs\.prepare\.outputs\.should_run != 'false'/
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

test("fast source screening and security gates must pass before platform CI starts", () => {
  const security = workflow.slice(
    workflow.indexOf("  security:"),
    workflow.indexOf("\n  windows:")
  );
  assert.match(security, /- name: Resolve trusted CI execution plan/);
  assert.match(
    security,
    /AW_SHARED_CHANGE_SET_OUTPUT: \$\{\{ runner\.temp \}\}\/action-worker-change-set\.json/
  );
  assert.match(
    security,
    /FORCE_FULL_VALIDATION: \$\{\{ needs\.prepare\.outputs\.controller_dev \}\}/
  );
  assert.match(security, /node scripts\/central-ci-plan\.ts/);
  assert.match(security, /- name: Fast source syntax screen/);
  assert.ok(
    security.indexOf("Resolve trusted CI execution plan") <
      security.indexOf("Fast source syntax screen")
  );
  assert.match(security, /node scripts\/fast-screen-target\.ts/);
  assert.ok(
    security.indexOf("Resolve trusted CI execution plan") <
      security.indexOf("Fast source syntax screen")
  );
  assert.match(security, /- name: Scan the change for secrets/);
  assert.match(security, /- name: Enforce central engineering ownership/);
  assert.match(security, /- name: Check dependency lockfile integrity/);
  for (const job of ["linux", "windows"]) {
    const start = workflow.indexOf(`  ${job}:\n`);
    const end = workflow.indexOf(job === "linux" ? "\n  security:" : "\n  finalize:", start);
    assert.match(workflow.slice(start, end), /needs: \[prepare, security\]/);
  }
});

test("Linux CI fans out over the shards resolved from the trusted manifest", () => {
  assert.match(workflow, /linux_shards: \$\{\{ steps\.capabilities\.outputs\.linux_shards \}\}/);
  assert.match(
    workflow,
    /Central CI \/ Linux \(\$\{\{ matrix\.shard \}\}\)[\s\S]*?fail-fast: true[\s\S]*?shard: \$\{\{ fromJSON\(needs\.prepare\.outputs\.linux_shards \|\| '\["all"\]'\) \}\}/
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
  assert.match(workflow, /if node scripts\/ci-required-jobs\.ts "\$LINUX_RESULT"/);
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
  assert.ok(finalize.includes("FULL_CI_REQUIRED: ${{ needs.security.outputs.full_ci_required }}"));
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

test("same-SHA CI events reuse active reservations and the bounded failure budget", () => {
  assert.match(dispatcher, /hasActiveCiEvidenceReservation\(/);
  assert.match(dispatcher, /hasUnresolvedCiEvidenceFailure\(/);
  assert.match(dispatcher, /hasStaleCiEvidenceFailure\(/);
  assert.match(dispatcher, /older control revision/);
  assert.match(dispatcher, /decideCiFailureRetry\(/);
  assert.match(dispatcher, /failure is not eligible for another run/);
});

test("stale branch refs fail closed before central CI execution", () => {
  assert.match(
    workflow,
    /if \[ "\$REQUESTED_HEAD_SHA" != "\$default_sha" \]; then\s+echo "::error::Central CI request is stale; default branch has moved\." >&2\s+exit 75\s+fi/
  );
});

test("CI follow-ups are dispatched independently when Windows is skipped", () => {
  const windows = workflow.slice(
    workflow.indexOf("\n  windows:\n"),
    workflow.indexOf("  finalize:")
  );
  assert.match(
    windows,
    /needs\.security\.outputs\.run_windows == 'true'/,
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

test("a pull request CI that fails in prepare still publishes a CI Evidence verdict", () => {
  const job = workflow.slice(workflow.indexOf("  prepare-failure:"), workflow.length);
  assert.match(
    job,
    /if: always\(\) && needs\.prepare\.result == 'failure' && \(github\.event\.action == 'run-central-ci' \|\| github\.event\.action == 'run-central-ci-ref' \|\| github\.event\.action == 'run-central-ci-merge-group'\)/
  );
  assert.match(job, /permissions: \{\}/);
  assert.match(job, /\[ "\$current_head" != "\$REQUESTED_HEAD_SHA" \]/);
  assert.match(job, /if \[ "\$PR_NUMBER" = "0" \]; then/);
  assert.match(job, /default_branch=.*gh api/);
  assert.match(job, /permission-contents: read/);
  assert.match(
    job,
    /steps\.prepare_publish\.outputs\.published == 'true' && needs\.prepare\.outputs\.pr_number != '0'/
  );
  assert.match(job, /write-commit-status\.ts "\$REPOSITORY" "\$REQUESTED_HEAD_SHA" failure/);
  assert.match(job, /"CI Evidence"/);
  assert.doesNotMatch(job, /central-ci\.sh/);
});

test("a pull request is tested at a pinned merge SHA, not at a mutable merge ref", () => {
  const checkoutTemplate =
    "ref: ${{ inputs.pr_number != '0' && inputs.merge_sha || inputs.head_sha }}";
  assert.equal(sandbox.split(checkoutTemplate).length, 5);
  assert.doesNotMatch(sandbox, /format\('refs\/pull\/\{0\}\/merge'/);
  assert.doesNotMatch(sandbox, /ref: \$\{\{ inputs\.head_sha \}\}/);
  assert.match(workflow, /merge_sha: \$\{\{ steps\.merge_ref\.outputs\.merge_sha/);
  assert.equal(
    workflow.split("merge_sha: ${{ needs.prepare.outputs.merge_sha }}").length,
    4,
    "Linux, Windows and controller dev receive the same prepared merge commit"
  );
  assert.match(sandbox, /node aw\/scripts\/verify-ci-checkout\.ts/);
  assert.doesNotMatch(
    sandbox,
    /run: node aw\/scripts\/verify-ci-checkout\.ts[^\n]*\$\{\{ inputs\./
  );

  const security = workflow.slice(
    workflow.indexOf("  security:\n"),
    workflow.indexOf("\n  windows:\n")
  );
  assert.match(security, /ref: \$\{\{ needs\.prepare\.outputs\.head_sha \}\}/);
});

test("main CI transfers intake's short lease to the active Central CI run before expensive jobs", () => {
  const prepareSection = workflow.slice(
    workflow.indexOf("  prepare:\n"),
    workflow.indexOf("\n  linux:\n")
  );
  assert.match(prepareSection, /Attach Main CI lease to active Central CI run/);
  assert.match(
    prepareSection,
    /if: github\.event\.action == 'run-central-ci-ref' && steps\.ref_facts\.outputs\.should_run == 'true'/
  );
  assert.match(
    prepareSection,
    /AW_STATUS_API_TOKEN: \$\{\{ steps\.api_scope\.outputs\.is_control_repository == 'true' && github\.token \|\| steps\.app_read\.outputs\.token \}\}/
  );
  assert.match(prepareSection, /write-commit-status\.ts "\$REPOSITORY" "\$HEAD_SHA"/);
  assert.match(prepareSection, /"CI Evidence"/);
  assert.match(prepareSection, /"\$RUN_URL"/);
  assert.match(prepareSection, /AW_STATUS_KEYRING: \$\{\{ secrets\.AW_STATUS_KEYRING \}\}/);
  assert.doesNotMatch(prepareSection, /AW_STATUS_API_TOKEN \|\|/);
});

test("synthetic PR merge ref lag is retried but a changed PR head still fails closed", () => {
  const pinStep = workflow.slice(
    workflow.indexOf("- name: Pin PR merge snapshot"),
    workflow.indexOf("- name: Validate requested revision")
  );
  assert.match(pinStep, /for attempt in 1 2 3 4 5 6/);
  assert.match(pinStep, /sleep 3/);
  assert.match(pinStep, /PR target branch or head changed while preparing the CI snapshot/);
  assert.match(pinStep, /PR target branch changed during CI snapshot retry/);
  assert.match(pinStep, /merge snapshot remains stale after six attempts/);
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
  assert.ok(workflow.includes("BASE_SHA: ${{ needs.prepare.outputs.diff_base_sha }}"));
  assert.ok(workflow.includes("SCAN_BASE_SHA: ${{ needs.prepare.outputs.diff_base_sha }}"));
  assert.ok(workflow.includes("SCAN_HEAD_SHA: ${{ needs.prepare.outputs.head_sha }}"));
  assert.ok(sandbox.includes("PINNED_BASE_SHA: ${{ inputs.base_sha }}"));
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

test("main CI rejects a changed PR direction before pinning or publishing evidence", () => {
  assert.match(workflow, /"\$default_branch" != "main"/);
  assert.match(workflow, /"\$base_ref" != "\$TARGET_BRANCH"/);
  assert.match(workflow, /"\$head_ref" == "dev"/);
  assert.match(workflow, /Mint CI verdict target read token/);
  assert.match(workflow, /PR direction or head changed; no verdict/);
  assert.match(workflow, /PR direction changed; no failure verdict/);
  assert.match(
    workflow,
    /if: success\(\) && needs\.prepare\.outputs\.merge_group_ref == '' && steps\.ci_publish\.outputs\.published == 'true'/
  );
});

test("CI verdict receives the immutable PR snapshot for signed scope receipts", () => {
  const finalize = workflow.slice(
    workflow.indexOf("  finalize:"),
    workflow.indexOf("  prepare-failure:")
  );
  assert.ok(finalize.includes("AW_CI_SCOPE_BRANCH: ${{ needs.prepare.outputs.target_branch }}"));
  assert.ok(finalize.includes("AW_CI_SCOPE_PR_NUMBER: ${{ needs.prepare.outputs.pr_number }}"));
  assert.ok(finalize.includes("AW_CI_SCOPE_BASE_SHA: ${{ needs.prepare.outputs.base_sha }}"));
  assert.ok(finalize.includes("AW_CI_SCOPE_MERGE_SHA: ${{ needs.prepare.outputs.merge_sha }}"));
});

test("PR CI reuse, wait and final merge require the current signed snapshot", () => {
  const wait = readFileSync("scripts/wait-ci-evidence.ts", "utf8");
  const merge = readFileSync("scripts/auto-merge-pr.ts", "utf8");
  assert.match(dispatcher, /expectedPrScope &&/);
  assert.match(dispatcher, /readCurrentPrCiScope\(/);
  assert.match(wait, /expectedPrScope,/);
  assert.match(wait, /CI merge snapshot changed during verification/);
  assert.match(merge, /await assertCurrentMergeCiScope\(/);
  assert.match(merge, /originalStatusDescription\(status\) !== prCiScopeDescription\(scope\)/);
});

test("private dev CI requires native evidence and preserves branch continuation", () => {
  assert.ok(workflow.includes('run: node scripts/validate-pr-payload.ts "$PAYLOAD" --central-ci'));
  assert.ok(workflow.includes("Require source-owned private development CI"));
  assert.ok(workflow.includes('test "$NATIVE_PRIVATE" = "true"'));
  assert.ok(workflow.includes("CI control revision changed before snapshot pinning"));
  assert.ok(workflow.includes('expected_control_sha="$merge_head_sha"'));
  assert.ok(workflow.includes('expected_control_sha="$merge_base_sha"'));
  assert.ok(workflow.includes('[[ "$CI_CONTROL_REF" != "$expected_control_sha" ]]'));
  assert.ok(
    workflow.indexOf("- name: Resolve CI capabilities") >
      workflow.indexOf("- name: Pin PR merge snapshot")
  );
  assert.doesNotMatch(workflow, /outputs\.control_ref \|\| 'main'/);
  assert.match(workflow, /context="Dev CI Evidence"/);
  for (const name of [
    "Dispatch asynchronous CI follow-ups",
    "Send CI follow-up event",
    "Resume PR governance after failed CI",
    "Resume PR governance after CI prepare failure",
  ]) {
    const step = workflow.slice(workflow.indexOf(`- name: ${name}`));
    const condition = step.split("\n").slice(0, 3).join("\n");
    assert.ok(condition.includes("target_branch == 'main'"));
    assert.ok(condition.includes("target_branch == 'dev'"));
  }
});

test("controller dev reuses full self CI, without secrets or a second merge writer", () => {
  const start = workflow.indexOf("  controller-dev-ci:");
  const end = workflow.indexOf("  linux:", start);
  const job = workflow.slice(start, end);
  assert.match(job, /uses: \.\/\.github\/workflows\/validate-ci\.yml/);
  assert.match(job, /dev_merge_sha: \$\{\{ needs\.prepare\.outputs\.merge_sha \}\}/);
  assert.doesNotMatch(job, /secrets:|permission-contents: write/);
  assert.match(workflow, /CONTROLLER_DEV_RESULT:/);
  const finalize = workflow.slice(
    workflow.indexOf("  finalize:"),
    workflow.indexOf("  prepare-failure:")
  );
  assert.ok(finalize.includes("CONTROLLER_DEV: ${{ needs.prepare.outputs.controller_dev }}"));
  assert.match(finalize, /if \[\[ "\$CONTROLLER_DEV" == "true" \]\]/);
  assert.match(workflow, /LINUX_RESULT="\$CONTROLLER_DEV_RESULT"/);
  const self = readFileSync(".github/workflows/validate-ci.yml", "utf8");
  assert.match(self, /workflow_call:/);
  assert.ok(self.includes("!inputs.dev_merge_sha && github.event_name == 'pull_request'"));
  assert.ok(self.includes("startsWith(github.workflow_ref"));
  assert.ok(self.includes(".github/workflows/validate-ci.yml@refs/pull/"));
  assert.match(self, /Require private inventory validation before controller contract changes/);
});

test("private CI completion wake bypasses only the active reservation, not evidence verification", () => {
  assert.equal(isPrivateCiCompletionWake("private-ci-completed-123-45-67890-1"), true);
  assert.equal(isPrivateCiCompletionWake("private-ci-completed-123-45-67890-0"), false);
  assert.equal(isPrivateCiCompletionWake("pr-123-45"), false);
  assert.ok(
    dispatcher.includes("const privateCiCompletionWake = isPrivateCiCompletionWake(requestId)")
  );
  assert.ok(dispatcher.includes("!privateCiCompletionWake"));
  assert.ok(dispatcher.includes("hasActiveCiEvidenceReservation"));
  assert.ok(dispatcher.includes("hasUnresolvedCiEvidenceFailure"));
  assert.ok(dispatcher.includes("hasVerifiedCiEvidence"));
});
