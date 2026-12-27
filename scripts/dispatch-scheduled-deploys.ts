import { runtimeOperationFence, withDispatchControlReceipt } from "./global-operation-control.ts";
import { createHash } from "node:crypto";
import {
  type BetaDeployTarget,
  parseBetaDeployTargets,
  readBetaDeployPolicy,
  resolveBetaDeployTarget,
  verifyBetaDeploySource,
} from "./beta-deploy-authorization.ts";
import { dispatchBetaPushDeploys } from "./beta-push-dispatch.ts";
import {
  assertDefaultPublicationBranch,
  defaultBranch,
  isDefaultBranch,
  isGovernedBranch,
  repositoryBranches,
  supportsChannel,
} from "./branch-publication-policy.ts";
import { hasVerifiedCiEvidence, type JsonReader, latestCiStatus } from "./ci-evidence.ts";
import { requireStatusToken } from "./control-token.ts";
import { defaultBranchCiContext, loadGateContract } from "./governance-gate-contract.ts";
import { latestCronSlot, minuteFloor, parseCronSchedule, slotKey } from "./cron-schedule.ts";
import {
  parseDeployPlan,
  resolveDeployManifestsWithTrustedEngine,
  type TrustedDeployManifestBatchResolver,
} from "./deploy-manifest.ts";
import { productPolicyKey } from "./deploy-policy-key.ts";
import {
  assertAutomaticCredentialEnvironment,
  assertNoRequiredReviewers,
  deployEventType,
  parseDeployPolicy,
} from "./dispatch-central-deploy.ts";
import {
  getGithubJsonIfExists,
  getJsonString,
  githubEnvironment,
  isJsonRecord,
  statusAwareReader,
} from "./github-api.ts";
import { prefetchDeployRepositories } from "./graphql-prefetch.ts";
import { trustedIntakeTarget } from "./intake-event-scope.ts";
import { type ContentReader, discoverProducts } from "./product-discovery.ts";
import { readRepositoryPolicyText, repositoriesForCapability } from "./repository-policy.ts";
import {
  appendLines,
  CliError,
  handleError,
  isMain,
  parseJson,
  readJson,
  runCommand,
} from "./runtime-command.ts";
import {
  dispatchWithReservation,
  shouldSkipScheduledSlot,
  hasScheduledDispatchForSlot,
  writeScheduledDispatchStatus,
} from "./scheduled-dispatch-statuses.ts";
import { assertExistingCredentialEnvironment } from "./deploy-credential.ts";

export type ScheduledDeployTarget = {
  repository: string;
  // The product directory name, or the empty string for the root layout.
  product: string;
  environment: string;
  source_branch?: string;
  // The cron expressions of the environment's schedule.
  schedule: readonly string[];
};

type DeployResult = {
  repository: string;
  product: string;
  environment: string;
  slot_utc: string;
  slot_beijing: string;
  commit: string;
  result: string;
};

export type ScheduledDeploy = ScheduledDeployTarget & {
  head_sha: string;
  // The slot is the UTC minute of the latest firing, as slotKey writes it.
  slot: string;
  slot_time: Date;
};

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const shaPattern = /^[0-9a-f]{40}$/;
const scheduleContextPrefix = "Deploy Schedule/";

// The same bounds as task schedules: a slot up to 12 hours late still runs once.
export const defaultLookbackMinutes = 720;
export const maxLookbackMinutes = 1440;

/** The beta line of a repository: a non-default governed branch declaring the beta channel. */
function betaBranchName(repository: string): string | undefined {
  return repositoryBranches(repository).find(
    (record) => !record.isDefault && record.channels.includes("beta")
  )?.branch;
}

function isBetaSource(deploy: Pick<ScheduledDeploy, "repository" | "source_branch">): boolean {
  return (
    deploy.source_branch !== undefined &&
    !isDefaultBranch(deploy.repository, deploy.source_branch) &&
    supportsChannel(deploy.repository, deploy.source_branch, "beta")
  );
}

// The dedupe status names the product only when there is one, so the root layout keeps
// "Deploy Schedule/<environment>" and a product keeps "Deploy Schedule/<product>/<environment>".
export function scheduleContext(product: string, environment: string): string {
  return product === ""
    ? `${scheduleContextPrefix}${environment}`
    : `${scheduleContextPrefix}${product}/${environment}`;
}

