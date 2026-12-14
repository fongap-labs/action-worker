import { hasVerifiedCiEvidence, type JsonReader } from "./ci-evidence.ts";
import {
  nextGovernanceReceipt,
  prCiScopeDescription,
  readCurrentPrCiScope,
} from "./ci-scope-receipt.ts";
import { requireToken } from "./control-token.ts";
import { getJsonString, isJsonRecord, statusAwareReader } from "./github-api.ts";
import { prTitleFingerprint } from "./pr-title-fingerprint.ts";
import { appendLines, CliError, handleError, isMain } from "./runtime-command.ts";
import { branchNameForRole } from "./branch-publication-policy.ts";

export async function verifyNextGovernance(
  reader: JsonReader,
  repository: string,
  prNumber: number,
  headSha: string,
  baseSha: string,
  titleFingerprint: string,
  controlRepository: string
): Promise<string> {
  const betaBranch = branchNameForRole("beta");
  const scope = await readCurrentPrCiScope(reader, repository, prNumber, headSha, betaBranch);
  if (!scope || scope.baseSha !== baseSha) {
    throw new CliError("Next governance base or merge snapshot changed.", 75);
  }
  const pull = await reader.get(`repos/${repository}/pulls/${prNumber}`);
  const base = isJsonRecord(pull) && isJsonRecord(pull.base) ? pull.base : {};
  const head = isJsonRecord(pull) && isJsonRecord(pull.head) ? pull.head : {};
  if (
    !isJsonRecord(pull) ||
    pull.number !== prNumber ||
    pull.state !== "open" ||
    pull.merged !== false ||
    pull.draft !== false ||
    !isJsonRecord(base.repo) ||
    base.repo.full_name !== repository ||
    base.repo.private !== false ||
    getJsonString(base, "ref") !== betaBranch ||
    getJsonString(base, "sha") !== baseSha ||
    getJsonString(head.repo, "full_name") !== repository ||
    getJsonString(head, "sha") !== headSha ||
    prTitleFingerprint(getJsonString(pull, "title").replace(/[\r\n]/g, " ")) !== titleFingerprint
  ) {
    throw new CliError("Next governance repository, PR, or title changed.", 75);
  }
  const statuses = await reader.get(`repos/${repository}/commits/${headSha}/status`);
  if (
    !(await hasVerifiedCiEvidence(reader, statuses, {
      controlRepository,
      targetRepository: repository,
      targetSha: headSha,
      expectedPrScope: scope,
    }))
  ) {
    throw new CliError("Next governance lacks matching signed CI evidence.", 75);
  }
  const current = await readCurrentPrCiScope(reader, repository, prNumber, headSha, betaBranch);
  if (!current || prCiScopeDescription(current) !== prCiScopeDescription(scope)) {
    throw new CliError("Next governance scope changed during verification.", 75);
  }
  return nextGovernanceReceipt(scope, titleFingerprint);
}

async function main(): Promise<void> {
  const receipt = await verifyNextGovernance(
    statusAwareReader(
      process.env.GITHUB_API_URL ?? "https://api.github.com",
      requireToken("control"),
      requireToken("status")
    ),
    process.env.REPOSITORY ?? "",
    Number(process.env.PR_NUMBER ?? ""),
    process.env.HEAD_SHA ?? "",
    process.env.BASE_SHA ?? "",
    process.env.TITLE_FINGERPRINT ?? "",
    process.env.GITHUB_REPOSITORY ?? ""
  );
  await appendLines(process.env.GITHUB_OUTPUT, [`receipt=${receipt}`]);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
