from __future__ import annotations

import subprocess

import pytest

from kit_target import target_root

pytestmark = pytest.mark.main_layout


def test_repository_reference_scanner_preserves_history_and_trusted_pins() -> None:
    target = target_root()
    source = target / "scripts" / "verify-repository-references.ts"
    assert source.is_file(), "Delta repository reference scanner is missing"

    script = r"""
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const target = process.argv[1];
const scannerUrl = pathToFileURL(join(target, 'scripts/verify-repository-references.ts'));
const { findRepositoryReferences } = await import(scannerUrl.href);
const commit = 'a123456789012345678901234567890123456789';
const commits = new Set([commit]);
const expectedReference = [{ file: 'README.md', line: 1, kind: 'commit-hash' }];

assert.deepEqual(
  findRepositoryReferences(
    'CHANGELOG.md',
    '## [Unreleased]\n- raw ' + commit + '\n## [1.0.0]\n- released ' + commit,
    commits,
  ),
  [{ file: 'CHANGELOG.md', line: 2, kind: 'commit-hash' }],
);
assert.deepEqual(
  findRepositoryReferences('CHANGELOG.md', '# Changelog\n- raw ' + commit, commits),
  [{ file: 'CHANGELOG.md', line: 2, kind: 'commit-hash' }],
);
assert.deepEqual(
  findRepositoryReferences('README.md', 'https://github.com/fongap-labs/delta/commit/' + commit, commits),
  [],
);
assert.deepEqual(
  findRepositoryReferences('README.md', 'https://example.invalid/commit/' + commit, commits),
  expectedReference,
);

const pin = 'a'.repeat(40);
const pinSet = new Set([pin]);
assert.deepEqual(
  findRepositoryReferences('upstream.lock.json', '  "commit": "' + pin + '",', pinSet),
  [],
);
assert.deepEqual(
  findRepositoryReferences('upstream.lock.json', '  "evidence": "' + pin + '",', pinSet),
  [{ file: 'upstream.lock.json', line: 1, kind: 'commit-hash' }],
);

const quote = String.fromCharCode(39);
assert.deepEqual(
  findRepositoryReferences(
    'scripts/delta-verify.mjs',
    '  || lock.upstream?.commit !== ' + quote + pin + quote,
    pinSet,
  ),
  [],
);
assert.deepEqual(
  findRepositoryReferences('scripts/delta-verify.mjs', 'const unrelated = ' + quote + pin + quote, pinSet),
  [{ file: 'scripts/delta-verify.mjs', line: 1, kind: 'commit-hash' }],
);
"""
    run = subprocess.run(
        [
            "node",
            "--experimental-strip-types",
            "--input-type=module",
            "-e",
            script,
            str(target),
        ],
        cwd=target,
        capture_output=True,
        text=True,
        timeout=45,
        check=False,
    )
    assert run.returncode == 0, (
        "Delta repository reference policy failed: "
        f"stdout={run.stdout[-1000:]} stderr={run.stderr[-2000:]}"
    )