export function scheduleDescription(slot: string): string {
  return `Deploy dispatched for ${slot}`;
}

function scheduleReservationDescription(slot: string): string {
  return `Deploy dispatch reserved for ${slot}`;
}

/**
 * The latest firing of any of the schedules within the lookback. Only that slot is dispatched, so a
 * late run never replays several missed firings of one environment.
 */
export function latestScheduledSlot(
  schedules: readonly string[],
  now: Date,
  lookbackMinutes: number
): Date | null {
  let latest: Date | null = null;
  for (const cron of schedules) {
    const matched = latestCronSlot(
      parseCronSchedule(cron, "Deploy schedule"),
      now,
      lookbackMinutes
    );
    if (matched && (latest === null || matched.getTime() > latest.getTime())) {
      latest = matched;
    }
  }
  return latest;
}

// Every product environment of one repository whose manifest declares a schedule, read at HEAD.
export async function scheduledDeployTargets(
  reader: ContentReader,
  repository: string,
  sha: string,
  controlRepository: string,
  betaTargets?: ReadonlyMap<string, BetaDeployTarget>,
  sourceBranch = betaTargets ? betaBranchName(repository) : undefined,
  resolveManifests?: TrustedDeployManifestBatchResolver,
  runnerPolicyValue?: unknown
): Promise<ScheduledDeployTarget[]> {
  const discovery = await discoverProducts(reader, repository, sha);
  const targets: ScheduledDeployTarget[] = [];
  for (const product of discovery.products) {
    const text = product.files["deploy.json"];
    if (text === undefined) {
      continue;
    }
    const environments = resolveManifests
      ? await resolveManifests(repository, sha, runnerPolicyValue, product.name)
      : parseDeployPlan(text, repository).environments;
    for (const environment of environments) {
      if (betaTargets) {
        const grant = betaTargets.get(productPolicyKey(repository, product.name));
        if (
          sourceBranch === undefined ||
          environment.environment !== "beta" ||
          grant?.allow_schedule !== true
        ) {
          continue;
        }
      } else if (environment.environment === "beta") {
        continue;
      }

      if (betaTargets) {
        const grant = betaTargets.get(productPolicyKey(repository, product.name));
        const automatic = environment.push_paths !== null;
        if (
          !grant ||
          (automatic && grant.allow_push !== true)
        ) {
          continue;
        }
      } else if (environment.declares_triggers) {
        await assertNoRequiredReviewers(reader, controlRepository, environment.environment);
      }
      if (environment.schedule.length > 0) {
        targets.push({
          repository,
          product: product.name,
          environment: environment.environment,
          ...(betaTargets && sourceBranch ? { source_branch: sourceBranch } : {}),
          schedule: [...environment.schedule],
        });
      }
    }
  }
  return targets;
}

