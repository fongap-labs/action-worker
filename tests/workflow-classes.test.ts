import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";

type Job = {
  "timeout-minutes"?: unknown;
  uses?: unknown;
  concurrency?: unknown;
  permissions?: unknown;
  steps?: Array<{
    name?: string;
    uses?: unknown;
    id?: string;
    if?: string;
    with?: Record<string, unknown>;
  }>;
};
type Workflow = {
  on?: Record<string, unknown>;
  permissions?: unknown;
  concurrency?: unknown;
  jobs?: Record<string, Job>;
};

const workflowDirectory = ".github/workflows";

// Every workflow belongs to exactly one class. The class decides how the workflow starts and what
// it may declare, so workflows of one class are set up the same way. A new workflow is added to one
// class here; a workflow that fits none is a design question, not a new class by default.
const classes = {
  // The only workflows a person starts: each one has a Run workflow button in the Actions tab with
  // described inputs, and automation starts the same work through repository_dispatch.
  entry: ["deploy-source-script.yml", "release-app.yml", "task-source-dispatch.yml"],
  // Read-only diagnostics are operator-started and never trigger deployments or governance.
  diagnostic: ["runner-isolation-canary.yml", "verify-github-app.yml"],
  // Private GitHub identity-bound manual Agent request; no repository_dispatch or public MCP route.
  privateAgent: ["agent-task-ingress.yml"],
  // Controlled manual, public-only repair ledger admission; no code execution.
  admission: ["repair-public-intake.yml"],
  // Approved manual-only operations that mutate production Worker Secrets.
  operation: ["ai-gateway-ops.yml"],
  // Protected, manual-only recovery; no repository_dispatch bypass of explicit confirmation.
  recovery: ["status-signing-recovery.yml", "recover-dev-write.yml"],
  // Explicit maintainer approval for branch initialization or transfer; the trusted router may reuse the authorizer.
  branchAuthorization: ["authorize-branch-transfer.yml"],
  // Automatic read-only audit plus an isolated, explicitly authorized manual proposal lane.
  auditWithManualProposal: ["audit-config-scope.yml"],
  // The one reconciler. It sweeps every managed repository and dispatches the work it finds.
  intake: ["intake.yml"],
  // Started by an event another workflow or a managed repository sends; never by a person or a
  // schedule.
  handler: [
    "cancel-pr-work.yml",
    "central-ci-dispatch.yml",
    "ci-follow-up.yml",
    "dependency-repair-dispatch.yml",
    "handle-pr-dispatch.yml",
    "handle-pr-review.yml",
    "handle-release-dispatch.yml",
    "release-npm-auto.yml",
    "handle-task-dispatch.yml",
    "security-scan-dispatch.yml",
  ],
  // Keeps Action Worker itself current: started by its own pushes, pull requests, schedules or
  // finished runs.
  maintenance: [
    "apply-repository-settings.yml",
    "delta-macos-smoke.yml",
    "enroll-organization-repositories.yml",
    "publication-key-verify.yml",
    "main-write-guard.yml",
    "packaging-native-integration.yml",
    "prune-stale-state.yml",
    "repair-failure-discovery.yml",
    "release-tool.yml",
    "update-work-metrics.yml",
    "validate-ci.yml",
  ],
  // Called by other workflows only.
  reusable: [
    "central-ci-sandbox.yml",
    "private-release-preflight.yml",
    "private-ref-ci.yml",
    "private-source-ci.yml",
    "private-source-security.yml",
  ],
} as const;

type WorkflowClass = keyof typeof classes;

// The events each class may be started by.
const allowedTriggers: Record<WorkflowClass, readonly string[]> = {
  entry: ["repository_dispatch", "workflow_dispatch"],
  diagnostic: ["workflow_dispatch"],
  privateAgent: ["workflow_dispatch"],
  admission: ["workflow_dispatch"],
  operation: ["workflow_dispatch"],
  recovery: ["workflow_dispatch"],
  branchAuthorization: ["workflow_dispatch"],
  auditWithManualProposal: ["push", "schedule", "workflow_dispatch"],
  intake: ["push", "repository_dispatch", "schedule", "workflow_run"],
  handler: ["repository_dispatch"],
  maintenance: ["pull_request", "push", "schedule", "workflow_run"],
  reusable: ["workflow_call"],
};

