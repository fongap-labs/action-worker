// The target repository migrates its own tooling between .mjs and .ts over
// time. Pack suites must pass on both the base and the head revision of such a
// migration, so resolve whichever layout is checked out instead of pinning one
// extension. Only the target's scripts/ directory is consulted.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { targetRoot } from '#kit/target.mjs';

const SOURCE_EXTENSIONS = ['.ts', '.mjs'];

/**
 * @param {string} name Script stem without an extension, e.g. "migrations-check".
 * @returns {string} Absolute path inside the target checkout.
 */
export function targetScript(name) {
  for (const extension of SOURCE_EXTENSIONS) {
    const file = join(targetRoot, 'scripts', name + extension);
    if (existsSync(file)) return file;
  }
  throw new Error(`target script is missing: scripts/${name}.[ts|mjs]`);
}
