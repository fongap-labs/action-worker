import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

test("private publication uses a single existing protected publisher, never a second writer", async () => {
  const raw = await readFile(".github/workflows/handle-task-dispatch.yml", "utf8");
  const workflow = parse(raw) as {
    jobs: Record<
      string,
      {
        if?: string;
        needs?: string[];
        environment?: string;
        permissions?: Record<string, string>;
        outputs?: Record<string, string>;
        env?: Record<string, string>;
        steps?: Array<{
          id?: string;
          if?: string;
          name?: string;
          run?: string;
          uses?: string;
          env?: Record<string, string>;
        }>;
      }
    >;
  };
  const admission = workflow.jobs.validate;
  const run = workflow.jobs.run_private_isolated;
  const trusted = workflow.jobs.finalize_private_isolated;
  const publisher = workflow.jobs.publish;
  assert.ok(admission && run && trusted && publisher);
  assert.deepEqual(publisher.needs, ["validate", "execute", "finalize_private_isolated"]);
  assert.deepEqual(publisher.environment, { name: "admin-ops", deployment: false });
  assert.match(publisher.if ?? "", /needs\.finalize_private_isolated\.result == 'success'/);
  assert.match(publisher.if ?? "", /needs\.execute\.result == 'success'/);
  assert.match(publisher.if ?? "", /publication_staged == 'true'/);
  assert.match(trusted.outputs?.publication_staged ?? "", /private_publication_confirm/);
  assert.equal(Object.values(run.permissions ?? {}).includes("write"), false);
  assert.equal(Object.values(trusted.permissions ?? {}).includes("write"), false);
  assert.doesNotMatch(JSON.stringify(run), /AW_PUBLICATION_PRIVATE_KEY|AW_APP_PRIVATE_KEY/);
  assert.doesNotMatch(JSON.stringify(trusted), /AW_PUBLICATION_PRIVATE_KEY|mint-app-token/);
  assert.match(JSON.stringify(publisher), /AW_PUBLICATION_PRIVATE_KEY/);

  const steps = run.steps ?? [];
  const byName = (name: string) => steps.find((step) => step.name === name);
  const stage = byName("Prepare private publication staging outside source and state");
  const validate = byName("Validate optional private publication without revealing its target");
  const seal = byName("Seal staged private publication before leaving task Runner");
  const upload = byName("Upload only encrypted staged private publication");
  assert.ok(stage && validate && seal && upload);
  assert.equal(validate.if, "steps.private_bootstrap.outcome == 'success'");
  assert.equal(validate.env?.TASK_SOURCE_PRIVATE, "true");
  assert.equal(validate.run, "node scripts/validate-task-publication.ts stage");
  assert.equal(validate.env?.AW_PUBLICATION_SOURCE_AUTHORIZED, "${{ needs.validate.outputs.publication_source_authorized }}");
  assert.doesNotMatch(JSON.stringify(run), /AW_REPOSITORY_POLICY/);
  assert.equal(admission.outputs?.publication_source_authorized, "${{ steps.publication_source.outputs.authorized }}");
  assert.equal(admission.steps?.find((step) => step.id === "publication_source")?.run,
    "node scripts/validate-task-publication.ts source-admission");
  const protectedSteps = publisher.steps ?? [];
  const revalidate = protectedSteps.findIndex((step) => step.name === "Revalidate staged publication");
  const mint = protectedSteps.findIndex((step) => step.name === "Mint target publication App token");
  assert.ok(revalidate >= 0 && revalidate < mint);
  assert.equal(protectedSteps[revalidate]?.run, "node scripts/validate-task-publication.ts");
  assert.match(seal.if ?? "", /private_publication\.outputs\.staged == 'true'/);
  assert.match(seal.run ?? "", /task-publication-envelope\.ts seal/);
  assert.doesNotMatch(upload.uses ?? "", /docker/);
  assert.match(upload.if ?? "", /private_seal_publication\.outcome == 'success'/);
  assert.match(upload.env?.AW_PUBLICATION_PRIVATE_KEY ?? "", /^$/);
  assert.match(
    run.outputs?.publication_staged ?? "",
    /private_upload_publication\.outcome == 'success'/
  );
  assert.match(run.outputs?.publication_failed ?? "", /private_publication\.outcome == 'failure'/);

  const finalSteps = trusted.steps ?? [];
  const findFinal = (name: string) => finalSteps.find((step) => step.name === name);
  const rejection = findFinal("Reject failed private publication after preserving diagnostics");
  const confirmation = findFinal("Verify encrypted publication artifact without decrypting");
  assert.ok(rejection && confirmation);
  assert.match(rejection.if ?? "", /publication_failed == 'true'/);
  assert.match(rejection.run ?? "", /exit 66/);
  assert.match(confirmation.run ?? "", /staged=true/);
  assert.ok(
    finalSteps.findIndex((step) => step.name === "Upload encrypted private diagnostic log") <
      finalSteps.findIndex(
        (step) => step.name === "Reject failed private publication after preserving diagnostics"
      )
  );
});