async function workflows(): Promise<Array<{ file: string; workflow: Workflow }>> {
  const files = (await readdir(workflowDirectory)).filter((file) => file.endsWith(".yml")).sort();
  return Promise.all(
    files.map(async (file) => ({
      file,
      workflow: parse(await readFile(`${workflowDirectory}/${file}`, "utf8")) as Workflow,
    }))
  );
}

function classOf(file: string): WorkflowClass {
  const owners = (Object.keys(classes) as WorkflowClass[]).filter((name) =>
    (classes[name] as readonly string[]).includes(file)
  );
  assert.equal(owners.length, 1, `${file} belongs to ${owners.length} workflow classes`);
  return owners[0] as WorkflowClass;
}

function hasWrite(permissions: unknown): boolean {
  if (permissions === "write-all") return true;
  if (typeof permissions !== "object" || permissions === null) return false;
  return Object.values(permissions).includes("write");
}

test("every workflow belongs to exactly one class and every class entry exists", async () => {
  const files = (await workflows()).map(({ file }) => file);
  for (const file of files) classOf(file);
  const listed = Object.values(classes).flat();
  assert.deepEqual([...listed].sort(), files, "the workflow classes list exactly the workflows");
});

test("each workflow is started only by the events its class allows", async () => {
  for (const { file, workflow } of await workflows()) {
    const kind = classOf(file);
    const triggers = Object.keys(workflow.on ?? {});
    assert.ok(triggers.length > 0, `${file} declares no trigger`);
    for (const trigger of triggers) {
      assert.ok(
        allowedTriggers[kind].includes(trigger) ||
          (file === "validate-ci.yml" &&
            (trigger === "workflow_call" || trigger === "merge_group")),
        `${file} is a ${kind} workflow and must not start on ${trigger}`
      );
    }
  }
});

