import assert from "node:assert/strict";
import { readReviewedDshPatchSet } from "../scripts/dsh-candidate-scope.ts";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  artifactName,
  candidatePullIsConsumable,
  candidateVerifierBase,
  candidateComparisonIsCurrent,
  candidateDispatchIsCurrent,
  canRefreshFailedPreparation,
  failedRuntimeRefreshEvidence,
  missingWindowsRuntimeReport,
  expectedDigests,
  expectedRunName,
  preparedCandidateFiles,
  trustedRunMatches,
  validationStages,
} from "../scripts/dsh-upstream-report-consumer.ts";
import type { DshCandidateRecord } from "../scripts/state-ledger.ts";

const candidate: DshCandidateRecord = {
  candidate_key: `dsh-${"a".repeat(64)}`,
  target_repository: "fongap-labs/delta",
  target_branch: "custom",
  upstream_repository: "deepseek-ai/deepseek-harness",
  version: "0.3.0-rc.4",
  tag: "dsh-v0.3.0-rc.4",
  commit_sha: "b".repeat(40),
  status: "PR_OPEN",
  first_seen_at: "2026-12-23T12:00:00.000Z",
  updated_at: "2026-12-23T12:00:00.000Z",
  pr_number: 27,
  reason: null,
  rejected_at: null,
};

const baseSha = "c".repeat(40);
const headSha = "d".repeat(40);
const verifierSha = "e".repeat(40);
const runName = expectedRunName(candidate, "L1", 27, baseSha, headSha);

test("run and artifact identities include candidate, tier, PR base, and PR head", () => {
  assert.equal(
    runName,
    `DSH 0.3.0-rc.4 L1 PR #27 base-${baseSha} head-${headSha}`,
  );
  assert.equal(artifactName(27, headSha, "L1"), `dsh-validation-27-${headSha}-L1`);
});

test("validation stages require ordered L1, L2, and L3 reports bound to the candidate PR", () => {
  const stages = validationStages(candidate, 27, baseSha, headSha);
  assert.deepEqual(stages.map((stage) => stage.tier), ["L1", "L2", "L3"]);
  for (const stage of stages) {
    assert.equal(
      stage.expectedName,
      `DSH 0.3.0-rc.4 ${stage.tier} PR #27 base-${baseSha} head-${headSha}`,
    );
    assert.equal(
      stage.expectedArtifact,
      `dsh-validation-27-${headSha}-${stage.tier}`,
    );
  }
});

test("only the exact trusted custom workflow run matches the candidate identity", () => {
  const run = {
    repository: { full_name: "fongap-labs/delta" },
    workflow_id: 11,
    event: "workflow_dispatch",
    head_branch: "custom",
    head_sha: verifierSha,
    path: ".github/workflows/dsh-upstream-validation.yml@refs/heads/custom",
    name: runName,
    display_title: runName,
    id: 991,
    run_attempt: 1,
  };
  assert.equal(trustedRunMatches(run, runName, "fongap-labs/delta", "custom"), true);
  assert.equal(
    trustedRunMatches({ ...run, display_title: `${runName} stale` }, runName, "fongap-labs/delta", "custom"),
    false,
  );
  assert.equal(
    trustedRunMatches({ ...run, head_branch: "main" }, runName, "fongap-labs/delta", "custom"),
    false,
  );
});

test("candidate PR consumption accepts open drafts and merged snapshots with the exact target identity", () => {
  const pull = (overrides: Record<string, unknown> = {}) => ({
    number: 27,
    state: "open",
    merged: false,
    draft: true,
    base: { ref: "custom", sha: baseSha, repo: { full_name: "fongap-labs/delta" } },
    head: { sha: headSha, repo: { full_name: "fongap-labs/delta" } },
    ...overrides,
  });
  assert.equal(candidatePullIsConsumable(pull(), 27, "fongap-labs/delta", "custom"), true);
  assert.equal(
    candidatePullIsConsumable(pull({ state: "closed", merged: true }), 27, "fongap-labs/delta", "custom"),
    true,
  );
  assert.equal(
    candidatePullIsConsumable(pull({ state: "closed", merged: false }), 27, "fongap-labs/delta", "custom"),
    false,
  );
  assert.equal(candidatePullIsConsumable(pull({ number: 28 }), 27, "fongap-labs/delta", "custom"), false);
  assert.equal(
    candidatePullIsConsumable(
      pull({ base: { ref: "main", sha: baseSha, repo: { full_name: "fongap-labs/delta" } } }),
      27,
      "fongap-labs/delta",
      "custom",
    ),
    false,
  );
});