test("publication stages without protected policy, while authorization stays in the clean publisher", async () => {
  const root = await mkdtemp(join(tmpdir(), "aw-publication-policy-boundary-"));
  try {
    const staged = join(root, "action-worker-publication");
    await mkdir(join(staged, "payload"), { recursive: true });
    const source = "fongap-labs/synthetic-private-e2e";
    const target = "fongap-labs/synthetic-target";
    const manifest = {
      schema_version: "1", target_repository: target, dest_dir: "reports/sandbox",
      delete_stale: false, commit_message: "chore: sync verified output",
    };
    await writeFile(join(staged, "manifest.json"), JSON.stringify(manifest));
    await writeFile(join(staged, "payload", "report.txt"), "SYNTHETIC_PAYLOAD");
    const output = join(root, "output");
    const args = ["scripts/validate-task-publication.ts"];
    const env = {
      ...process.env,
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: "fongap-labs/action-worker",
      GITHUB_REPOSITORY_OWNER: "fongap-labs",
      NODE_TEST_CONTEXT: "",
      RUNNER_TEMP: root, SOURCE_REPOSITORY: source, TASK_SOURCE_PRIVATE: "true",
      AW_REPOSITORY_POLICY: "", AW_PUBLICATION_SOURCE_AUTHORIZED: "true",
      GITHUB_OUTPUT: output,
    };
    const run = (mode: string[], overrides: Record<string, string> = {}) =>
      spawnSync(process.execPath, [...args, ...mode], {
        env: { ...env, ...overrides }, encoding: "utf8",
      });
    const stage = run(["stage"]);
    assert.equal(stage.status, 0, stage.stderr);
    assert.equal((await readFile(output, "utf8")).trim(), "staged=true");
    assert.doesNotMatch(stage.stdout.split("\n").filter((line) => !line.startsWith("::add-mask::")).join("\n"), /synthetic-target|reports\/sandbox/);
    await rm(output);

    const deniedSource = run(["stage"], { AW_PUBLICATION_SOURCE_AUTHORIZED: "false" });
    assert.notEqual(deniedSource.status, 0);
    assert.match(deniedSource.stderr, /source admission/);
    await assert.rejects(readFile(output), { code: "ENOENT" });

    // Staging cannot act as a publication authorization, even if the worker
    // supplied its own admission flag; protected validation must still fail.
    const noPolicy = run([]);
    assert.notEqual(noPolicy.status, 0);
    assert.match(noPolicy.stderr, /AW_REPOSITORY_POLICY is required/);
    await assert.rejects(readFile(output), { code: "ENOENT" });

    const fixture = (policy: Record<string, string[]>) => ({
      NODE_TEST_CONTEXT: "child-v8", AW_REPOSITORY_POLICY: JSON.stringify(policy),
    });
    const all = { [source]: ["release-source"], [target]: ["release-target", "pr"] };
    const allowedSource = run(["source-admission"], fixture(all));
    assert.equal(allowedSource.status, 0, allowedSource.stderr);
    assert.equal((await readFile(output, "utf8")).trim(), "authorized=true");
    await rm(output);
    const notPublicationSource = run(["source-admission"], fixture({ [target]: ["release-target", "pr"] }));
    assert.equal(notPublicationSource.status, 0, notPublicationSource.stderr);
    assert.equal((await readFile(output, "utf8")).trim(), "authorized=false");
    await rm(output);
    const deniedPolicies: Record<string, string[]>[] = [
      { [target]: ["release-target", "pr"] },
      { [source]: ["release-source"], [target]: ["pr"] },
      { [source]: ["release-source"], [target]: ["release-target"] },
    ];
    for (const denied of deniedPolicies) {
      const result = run([], fixture(denied));
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /not allowed/);
      await assert.rejects(readFile(output), { code: "ENOENT" });
    }
    const protectedResult = run([], fixture(all));
    assert.equal(protectedResult.status, 0, protectedResult.stderr);
    assert.match(await readFile(output, "utf8"), /target_repository=fongap-labs\/synthetic-target/);
    await rm(output);
    const unknown = run(["bypass"]);
    assert.notEqual(unknown.status, 0);
    await symlink(join(staged, "payload", "report.txt"), join(staged, "payload", "link"));
    assert.notEqual(run(["stage"]).status, 0);
    await assert.rejects(readFile(output), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("private untrusted publisher manifest symlinks fail closed without reading host files", async () => {
  const root = await mkdtemp(join(tmpdir(), "aw-private-publish-symlink-"));
  try {
    const staged = join(root, "action-worker-publication");
    await mkdir(join(staged, "payload"), { recursive: true });
    const outside = join(root, "outside.txt");
    await writeFile(outside, "DO_NOT_READ_PRIVATE_HOST_FILE");
    await symlink(outside, join(staged, "manifest.json"));
    const eventOutput = join(root, "output");
    const { spawnSync } = await import("node:child_process");
    const result = spawnSync(process.execPath, ["scripts/validate-task-publication.ts"], {
      env: {
        ...process.env,
        RUNNER_TEMP: root,
        SOURCE_REPOSITORY: "fongap-labs/synthetic-private-e2e",
        TASK_SOURCE_PRIVATE: "true",
        AW_REPOSITORY_POLICY: JSON.stringify({
          "fongap-labs/synthetic-private-e2e": ["release-source"],
        }),
        GITHUB_OUTPUT: eventOutput,
      },
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout + result.stderr, /DO_NOT_READ_PRIVATE_HOST_FILE/);
    assert.match(result.stderr, /manifest is unsafe/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