test("only approved entry, diagnostics and private operations expose manual dispatch", async () => {
  for (const { file, workflow } of await workflows()) {
    const kind = classOf(file);
    const triggers = workflow.on ?? {};
    if (kind === "auditWithManualProposal") {
      assert.deepEqual(Object.keys(triggers).sort(), ["push", "schedule", "workflow_dispatch"]);
      const manual = triggers.workflow_dispatch as {
        inputs: Record<string, { type: string; default: boolean; required: boolean }>;
      };
      assert.deepEqual(Object.keys(manual.inputs), ["confirm", "sync_agent_guides"]);
      assert.deepEqual(
        {
          type: manual.inputs.sync_agent_guides?.type,
          default: manual.inputs.sync_agent_guides?.default,
          required: manual.inputs.sync_agent_guides?.required,
        },
        { type: "boolean", default: false, required: true }
      );
      assert.equal(manual.inputs.confirm?.type, "boolean");
      assert.equal(manual.inputs.confirm?.default, false);
      assert.equal(manual.inputs.confirm?.required, true);
      assert.deepEqual(Object.keys(workflow.jobs ?? {}), [
        "audit",
        "discover-proposals",
        "compute-proposals",
        "propose-dependencies",
        "rust-engine-shadow",
        "private-proposals",
      ]);
      const jobs = workflow.jobs as Record<
        string,
        Job & { environment: unknown; if: string; needs?: string | string[] }
      >;
      for (const name of [
        "audit",
        "discover-proposals",
        "propose-dependencies",
        "private-proposals",
      ]) {
        const job = jobs[name]!;
        assert.deepEqual(job.environment, { name: "admin-ops", deployment: false });
        assert.match(job.if, /github\.repository == 'fongap-labs\/action-worker'/);
        assert.match(job.if, /github\.ref == 'refs\/heads\/main'/);
        assert.match(
          job.if,
          name === "audit"
            ? /github\.event_name != 'workflow_dispatch'/
            : /github\.event_name == 'workflow_dispatch'/
        );
      }
      assert.deepEqual(jobs["propose-dependencies"]?.needs, [
        "discover-proposals",
        "compute-proposals",
      ]);
      const compute = jobs["compute-proposals"]!;
      assert.equal(compute.needs, "discover-proposals");
      assert.equal(compute.environment, undefined);
      assert.match(compute.if, /github\.event_name == 'workflow_dispatch'/);
      assert.doesNotMatch(
        JSON.stringify(compute),
        /secrets\.|permission-contents.*write|permission-pull-requests.*write/
      );
      const privateLane = JSON.stringify(jobs["private-proposals"]);
      assert.doesNotMatch(privateLane, /upload-artifact|download-artifact|matrix/);
      assert.match(privateLane, /propose-dependency-update\.ts \\"\$PROPOSAL_MODE\\"/);
      assert.match(privateLane, /inputs\.sync_agent_guides && 'guides' \|\| 'private'/);
      assert.match(privateLane, /inputs\.confirm && secrets\.AW_APP_PRIVATE_KEY/);
      assert.match(jobs["discover-proposals"]!.if, /!inputs\.sync_agent_guides/);
      const steps = jobs["propose-dependencies"]?.steps ?? [];
      const writers = steps.filter((step) => step.with?.["permission-contents"] === "write");
      assert.equal(writers.length, 1);
      const writer = writers[0]!;
      assert.equal(writer.id, "writer");
      assert.equal(writer.if, "inputs.confirm && steps.plan.outputs.changed == 'true'");
      assert.equal(writer.uses, "./.github/actions/mint-app-token");
      assert.equal(writer.with?.repositories, "${{ steps.scope.outputs.repository_name }}");
      assert.equal(writer.with?.["permission-pull-requests"], "write");
      const source = await readFile(`${workflowDirectory}/${file}`, "utf8");
      assert.match(source, /scripts\/propose-dependency-update\.ts prepare/);
      assert.match(source, /scripts\/propose-dependency-update\.ts publish/);
      const gatedSteps = steps.filter(
        (step) => step.if === "inputs.confirm && steps.plan.outputs.changed == 'true'"
      );
      const gatedNames = gatedSteps.map((step) => step.name);
      assert.deepEqual(gatedNames, [
        "Resolve managed PR scope",
        "Mint proposal read token",
        "Download public proposal evidence",
        "Mint target-scoped proposal writer",
        "Revalidate and publish proposal",
      ]);
      continue;
    }
    if (kind === "privateAgent") {
      assert.deepEqual(Object.keys(triggers), ["workflow_dispatch"], `${file} is manual-only`);
      assert.deepEqual(
        Object.keys(workflow.jobs ?? {}),
        ["admit", "dispatch"],
        `${file} separates authorization from privileged dispatch`
      );
      const privileged = workflow.jobs?.dispatch as Job & {
        environment?: { name: string; deployment: boolean };
      };
      assert.deepEqual(privileged.environment, { name: "admin-ops", deployment: false });
      const identity = (await readFile(`${workflowDirectory}/${file}`, "utf8")).toString();
      assert.match(identity, /scripts\/agent-task-ingress\.ts admit/);
      assert.match(identity, /scripts\/agent-task-ingress\.ts dispatch/);
      assert.match(identity, /permission-contents: read/);
      assert.match(identity, /permission-contents: write/);
      continue;
    }
    if (kind === "admission") {
      assert.deepEqual(Object.keys(triggers), ["workflow_dispatch"], `${file} is manual-only`);
      assert.deepEqual(
        Object.keys(workflow.jobs ?? {}),
        ["admit"],
        `${file} has one admission job`
      );
      const job = workflow.jobs?.admit as Job & {
        environment?: { name: string; deployment: boolean };
        if?: string;
      };
      assert.deepEqual(job.environment, { name: "admin-ops", deployment: false });
      assert.match(job.if ?? "", /github\.repository == 'fongap-labs\/action-worker'/);
      assert.match(job.if ?? "", /github\.ref == 'refs\/heads\/main'/);
      const source = await readFile(`${workflowDirectory}/${file}`, "utf8");
      assert.match(source, /permission-contents: read/);
      assert.match(source, /permission-contents: write/);
      assert.doesNotMatch(source, /repository_dispatch:|pull_request_target:/);
      continue;
    }
    if (kind === "diagnostic") {
      assert.deepEqual(Object.keys(triggers), ["workflow_dispatch"], `${file} is manual-only`);
      continue;
    }
    if (kind === "branchAuthorization") {
      assert.deepEqual(Object.keys(triggers), ["workflow_dispatch"], file);
      const manual = triggers.workflow_dispatch as {
        inputs: Record<
          string,
          { type: string; required?: boolean; default?: unknown; options?: string[] }
        >;
      };
      assert.equal(manual.inputs.authorization_mode?.type, "choice");
      assert.equal(manual.inputs.authorization_mode?.required, false);
      assert.equal(manual.inputs.authorization_mode?.default, "manual");
      assert.deepEqual(manual.inputs.authorization_mode?.options, [
        "manual",
        "automatic-bootstrap-transfer",
      ]);
      assert.equal(manual.inputs.dispatch_request_id?.type, "string");
      assert.equal(manual.inputs.dispatch_run_id?.type, "number");
      assert.equal(manual.inputs.dispatch_run_id?.default, 0);
      assert.equal(manual.inputs.dispatch_run_attempt?.type, "number");
      assert.equal(manual.inputs.dispatch_run_attempt?.default, 0);
      assert.equal(manual.inputs.confirm?.type, "boolean");
      assert.equal(manual.inputs.confirm?.required, true);
      assert.deepEqual(Object.keys(workflow.jobs ?? {}), [
        "authorize",
        "transfer-governance",
        "transfer-linux",
        "transfer-windows",
        "transfer-execute",
      ]);
      const job = workflow.jobs?.authorize as Job & {
        environment?: { name: string; deployment: boolean };
        if?: string;
      };
      assert.deepEqual(job.environment, { name: "admin-ops", deployment: false });
      assert.match(job.if ?? "", /github\.repository == 'fongap-labs\/action-worker'/);
      assert.match(job.if ?? "", /github\.ref == 'refs\/heads\/main'/);
      const source = await readFile(`${workflowDirectory}/${file}`, "utf8");
      assert.doesNotMatch(source, /repository_dispatch:|pull_request_target:/);
      const governanceSteps = workflow.jobs?.["transfer-governance"]?.steps ?? [];
      const installDependenciesIndex = governanceSteps.findIndex(
        (step) => step.name === "Install trusted controller dependencies"
      );
      const changeRecordValidationIndex = governanceSteps.findIndex(
        (step) => step.name === "Validate change record"
      );
      assert.ok(installDependenciesIndex >= 0);
      assert.ok(changeRecordValidationIndex >= 0);
      assert.ok(installDependenciesIndex < changeRecordValidationIndex);
      const writers = (job.steps ?? []).filter(
        (step) => step.with?.["permission-contents"] === "write"
      );
      assert.equal(writers.length, 2);
      const writer = writers.find((step) => step.id === "ref_app")!;
      assert.ok(writer);
      const stagingWriter = writers.find((step) => step.id === "stage_writer")!;
      assert.equal(
        stagingWriter?.if,
        "inputs.confirm && inputs.operation == 'transfer' && steps.plan.outputs.transfer_mode == 'staged'"
      );
      assert.equal(
        stagingWriter?.with?.repositories,
        "${{ steps.api_scope.outputs.repository_name }}"
      );
      assert.equal(stagingWriter?.with?.["permission-pull-requests"], "write");
      assert.equal(stagingWriter?.with?.["permission-workflows"], "write");
      assert.equal(writer.with?.["permission-workflows"], undefined);
      assert.equal(writer.if, "inputs.confirm && inputs.operation == 'initialize-dev'");
      assert.equal(writer.uses, "./.github/actions/mint-app-token");
      assert.equal(writer.with?.repositories, "${{ steps.api_scope.outputs.repository_name }}");
      // The fourth contents writer is the control-repository intake wake token.
      assert.equal(source.match(/permission-contents: write/g)?.length, 4);
      assert.doesNotMatch(source, /name: branch-transfer/);
      const execute = workflow.jobs?.["transfer-execute"] as Job & {
        environment?: { name: string; deployment: boolean };
        if?: string;
        needs?: string[];
      };
      assert.deepEqual(execute.environment, { name: "admin-ops", deployment: false });
      assert.deepEqual(execute.needs, [
        "authorize",
        "transfer-governance",
        "transfer-linux",
        "transfer-windows",
      ]);
      assert.ok(execute.if?.includes("inputs.confirm"));
      const transferWriters = (execute.steps ?? []).filter(
        (step) => step.with?.["permission-contents"] === "write"
      );
      assert.deepEqual(
        transferWriters.map((step) => step.id),
        ["transfer_writer", "wake_app"]
      );
      assert.equal(transferWriters[0]?.with?.["permission-pull-requests"], "write");
      assert.equal(transferWriters[0]?.with?.["permission-workflows"], undefined);
      const wakeWriter = transferWriters[1];
      assert.equal(wakeWriter?.with?.repositories, "${{ github.event.repository.name }}");
      assert.equal(wakeWriter?.with?.["permission-pull-requests"], undefined);
      assert.equal(wakeWriter?.with?.["permission-workflows"], undefined);
      assert.match(source, /if: inputs.confirm/);
      assert.match(source, /scripts\/authorize-branch-operation\.ts verify/);
      assert.match(source, /scripts\/authorize-branch-operation\.ts approve/);
      continue;
    }
    if (kind === "recovery") {
      assert.deepEqual(Object.keys(triggers), ["workflow_dispatch"], `${file} must be manual-only`);
      if (file === "recover-dev-write.yml") {
        assert.deepEqual(Object.keys(workflow.jobs ?? {}), ["authorize", "recover"]);
        const approval = workflow.jobs?.authorize as Job & {
          environment?: { name: string; deployment: boolean };
          if?: string;
        };
        const recovery = workflow.jobs?.recover as Job & {
          environment?: unknown;
          if?: string;
          needs?: string;
        };
        assert.equal(approval.if, "github.ref == 'refs/heads/main' && inputs.confirm == true");
        assert.deepEqual(approval.environment, { name: "admin-ops", deployment: false });
        assert.deepEqual(approval.permissions, {});
        assert.equal(recovery.if, "github.ref == 'refs/heads/main' && inputs.confirm == true");
        assert.equal(recovery.needs, "authorize");
        assert.deepEqual(recovery.environment, { name: "governance-policy", deployment: false });
        const manual = triggers.workflow_dispatch as {
          inputs: Record<
            string,
            { type: string; default: boolean | string; required: boolean; options?: string[] }
          >;
        };
        assert.deepEqual(Object.keys(manual.inputs), ["confirm", "recovery_id"]);
        assert.deepEqual(
          {
            type: manual.inputs.confirm?.type,
            default: manual.inputs.confirm?.default,
            required: manual.inputs.confirm?.required,
          },
          { type: "boolean", default: false, required: true }
        );
        const policy = JSON.parse(await readFile("policies/dev-write-recoveries.json", "utf8")) as {
          recoveries: Array<{ id: string }>;
        };
        const recoveryIds = policy.recoveries.map(({ id }) => id);
        assert.ok(recoveryIds.length > 0);
        assert.equal(new Set(recoveryIds).size, recoveryIds.length);
        assert.deepEqual(
          {
            type: manual.inputs.recovery_id?.type,
            default: manual.inputs.recovery_id?.default,
            required: manual.inputs.recovery_id?.required,
            options: manual.inputs.recovery_id?.options,
          },
          {
            type: "string",
            default: undefined,
            required: true,
            options: undefined,
          }
        );
        const source = await readFile(`${workflowDirectory}/${file}`, "utf8");
        assert.match(source, /inputs[.]confirm/);
        assert.match(source, /DEV_WRITE_RECOVERY_ID: \$\{\{ inputs[.]recovery_id \}\}/);
        assert.match(source, /needs: authorize/);
        continue;
      }
      assert.deepEqual(
        Object.keys(workflow.jobs ?? {}),
        ["bootstrap"],
        `${file} may only bootstrap`
      );
      const job = workflow.jobs?.bootstrap as Job & {
        environment?: { name: string; deployment: boolean };
        if?: string;
      };
      assert.deepEqual(
        job.environment,
        { name: "admin-ops", deployment: false },
        `${file} requires admin-ops`
      );
      assert.equal(job.if, "github.ref == 'refs/heads/main'", `${file} requires main`);
      continue;
    }
    if (kind === "operation") {
      assert.deepEqual(Object.keys(triggers), ["workflow_dispatch"], `${file} must be manual-only`);
      assert.deepEqual(
        Object.keys(workflow.jobs ?? {}),
        ["manage"],
        `${file} has one controlled operations job`
      );
      const job = workflow.jobs?.manage as Job & {
        environment?: { name: string; deployment: boolean };
        if?: string;
      };
      assert.deepEqual(
        job.environment,
        { name: "ai-gateway-ops", deployment: false },
        `${file} requires ai-gateway-ops`
      );
      assert.equal(job.if, "github.ref == 'refs/heads/main'", `${file} requires main`);
      continue;
    }
    if (kind !== "entry") {
      assert.equal("workflow_dispatch" in triggers, false, `${file} must not be started by hand`);
      continue;
    }
    assert.ok(
      "workflow_dispatch" in triggers,
      `${file} is an entry and declares workflow_dispatch`
    );
    assert.ok("repository_dispatch" in triggers, `${file} is an entry automation can also start`);
    const manual = triggers.workflow_dispatch as { inputs?: Record<string, unknown> } | null;
    const inputs = Object.entries(manual?.inputs ?? {});
    assert.ok(inputs.length > 0, `${file} asks for what to run`);
    for (const [name, input] of inputs) {
      const description = (input as { description?: unknown }).description;
      assert.equal(typeof description, "string", `${file} input ${name} has a description`);
    }
  }
});

