import { branchNameForRole } from "../scripts/branch-publication-policy.ts";

export const stableBranch = branchNameForRole("stable");
export const developmentBranch = branchNameForRole("development");
export const betaBranch = branchNameForRole("beta");
