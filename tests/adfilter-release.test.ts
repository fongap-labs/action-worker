import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { adfilterIdentity, adfilterPrivacyPolicy, assertAdfilterTask } from "../scripts/adfilter-release.ts";

const scope = {
  SOURCE_REPOSITORY: "fongap-labs/internal-vault",
  PROJECT: "AdFilter",
  TASK_SOURCE_PRIVATE: "true",
  TARGET_REPOSITORY: "fongap-labs/external-vault",
  DEST_DIR: "output/adfilter",
  GITHUB_REPOSITORY: "fongap-labs/action-worker",
};
const date = "02 Jan 2027 06:35 UTC";
function rules(updated = date, version = "270102", count = "2") {
  return Buffer.from(`[Adblock Plus 2.0]\n! Count: ${count}\n! Version: ${version}\n! Updated: ${updated}\n||test.invalid^\n##.advertisement\n`);
}
const now = new Date("2027-01-02T07:00:00Z");

test("AdFilter release identity is the verified UTC generation date and actual rule count", () => {
  assert.deepEqual(adfilterIdentity(rules(), now), {
    date: "20270102", version: "2027.1.2", updated: date, count: 2,
  });
  assert.equal(adfilterIdentity(rules(date, "20270102"), now).version, "2027.1.2");
  for (const bytes of [
    rules(date,"270101"),rules(date,"270102","3"),rules("31 Feb 2027 01:00 UTC","270231"),
    rules("03 Jan 2027 06:35 UTC","270103"),Buffer.from("invalid"),
    Buffer.concat([rules(), Buffer.from("! Version: 270102\n")]),
  ]) assert.throws(() => adfilterIdentity(bytes, now));
});

test("AdFilter protected preparation cannot be used by another task or target", () => {
  assert.doesNotThrow(() => assertAdfilterTask(scope));
  for (const key of Object.keys(scope)) {
    assert.throws(() => assertAdfilterTask({...scope,[key]:"wrong"}));
  }
});

test("AdFilter privacy overlay binds only previously reviewed contexts to exact data bytes", () => {
  const existing = {rule:"privacy-email-address",source:"AdFilter public rule contexts",
    distribution_sha256:"a".repeat(64),content_sha256:"a".repeat(64),context_sha256:["b".repeat(64)]};
  const unrelated = {...existing,source:"Other artifact"};
  const policy = {schema_version:3,artifact_context_allowlist:[existing, unrelated]};
  const result = adfilterPrivacyPolicy(policy,"c".repeat(64)) as typeof policy;
  assert.deepEqual(result.artifact_context_allowlist.slice(0,2), policy.artifact_context_allowlist);
  assert.deepEqual(result.artifact_context_allowlist[2], {
    ...existing, distribution_sha256:"c".repeat(64),content_sha256:"c".repeat(64),
  });
  assert.equal(result.artifact_context_allowlist.length,3);
  assert.throws(() => adfilterPrivacyPolicy({schema_version:3,artifact_context_allowlist:[unrelated]},"c".repeat(64)));
  assert.throws(() => adfilterPrivacyPolicy(policy,"not-a-digest"));
});