test("policy, verifier, and environment digests match the trusted report formulas", () => {
  const inputs = {
    baselineLock: "base lock\n",
    candidateLock: "candidate lock\n",
    reviewedSurface: "surface\n",
    capabilityDecisions: "decisions\n",
    dshPatchRules: "patch rules\n",
    verifier: "verifier\n",
    upstreamSurfaceAudit: "surface audit\n",
    capabilityDecisionAudit: "decision audit\n",
    dshRuleEvaluator: "rule evaluator\n",
    dshPatchPlanner: "patch planner\n",
    dshPatchApplier: "patch applier\n",
    candidatePreparation: "candidate preparation\n",
    dshRuleTests: "rule tests\n",
    nodeVersion: "26.13.1\n",
  };
  const digest = (value: string) => `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
  const result = expectedDigests(inputs);
  assert.equal(
    result.policy,
    digest(JSON.stringify({
      baselineLock: inputs.baselineLock,
      candidateLock: inputs.candidateLock,
      reviewedSurface: inputs.reviewedSurface,
      capabilityDecisions: inputs.capabilityDecisions,
      dshPatchRules: inputs.dshPatchRules,
    })),
  );
  assert.equal(
    result.tests,
    digest(JSON.stringify({
      verifier: inputs.verifier,
      upstreamSurfaceAudit: inputs.upstreamSurfaceAudit,
      capabilityDecisionAudit: inputs.capabilityDecisionAudit,
      dshRuleEvaluator: inputs.dshRuleEvaluator,
      dshPatchPlanner: inputs.dshPatchPlanner,
      dshPatchApplier: inputs.dshPatchApplier,
      candidatePreparation: inputs.candidatePreparation,
      dshRuleTests: inputs.dshRuleTests,
    })),
  );
  assert.equal(
    result.environment,
    digest(JSON.stringify({ platform: "linux", arch: "x64", node: "v26.13.1" })),
  );
  assert.throws(() => expectedDigests({ ...inputs, nodeVersion: "unknown" }), /Node version/u);
  assert.notEqual(expectedDigests({ ...inputs, dshPatchRules: "changed" }).policy, result.policy);
  for (const key of ["dshRuleEvaluator", "dshPatchPlanner", "dshPatchApplier", "candidatePreparation", "dshRuleTests"] as const) {
    const changed = expectedDigests({ ...inputs, [key]: inputs[key] + "changed" });
    assert.notEqual(changed.tests, result.tests, key);
    assert.equal(changed.policy, result.policy);
  }
  assert.throws(() => expectedDigests({ ...inputs, dshPatchRules: "" }), /digest inputs/i);
});

test("trusted preparation appends only version-bound inputs and never changes policy", async () => {
  const oldVersion = "0.3.0-rc.3";
  const oldCommit = "a".repeat(40);
  const oldDigest = "sha256:" + "a".repeat(64);
  const newDigest = "sha256:" + "b".repeat(64);
  const baseLock = JSON.stringify({engine:{version:oldVersion,ref:`dsh-v${oldVersion}`,commit:oldCommit,repository:"upstream"},source:{mode:"fixed-commit",tarball_integrity:oldDigest},excluded:["privacy"]});
  const next = JSON.parse(baseLock);
  next.engine.version = candidate.version; next.engine.ref = candidate.tag;
  next.engine.commit = candidate.commit_sha; next.source.tarball_integrity = newDigest;
  const candidateLock = JSON.stringify(next);
  const input = {package_manifest_sha256:oldDigest,install_tree_sha256:newDigest};
  const baseInputs = JSON.stringify({[oldDigest]:input});
  const baseDecisions = JSON.stringify({upstreamTag:`dsh-v${oldVersion}`,decisions:{private:{decision:"REJECT",reason:"privacy"}}});
  const prefix = `engine/dsh-patches/${candidate.version}/`;
  const patch = JSON.stringify({version:candidate.version,patch_id:"one",target:"@deepseek-ai/dsh-base",order:1});
  const files = {
    "engine/runtime-inputs.json": JSON.stringify({[oldDigest]:input,[newDigest]:input}),
    "engine/upstream-decisions.json": JSON.stringify({...JSON.parse(baseDecisions),upstreamTag:candidate.tag}),
    [`engine/dsh-dependencies/${candidate.version}/package-lock.json`]:JSON.stringify({name:"@deepseek-ai/dsh",version:candidate.version,lockfileVersion:3,packages:{"":{version:candidate.version}}}),
    [prefix+"manifest.json"]:JSON.stringify({schema_version:1,version:candidate.version,engine:candidate.tag,rebased_from:oldVersion,patches:[{file:"one.json",sha256:createHash("sha256").update(patch).digest("hex"),target_version:candidate.version,patch_id:"one",target:"@deepseek-ai/dsh-base",order:1}]}),
    [prefix+"one.json"]:patch,
  };
  const identity = {base:baseSha,head:headSha,version:candidate.version,commit:candidate.commit_sha,runId:11,attempt:1};
  const report = {schema_version:1,status:"PASS",base_sha:baseSha,head_sha:headSha,version:candidate.version,commit_sha:candidate.commit_sha,run_id:"11",run_attempt:1,files};
  const validate = (overrides: Record<string,unknown> = {}, lock = candidateLock) =>
    preparedCandidateFiles({...report,...overrides},identity,baseLock,lock,baseInputs,baseDecisions);
  assert.deepEqual(validate(), files);
  assert.throws(()=>validate({head_sha:"e".repeat(40)}),/identity/);
  assert.throws(()=>validate({run_attempt:2}),/identity/);
  assert.throws(()=>validate({status:"FAIL"}),/identity/);
  assert.throws(()=>validate({files:{...files,"scripts/delta-verify.mjs":"forged"}}),/scope/);
  assert.throws(()=>validate({files:{...files,"engine/lock.json":candidateLock}}),/prepared data/);
  assert.throws(()=>validate({files:{...files,[prefix+"one.json"]:patch+" "}}),/digest/);
  assert.throws(()=>validate({files:{...files,[prefix+"unlisted.json"]:patch}}),/unlisted/);
  assert.throws(()=>validate({files:{...files,"engine/runtime-inputs.json":JSON.stringify({[newDigest]:input})}}),/historical/);
  assert.throws(()=>validate({files:{...files,"engine/upstream-decisions.json":JSON.stringify({upstreamTag:candidate.tag,decisions:{private:{decision:"KEEP"}}})}}),/capability/);
  assert.throws(()=>validate({},JSON.stringify({...next,excluded:[]})),/policy/);
  const manifest=JSON.parse(files[prefix+"manifest.json"]!);
  manifest.reviewed_source={baseline_commit:oldCommit,candidate_commit:candidate.commit_sha,
    artifact_digest:newDigest,source_diff_sha256:"sha256:"+"c".repeat(64)};
  const reviewedFiles:Record<string,string>={[prefix+"manifest.json"]:JSON.stringify(manifest),[prefix+"one.json"]:patch};
  const trusted=await readReviewedDshPatchSet(baseLock,candidateLock,async path=>reviewedFiles[path]??null);
  assert.deepEqual(trusted,reviewedFiles);
  const reviewedReport={...report,files:{...files,...reviewedFiles}};
  const changes=preparedCandidateFiles(reviewedReport,identity,baseLock,candidateLock,baseInputs,baseDecisions,trusted);
  assert.equal(Object.keys(changes).length,3);
  assert.ok(!Object.keys(changes).some(path=>path.startsWith(prefix)));
  assert.throws(()=>preparedCandidateFiles({...reviewedReport,files:{...reviewedReport.files,[prefix+"one.json"]:patch+" "}},identity,baseLock,candidateLock,baseInputs,baseDecisions,trusted),/changed a reviewed/);
  assert.throws(()=>preparedCandidateFiles({...reviewedReport,files:{...reviewedReport.files,[prefix+"unlisted.json"]:patch}},identity,baseLock,candidateLock,baseInputs,baseDecisions,trusted),/unexpected/);
  await assert.rejects(readReviewedDshPatchSet(baseLock,candidateLock,async path=>path===prefix+"one.json"?patch+" ":reviewedFiles[path]??null),/digest mismatch/);
  await assert.rejects(readReviewedDshPatchSet(baseLock,JSON.stringify({...next,engine:{...next.engine,commit:"e".repeat(40)}}),async path=>reviewedFiles[path]??null),/identity mismatch/);
  assert.equal(await readReviewedDshPatchSet(baseLock,candidateLock,async()=>null),null);

});

test("only a real failed lock-only preparation can resume on an advanced base", () => {
  const oldBase="1".repeat(40);
  const compare={status:"diverged",merge_base_commit:{sha:oldBase},files:[{filename:"engine/lock.json",status:"modified"}]};
  const name=expectedRunName(candidate,"PREPARE",27,oldBase,headSha);
  const run={repository:{full_name:candidate.target_repository},workflow_id:11,event:"workflow_dispatch",
    head_branch:candidate.target_branch,head_sha:oldBase,path:".github/workflows/dsh-upstream-validation.yml",
    name,display_title:name,id:991,run_attempt:1,run_number:4,status:"completed",conclusion:"failure"};
  const check=(c=candidate,comp=compare,runs:unknown[]=[run])=>canRefreshFailedPreparation(c,comp,runs,candidate.target_repository,candidate.target_branch,27,baseSha,headSha);
  assert.equal(check(),oldBase);
  assert.equal(check({...candidate,status:"REVIEW_REQUIRED",reason:"REVIEW_REQUIRED: PREPARATION_FAILED_OR_BASE_CHANGED"}),oldBase);
  assert.equal(check({...candidate,status:"REVIEW_REQUIRED",reason:"UPSTREAM_TAG_MOVED"}),null);
  assert.equal(check({...candidate,status:"VALIDATING"}),null);
  assert.equal(check(candidate,{...compare,files:[...compare.files,{filename:"engine/validation/dsh-candidate-prepare.mjs",status:"modified"}]}),null);
  assert.equal(check(candidate,{...compare,status:"ahead"}),null);
  assert.equal(check(candidate,compare,[{...run,head_sha:baseSha}]),null);
  assert.equal(check(candidate,compare,[{...run,conclusion:"success"}]),null);
  assert.equal(check(candidate,compare,[run,{...run,run_number:5,status:"in_progress",conclusion:null}]),null);
});

test("prepared candidates with identical data scope still require the exact protected ancestor", () => {
  const oldBase="96c7c156f28c212ead2d6834d2fe8f4551dcea7b";
  const liveBase="559a063929f17d8981c5c8f88a678efc748a083a";
  const candidateFiles=[
    {filename:"engine/dsh-dependencies/0.4.0-rc.2/package-lock.json",status:"added"},
    {filename:"engine/lock.json",status:"modified"},
    {filename:"engine/runtime-inputs.json",status:"modified"},
    {filename:"engine/upstream-decisions.json",status:"modified"},
  ];
  const stale={status:"diverged",ahead_by:5,behind_by:1,merge_base_commit:{sha:oldBase},files:candidateFiles};
  const current={status:"ahead",ahead_by:6,behind_by:0,merge_base_commit:{sha:liveBase},files:candidateFiles};
  assert.equal(candidateComparisonIsCurrent(stale,liveBase),false);
  assert.equal(candidateComparisonIsCurrent(current,liveBase),true);
  assert.equal(candidateComparisonIsCurrent({...current,merge_base_commit:{sha:oldBase}},liveBase),false);
  assert.equal(candidateComparisonIsCurrent({...current,behind_by:1},liveBase),false);
  assert.equal(candidateComparisonIsCurrent({...current,ahead_by:0},liveBase),false);
  assert.equal(candidateComparisonIsCurrent({},liveBase),false);
});
test("dispatch checks live PR and protected ref after planning, including a ready candidate", () => {
  const branch="automation/dsh-upgrade-0.3.0-rc.4-bbbbbbbbbbbb";
  const repo={full_name:candidate.target_repository};
  const pull={number:27,state:"open",draft:false,base:{ref:candidate.target_branch,sha:baseSha,repo},head:{ref:branch,sha:headSha,repo}};
  const check=(p:unknown=pull,ref:unknown={sha:baseSha})=>candidateDispatchIsCurrent(p,ref,candidate,27,baseSha,headSha);
  assert.equal(check(),true);
  assert.equal(check({...pull,draft:true}),true);
  assert.equal(check({...pull,state:"closed",merged:true}),false);
  assert.equal(check({...pull,head:{...pull.head,sha:verifierSha}}),false);
  assert.equal(check({...pull,head:{...pull.head,ref:"unrelated"}}),false);
  assert.equal(check(pull,{sha:verifierSha}),false);
  assert.equal(check({...pull,base:{...pull.base,ref:"wrong"}}),false);
});
test("an open draft reads the live protected base despite cached PR base metadata", () => {
  const stale="1".repeat(40), fresh="2".repeat(40);
  const draft={state:"open",draft:true,base:{sha:stale}};
  assert.equal(candidateVerifierBase(draft,{sha:fresh}),fresh);
  assert.equal(candidateVerifierBase({...draft,draft:false},{sha:fresh}),stale);
  assert.equal(candidateVerifierBase({...draft,state:"closed"},{sha:fresh}),stale);
  assert.throws(()=>candidateVerifierBase(draft,{sha:"invalid"}),/invalid base SHA/);
});

test("a failed prepared L2 candidate may refresh only its exact immutable prior scope", () => {
  const oldBase="1".repeat(40);
  const comparison={status:"diverged",merge_base_commit:{sha:oldBase},files:[
    {filename:"engine/lock.json",status:"modified"},
    {filename:"engine/runtime-inputs.json",status:"modified"},
  ]};
  const name=expectedRunName(candidate,"L2",27,oldBase,headSha);
  const run={repository:{full_name:candidate.target_repository},workflow_id:11,event:"workflow_dispatch",
    head_branch:candidate.target_branch,head_sha:oldBase,path:".github/workflows/dsh-upstream-validation.yml",
    name,display_title:name,id:991,run_attempt:1,run_number:4,status:"completed",conclusion:"failure",
    created_at:"2026-12-23T12:00:00Z"};
  const now=Date.parse("2026-12-23T14:00:00Z");
  const check=(c=candidate,comp=comparison,runs:unknown[]=[run])=>failedRuntimeRefreshEvidence(c,comp,runs,candidate.target_repository,candidate.target_branch,27,baseSha,headSha,now);
  assert.deepEqual(check(),{oldBase,runId:991});
  assert.deepEqual(check({...candidate,status:"REVIEW_REQUIRED",reason:"REVIEW_REQUIRED: REPORT_ARTIFACT_MISSING"}),{oldBase,runId:991});
  assert.equal(check({...candidate,status:"REVIEW_REQUIRED",reason:"UPSTREAM_TAG_MOVED"}),null);
  assert.equal(check({...candidate,status:"VALIDATED"}),null);
  assert.equal(check(candidate,{...comparison,status:"ahead"}),null);
  assert.equal(check(candidate,comparison,[{...run,head_sha:baseSha}]),null);
  assert.equal(check(candidate,comparison,[{...run,conclusion:"success"}]),null);
  assert.equal(check(candidate,comparison,[run,{...run,run_number:5,status:"in_progress",conclusion:null}]),null);
  assert.equal(check(candidate,comparison,[{...run,created_at:"2026-12-01T00:00:00Z"}]),null);
  const job=(name:string,conclusion:string,steps:unknown[]=[])=>({name,run_id:991,status:"completed",conclusion,steps});
  const linux=job("Validate DSH 0.3.0-rc.4 L2","success");
  const windows=job("Real native Windows acceptance","failure",[
    {name:"Run real product acceptance",conclusion:"failure"},
    {name:"Preserve Windows acceptance report",conclusion:"failure"},
  ]);
  assert.equal(missingWindowsRuntimeReport({jobs:[linux,windows]},991,candidate.version),true);
  assert.equal(missingWindowsRuntimeReport({jobs:[{...linux,conclusion:"failure"},windows]},991,candidate.version),false);
  assert.equal(missingWindowsRuntimeReport({jobs:[linux,{...windows,run_id:992}]},991,candidate.version),false);
  assert.equal(missingWindowsRuntimeReport({jobs:[linux,{...windows,steps:[{name:"Preserve Windows acceptance report",conclusion:"success"}]}]},991,candidate.version),false);
});
