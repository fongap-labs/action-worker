// Both GitHub state publication paths and the maintenance command use this
// single ref namespace. A stale or unreadable ref is never treated as free.
export const STATE_MAINTENANCE_TAG_PREFIX = "aw-state-maintenance-";
export const STATE_MAINTENANCE_REF_PREFIX = `refs/tags/${STATE_MAINTENANCE_TAG_PREFIX}`;
export const STATE_MAINTENANCE_LOCK_REF = `${STATE_MAINTENANCE_REF_PREFIX}lock`;

export function maintenanceLockEndpoint(repository: string): string {
  return `repos/${repository}/git/matching-refs/tags/${STATE_MAINTENANCE_TAG_PREFIX}`;
}

export function stateMaintenanceIsFree(refs: unknown): boolean {
  return Array.isArray(refs) && refs.length === 0;
}