test("existing task publisher stages data until confirmed cutover, then keeps only manifest and legal files", async () => {
  const root = await mkdtemp(join(tmpdir(),"adfilter-release-test-"));
  try {
    const data = join(root,"output/adfilter"), tools = join(root,"tools/adfilter");
    await mkdir(data,{recursive:true});await mkdir(tools,{recursive:true});
    await writeFile(join(root,"tools/catalog.json"), JSON.stringify({
      schema_version:"1",tools:[{key:"adfilter",source_repository:scope.TARGET_REPOSITORY,
        distribution:"task-output",metadata:"tools/adfilter/tool.json"}],
    }));
    const meta = {
      schema_version:"1",release_key:"adfilter",source_repository:scope.TARGET_REPOSITORY,release_channel:"stable",version_scheme:"utc-date",
      asset:"adfilter.txt",checksum_asset:"adfilter.txt.sha256",license_path:"output/adfilter/LICENSE",
      license_metadata_path:"output/adfilter/adfilter.txt.license",attribution_path:"THIRD_PARTY_NOTICES.md",
      license_expression:"GPL-3.0-only",
    };
    const pastRules = rules("02 Jan 2020 06:35 UTC","200102");
    const payloadDir = join(root,"payload");
    await mkdir(payloadDir);
    await writeFile(join(payloadDir,"adfilter.txt"),pastRules);
    await writeFile(join(data,"adfilter.txt"),pastRules);
    await writeFile(join(data,"LICENSE"),"GPL Version 3, 29 June 2007\n");
    await writeFile(join(data,"adfilter.txt.license"),"SPDX-License-Identifier: GPL-3.0-only\n");
    await writeFile(join(root,"THIRD_PARTY_NOTICES.md"),"# AdFilter data\n");
    const run = async (artifact:string,storage?:string) => {
      await writeFile(join(tools,"tool.json"),JSON.stringify({...meta,storage}));
      execFileSync(process.execPath, ["scripts/adfilter-release.ts","prepare",root,artifact],{
        env:{...process.env,...scope,PAYLOAD_DIR:payloadDir},stdio:"pipe",
      });
      assert.deepEqual(await readFile(join(artifact,"adfilter.txt")),pastRules);
      assert.deepEqual(await readFile(join(data,"release.json")),await readFile(join(artifact,"release-manifest.json")));
    };
    const artifact = join(root,"candidate");
    await run(artifact);
    await access(join(data,"adfilter.txt"));
    await writeFile(join(payloadDir,"unapproved.txt"),"unexpected");
    await assert.rejects(run(join(root,"invalid")));
    await rm(join(payloadDir,"unapproved.txt"));
    // Mock only the official read endpoint: no existing tag/Release. This
    // exercises the actual finalize CLI, not a real GitHub write.
    const bin = join(root,"bin");
    await mkdir(bin);
    const gh = join(bin,"gh");
    if (process.platform !== "win32") {
      await writeFile(gh, '#!/bin/sh\ncase "$2" in */releases/tags/*|*/git/ref/tags/*) echo "HTTP 404" >&2; exit 1;; *) exit 97;; esac\n',{mode:0o700});
      const sourceSha = "d".repeat(40);
      const requestFile = join(root,"dispatch.json");
      execFileSync(process.execPath,["scripts/adfilter-release.ts","finalize",artifact,sourceSha,requestFile],
        {env:{...process.env,...scope,PATH:`${bin}:${process.env.PATH ?? ""}`,
          GH_TOKEN:"local-read-fixture",GITHUB_RUN_ID:"123",GITHUB_RUN_ATTEMPT:"2"},stdio:"pipe"});
      const dispatch = JSON.parse(await readFile(requestFile,"utf8"));
      assert.equal(dispatch.event_type,"run-release");
      assert.equal(dispatch.client_payload.source_sha,sourceSha);
      assert.equal(dispatch.client_payload.request_id,"adfilter-task-123-2");
      assert.equal(dispatch.client_payload.artifact_name,"adfilter-release-123-2");
      assert.equal(dispatch.client_payload.requested_version,"2020.1.2");
      assert.equal(JSON.parse(await readFile(join(artifact,"release-provenance.json"),"utf8")).source_sha,sourceSha);
    }
    await run(join(root,"cutover"),"release");
    await assert.rejects(access(join(data,"adfilter.txt")));
    await access(join(data,"LICENSE"));
  } finally { await rm(root,{recursive:true,force:true}); }
});

test("existing protected publisher owns the only AdFilter upload and dispatch steps", async () => {
  const workflow = parse(await readFile(".github/workflows/handle-task-dispatch.yml","utf8")) as {
    jobs: Record<string,{steps?:Array<{name?:string;if?:string;env?:Record<string,string>;run?:string}>}>
  };
  const steps = workflow.jobs.publish?.steps ?? [];
  assert.ok(steps.find(step => step.name === "Publish staged artifact")?.run?.includes('PROJECT'));
  for (const name of ["Enforce AdFilter release privacy gate","Upload verified AdFilter release","Dispatch verified AdFilter release"]) {
    assert.equal(steps.find(step => step.name === name)?.if,"steps.adfilter.outputs.publish == 'true'");
  }
  assert.equal(steps.find(step=>step.name==="Dispatch verified AdFilter release")?.env?.GH_TOKEN,
    "${{ steps.control_dispatch_app.outputs.token }}");
});