// Each authorized channel schedules its current head, never the other branch or an older head.
export async function resolveScheduledDeploys(
  policyValue: unknown,
  now: Date,
  lookbackMinutes: number,
  controlRepository: string,
  reader: ContentReader,
  onlyRepository = "",
  betaPolicy?: unknown,
  resolveManifests?: TrustedDeployManifestBatchResolver,
  runnerPolicyValue?: unknown
): Promise<ScheduledDeploy[]> {
  const repositories = repositoriesForCapability(policyValue, "deploy").filter(
    (repository) =>
      repository !== controlRepository && (!onlyRepository || repository === onlyRepository)
  );
  const betaTargets =
    betaPolicy === undefined
      ? new Map<string, BetaDeployTarget>()
      : parseBetaDeployTargets(betaPolicy);
  const deploys: ScheduledDeploy[] = [];
  for (const repository of repositories) {
    const metadata = await reader.get(`repos/${repository}`);
    const defaultBranch = getJsonString(metadata, "default_branch");
    assertDefaultPublicationBranch(repository, defaultBranch);
    const commit = await reader.get(`repos/${repository}/commits/${defaultBranch}`);
    const headSha = getJsonString(commit, "sha");
    if (!shaPattern.test(headSha)) {
      throw new CliError(`Repository default head SHA is invalid: ${repository}.`, 65);
    }
    for (const target of await scheduledDeployTargets(
      reader,
      repository,
      headSha,
      controlRepository,
      undefined,
      undefined,
      resolveManifests,
      runnerPolicyValue
    )) {
      const slot = latestScheduledSlot(target.schedule, now, lookbackMinutes);
      if (!slot) {
        continue;
      }
      deploys.push({ ...target, head_sha: headSha, slot: slotKey(slot), slot_time: slot });
    }
    if (
      ![...betaTargets].some(
        ([key, grant]) =>
          (key === repository || key.startsWith(repository + "/")) && grant.allow_schedule === true
      )
    ) {
      continue;
    }
    const betaBranch = betaBranchName(repository);
    if (
      !isJsonRecord(metadata) ||
      metadata.private !== false ||
      metadata.full_name !== repository ||
      !isGovernedBranch(repository, getJsonString(metadata, "default_branch")) ||
      betaBranch === undefined
    ) {
      continue;
    }
    const beta = await getGithubJsonIfExists(`repos/${repository}/commits/${betaBranch}`, (path) =>
      reader.get(path)
    );
    if (beta === undefined) continue;
    const betaSha = getJsonString(beta, "sha");
    if (!shaPattern.test(betaSha)) throw new CliError("Beta deploy source HEAD is invalid.", 65);
    for (const target of await scheduledDeployTargets(
      reader,
      repository,
      betaSha,
      controlRepository,
      betaTargets,
      betaBranch,
      resolveManifests,
      runnerPolicyValue
    )) {
      const slot = latestScheduledSlot(target.schedule, now, lookbackMinutes);
      if (slot) deploys.push({ ...target, head_sha: betaSha, slot: slotKey(slot), slot_time: slot });
    }
  }
  return deploys.sort(
    (left, right) =>
      left.repository.localeCompare(right.repository) ||
      left.product.localeCompare(right.product) ||
      left.environment.localeCompare(right.environment)
  );
}

/**
 * A slot is recorded on the default-branch head of the slot time or a later one, so look at every
 * one of those heads. A new commit does not make an already dispatched slot run again.
 */
export async function wasScheduledDeployDispatched(
  deploy: ScheduledDeploy,
  get: (path: string) => Promise<unknown>
): Promise<boolean> {
  return hasScheduledDispatchForSlot(
    {
      repository: deploy.repository,
      head_sha: deploy.head_sha,
      context: scheduleContext(deploy.product, deploy.environment),
      slot: deploy.slot,
    },
    [
      { state: "pending", description: scheduleReservationDescription(deploy.slot) },
      { state: "success", description: scheduleDescription(deploy.slot) },
    ],
    get
  );
}
/**
 * The scheduled deploy waits for no one: it dispatches only when the default branch already has a
 * verified successful CI Evidence. A red or pending head is skipped for this run.
 */
export async function mainCiVerdict(
  reader: JsonReader,
  repository: string,
  sha: string,
  controlRepository: string
): Promise<{ passed: boolean; reason: string }> {
  const response = await reader.get(`repos/${repository}/commits/${sha}/status`);
  const context = defaultBranchCiContext(loadGateContract(), repository, controlRepository);
  const state = getJsonString(latestCiStatus(response, context), "state") || "missing";
  if (state !== "success") {
    return { passed: false, reason: `main CI is ${state}` };
  }
  const verified = await hasVerifiedCiEvidence(reader, response, {
    controlRepository,
    targetRepository: repository,
    targetSha: sha,
    expectedBranch: defaultBranch(repository),
    runAttempts: 1,
    retryDelayMs: 0,
  });
  if (!verified) {
    return {
      passed: false,
      reason: "CI Evidence was not produced by a successful Action Worker CI run",
    };
  }
  return { passed: true, reason: "CI Evidence verified" };
}

export function scheduledDeployRequestBody(deploy: ScheduledDeploy, eventType: string): string {
  const identity = createHash("sha256")
    .update(
      `${deploy.repository}\n${deploy.product}\n${deploy.environment}\n${deploy.slot}\n${deploy.head_sha}`
    )
    .digest("hex")
    .slice(0, 32);
  return JSON.stringify({
    event_type: eventType,
    client_payload: {
      schema_version: "1",
      request_id: `deploy-schedule-${identity}`,
      source_repository: deploy.repository,
      source_sha: deploy.head_sha,
      ...(isBetaSource(deploy) ? { source_branch: deploy.source_branch } : {}),
      product: deploy.product,
      environment: deploy.environment,
      trigger: "schedule",
    },
  });
}

