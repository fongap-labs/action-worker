import { trustedPaths } from "./trusted-change-set.ts";

export type SharedChangeSet = {
  changed_files: string[];
  acmr_paths: string[];
  acmrt_paths: string[];
  acr_paths: string[];
  acmrd_paths: string[];
};

export function sharedChangeSet(value: unknown): SharedChangeSet {
  return {
    changed_files: trustedPaths(value, "changed_files"),
    acmr_paths: trustedPaths(value, "acmr_paths"),
    acmrt_paths: trustedPaths(value, "acmrt_paths"),
    acr_paths: trustedPaths(value, "acr_paths"),
    acmrd_paths: trustedPaths(value, "acmrd_paths"),
  };
}