test("the reconciler wakes on main pushes and run-intake, not only on the schedule", async () => {
  const intake = (await workflows()).find(({ file }) => file === "intake.yml");
  assert.ok(intake);
  const triggers = intake.workflow.on ?? {};
  assert.deepEqual((triggers.repository_dispatch as { types?: unknown }).types, ["run-intake"]);
  assert.deepEqual((triggers.push as { branches?: unknown }).branches, ["main"]);
});

test("workflows grant no write permission at the workflow level", async () => {
  for (const { file, workflow } of await workflows()) {
    if (classOf(file) === "reusable") continue;
    assert.notEqual(workflow.permissions, undefined, `${file} declares its permissions`);
    assert.equal(
      hasWrite(workflow.permissions),
      false,
      `${file} grants write at the workflow level; grant it on the job that writes`
    );
  }
});

test("every job has a timeout, and every action is pinned to a full commit SHA", async () => {
  for (const { file, workflow } of await workflows()) {
    for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
      if (typeof job.uses === "string") {
        assert.match(job.uses, /^\.\/\.github\/workflows\/[a-z0-9-]+\.yml$/, `${file} ${name}`);
        continue;
      }
      assert.equal(typeof job["timeout-minutes"], "number", `${file} job ${name} has a timeout`);
      for (const step of job.steps ?? []) {
        if (typeof step.uses !== "string" || step.uses.startsWith("./")) continue;
        assert.match(step.uses, /@[0-9a-f]{40}$/, `${file} job ${name} pins ${step.uses}`);
      }
    }
  }
});

test("every started workflow bounds its concurrency", async () => {
  for (const { file, workflow } of await workflows()) {
    if (classOf(file) === "reusable") continue;
    const jobs = Object.values(workflow.jobs ?? {});
    assert.ok(
      workflow.concurrency !== undefined || jobs.some((job) => job.concurrency !== undefined),
      `${file} declares a concurrency group`
    );
  }
});

test("Action Worker never runs pull request code with its secrets", async () => {
  for (const { file, workflow } of await workflows()) {
    assert.equal("pull_request_target" in (workflow.on ?? {}), false, file);
  }
});
