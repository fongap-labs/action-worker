import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createEmptyLedger, validateDshPromotionReceipt, type DshCandidateRecord } from "../scripts/state-ledger.ts";
import { matchingPromotionReceipt, promotionPolicyDigest, assertCurrentDshTag } from "../scripts/dsh-promotion-gate.ts";
const sha = (char:string)=>char.repeat(40);
const digest = (value:string)=>"sha256:"+createHash("sha256").update(value).digest("hex");
const base=sha("a"),head=sha("b"),commit=sha("c");
const lock=(version:string, source:string, artifact:string)=>JSON.stringify({schema_version:1,engine:{repository:"https://github.com/deepseek-ai/deepseek-harness",ref:"dsh-v"+version,version,commit:source},source:{mode:"fixed-commit",tarball_integrity:"sha256:"+artifact.repeat(64)}})+"\n";
const baseLock=lock("0.3.0-rc.5",sha("d"),"d");
const candidateLock=lock("0.4.0-rc.1",commit,"e");
const policyDigest=promotionPolicyDigest();
const receipt={base_sha:base,head_sha:head,head_tree:sha("f"),base_lock_digest:digest(baseLock),candidate_lock_digest:digest(candidateLock),policy_digest:policyDigest,run_ids:[1,2,3] as [number,number,number]};
const record: DshCandidateRecord={candidate_key:"dsh-"+"a".repeat(64),target_repository:"fongap-labs/delta",target_branch:"main",upstream_repository:"deepseek-ai/deepseek-harness",tag:"dsh-v0.4.0-rc.1",version:"0.4.0-rc.1",commit_sha:commit,status:"VALIDATED",first_seen_at:"2026-12-27T00:00:00Z",updated_at:"2026-12-27T00:00:00Z",pr_number:12,reason:null,rejected_at:null,promotion_receipt:receipt};
const make = () => {
  const doc=createEmptyLedger("dsh-upstream","2026-12-27T00:00:00Z");
  doc.dsh_upstream.candidates[record.candidate_key]={...record};
  doc.dsh_upstream.observed_tags["a".repeat(64)]={tag_key:"a".repeat(64),target_repository:record.target_repository,target_branch:record.target_branch,upstream_repository:record.upstream_repository,tag:record.tag,original_commit_sha:commit,current_commit_sha:commit,first_seen_at:record.first_seen_at,moved_at:null,moved_to_sha:null};
  return doc;
};
const context={base,head,pr:12,baseLock,candidateLock,policyDigest};
test("only current complete immutable receipt permits candidate promotion",()=>{
  assert.deepEqual(matchingPromotionReceipt(make(),context),receipt);
  for(const wrong of [{...context,base:sha("1")},{...context,head:sha("1")},{...context,pr:13},{...context,candidateLock:candidateLock+" "},{...context,policyDigest:digest("other")}]) assert.throws(()=>matchingPromotionReceipt(make(),wrong));
  const noReceipt=make(); delete noReceipt.dsh_upstream.candidates[record.candidate_key]!.promotion_receipt;
  assert.throws(()=>matchingPromotionReceipt(noReceipt,context),/lacks current/);
  const moved=make(); moved.dsh_upstream.observed_tags["a".repeat(64)]!.moved_at=record.updated_at;
  assert.throws(()=>matchingPromotionReceipt(moved,context),/moved/);
  const failed=make(); failed.dsh_upstream.candidates[record.candidate_key]!.status="REVIEW_REQUIRED";
  assert.throws(()=>matchingPromotionReceipt(failed,context),/lacks current/);
});
test("promotion receipt requires three distinct successful run identities",()=>{
  assert.deepEqual(validateDshPromotionReceipt(receipt),receipt);
  assert.throws(()=>validateDshPromotionReceipt({...receipt,run_ids:[1,1,3]}));
});
test("invalid upstream tag does not perform a network read",async()=>{
  await assert.rejects(assertCurrentDshTag("../invalid",commit),/Invalid DSH/);
});
