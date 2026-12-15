import { CliError, handleError, isMain } from "./runtime-command.ts";
import { verifyPrivateDocsBootstrap } from "./delta-docs-bootstrap.ts";

// The executable CI plan is resolved by aw-engine private-ci-plan. This entry
// point remains only for the shared documentation-bootstrap verifier until
// delta-docs-bootstrap itself moves into the Rust engine.
async function main(): Promise<void> {
  if (process.argv[2] === "--verify-docs" || process.argv[2] === "--verify-docs-ref") {
    const isRefCheck = process.argv[2] === "--verify-docs-ref";
    if (isRefCheck !== (process.env.CENTRAL_CI_PR_NUMBER === "0")) {
      throw new CliError("Private docs CI mode does not match the verified event.", 65);
    }
    const [target = "", control = ""] = process.argv.slice(3);
    verifyPrivateDocsBootstrap(
      target,
      control,
      process.env.CENTRAL_CI_BASE_SHA ?? "",
      process.env.CENTRAL_CI_HEAD_SHA ?? "",
      process.env.CENTRAL_CI_SHARD ?? "",
      !isRefCheck
    );
    return;
  }
  throw new CliError(
    "Usage: private-ci-plan.ts <--verify-docs|--verify-docs-ref> <target> <control>",
    64
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