// The run summary shows the slot in UTC and in Beijing time (UTC+8, without daylight saving).
export function utcText(value: Date): string {
  return `${value.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function beijingText(value: Date): string {
  const shifted = new Date(value.getTime() + 8 * 60 * 60_000);
  return `${shifted.toISOString().slice(0, 16).replace("T", " ")} Beijing time`;
}

async function reserveDispatch(deploy: ScheduledDeploy, token: string): Promise<void> {
  await writeScheduledDispatchStatus(
    {
      repository: deploy.repository,
      head_sha: deploy.head_sha,
      context: scheduleContext(deploy.product, deploy.environment),
    },
    token,
    "pending",
    scheduleReservationDescription(deploy.slot)
  );
}

async function markDispatched(deploy: ScheduledDeploy, token: string): Promise<void> {
  await writeScheduledDispatchStatus(
    {
      repository: deploy.repository,
      head_sha: deploy.head_sha,
      context: scheduleContext(deploy.product, deploy.environment),
    },
    token,
    "success",
    scheduleDescription(deploy.slot)
  );
}

async function dispatchDeploy(
  controlRepository: string,
  token: string,
  body: string
): Promise<void> {
  await runCommand(
    "gh",
    ["api", "--method", "POST", `repos/${controlRepository}/dispatches`, "--input", "-"],
    {
      env: githubEnvironment(token),
      input: body,
      timeoutMs: 30_000,
      maxBuffer: 1024 * 1024,
    }
  );
}

async function main(): Promise<void> {
  const controlReceipt = process.env.AW_GLOBAL_CONTROL_RECEIPT;
  const beforePrivilege = runtimeOperationFence("scheduler-dispatch");
  const policyRaw = readRepositoryPolicyText() ?? "";
  const controlToken = process.env.AW_CONTROL_TOKEN ?? "";
  const statusToken = requireStatusToken();
  const ingressToken = process.env.AW_DISPATCH_API_TOKEN ?? "";
  const controlRepository = process.env.AW_CONTROL_REPOSITORY ?? "";
  const lookbackRaw =
    process.env.DEPLOY_SCHEDULE_LOOKBACK_MINUTES ?? String(defaultLookbackMinutes);
  const lookbackMinutes = Number(lookbackRaw);

  if (!policyRaw || !controlToken || !ingressToken || !repositoryPattern.test(controlRepository)) {
    throw new CliError(
      "AW_REPOSITORY_POLICY, AW_CONTROL_TOKEN, AW_DISPATCH_API_TOKEN, and AW_CONTROL_REPOSITORY are required.",
      64
    );
  }
  if (
    !Number.isInteger(lookbackMinutes) ||
    lookbackMinutes < 1 ||
    lookbackMinutes > maxLookbackMinutes
  ) {
    throw new CliError(
      `DEPLOY_SCHEDULE_LOOKBACK_MINUTES must be between 1 and ${maxLookbackMinutes}.`,
      64
    );
  }

  const now = new Date();
  const baseReader = statusAwareReader(
    process.env.GITHUB_API_URL ?? "https://api.github.com",
    controlToken,
    statusToken
  );
  const policy = parseJson(policyRaw, "AW_REPOSITORY_POLICY must be valid JSON.", 65);
  const target = trustedIntakeTarget(policy, process.env.AW_INTAKE_TARGET_REPOSITORY ?? "");
  let reader = baseReader;
  try {
    const scoped = repositoriesForCapability(policy, "deploy").filter(
      (repository) =>
        repository !== controlRepository && (!target || repository === target)
    );
    reader = (await prefetchDeployRepositories(baseReader, scoped)).reader;
  } catch {
    console.warn("::notice::GraphQL deploy prefetch unavailable; using REST reads.");
  }
  const eventType = deployEventType(
    parseDeployPolicy(await readJson("policies/deploy.json")),
    "source-script"
  );
  const betaPolicy = readBetaDeployPolicy();
  const runnerPolicy = await readJson("policies/runner.json");

  const deploys = await resolveScheduledDeploys(
    policy,
    now,
    lookbackMinutes,
    controlRepository,
    reader,
    target,
    betaPolicy,
    resolveDeployManifestsWithTrustedEngine,
    runnerPolicy
  );
  const results: DeployResult[] = [];
  let dispatched = 0;
  const notBefore = deploys.length > 0 ? await beforePrivilege.notBefore() : undefined;
  for (const deploy of deploys) {
    const label = {
      repository: deploy.repository,
      product: deploy.product || "(root)",
      environment: deploy.environment,
      slot_utc: utcText(deploy.slot_time),
      slot_beijing: beijingText(deploy.slot_time),
      commit: deploy.head_sha,
    };
    if (shouldSkipScheduledSlot(deploy.slot_time.getTime(), notBefore)) {
      results.push({ ...label, result: "SKIPPED_BEFORE_GENERATION" });
      continue;
    }
    if (await wasScheduledDeployDispatched(deploy, (path) => reader.get(path))) {
      results.push({ ...label, result: "skipped (already dispatched)" });
      continue;
    }
    let verdict: { passed: boolean; reason: string };
    if (isBetaSource(deploy)) {
      try {
        await verifyBetaDeploySource(
          reader,
          deploy.repository,
          deploy.head_sha,
          controlRepository,
          undefined,
          deploy.source_branch
        );
        verdict = { passed: true, reason: "Beta branch CI evidence verified" };
      } catch (error) {
        if (!(error instanceof CliError)) throw error;
        verdict = { passed: false, reason: "Beta source proof is not verified" };
      }
    } else {
      verdict = await mainCiVerdict(reader, deploy.repository, deploy.head_sha, controlRepository);
    }
    if (!verdict.passed) {
      results.push({
        ...label,
        result: `skipped (${verdict.reason}; the slot is retried while it is in the lookback)`,
      });
      continue;
    }
    if (isBetaSource(deploy)) {
      // Beta schedules submit a deployment request, not an approval. Existing reviewers stay.
      const grant = resolveBetaDeployTarget(betaPolicy, deploy.repository, deploy.product);
      await assertExistingCredentialEnvironment(
        reader,
        controlRepository,
        grant.credential_environment
      );
    } else {
      await assertAutomaticCredentialEnvironment(
        reader,
        controlRepository,
        deploy.repository,
        deploy.product,
        deploy.environment,
        controlToken
      );
    }
    await dispatchWithReservation(
      () => reserveDispatch(deploy, statusToken),
      () =>
        dispatchDeploy(
          controlRepository,
          ingressToken,
          withDispatchControlReceipt(scheduledDeployRequestBody(deploy, eventType), controlReceipt)
        ),
      () => markDispatched(deploy, statusToken),
      beforePrivilege
    );
    dispatched += 1;
    results.push({ ...label, result: "dispatched" });
  }

  const pushCount = await dispatchBetaPushDeploys({
    reader,
    repositoryPolicy: policy,
    betaPolicy,
    controlRepository,
    onlyRepository: target,
    eventType,
    statusToken,
    resolveManifests: resolveDeployManifestsWithTrustedEngine,
    runnerPolicy,
    dispatch: (body) => dispatchDeploy(controlRepository, ingressToken, withDispatchControlReceipt(body, controlReceipt)),
    beforePrivilege,
  });
  await appendLines(process.env.GITHUB_STEP_SUMMARY, [
    "## Scheduled deploys",
    "",
    `- Now: ${utcText(minuteFloor(now))} / ${beijingText(minuteFloor(now))}`,
    `- Lookback: ${lookbackMinutes} minutes`,
    `- Due: ${deploys.length}; dispatched: ${dispatched}`,
    `- Beta push requests dispatched: ${pushCount}`,
    ...results.map(
      (item) =>
        `- ${item.repository} ${item.product} ${item.environment}: slot ${item.slot_utc} / ${item.slot_beijing} at ${item.commit.slice(0, 12)} — ${item.result}`
    ),
  ]);
  console.log(
    JSON.stringify({
      now: minuteFloor(now).toISOString(),
      lookback_minutes: lookbackMinutes,
      due: deploys.length,
      dispatched,
      beta_push_dispatched: pushCount,
      results,
    })
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
