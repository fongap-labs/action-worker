from __future__ import annotations

import subprocess

import pytest

from kit_target import target_root

pytestmark = pytest.mark.main_layout


def test_shell_background_outcome_classifies_infrastructure_failures() -> None:
    target = target_root()
    sources = {
        "bash": target.joinpath("packages/shell/tool-bash/src/background.ts"),
        "pwsh": target.joinpath("packages/shell/tool-pwsh/src/background.ts"),
    }
    executors = [
        target.joinpath("packages/shell/bash-local/src/index.ts"),
        target.joinpath("packages/shell/pwsh-local/src/index.ts"),
    ]
    assert all(path.is_file() for path in (*sources.values(), *executors)), (
        "Delta shell background outcome sources are missing"
    )

    script = r"""
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const target = process.argv[1];
const sandboxUrl = 'data:text/javascript,' + encodeURIComponent(
  'export const escalationHintMarker = () => "[hint]"; export const sandboxDenialMarker = () => "[denied]";',
);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-sandbox') {
      return { url: sandboxUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

function settledProcess(overrides = {}) {
  return {
    status: 'completed',
    exitCode: 0,
    signal: null,
    ...overrides,
  };
}

for (const shell of ['bash', 'pwsh']) {
  const background = await import(pathToFileURL(
    join(target, 'packages/shell/tool-' + shell + '/src/background.ts'),
  ).href);
  const spawnFailure = background.processOutcome(settledProcess({
    status: 'killed',
    exitCode: null,
    providerFailure: 'spawn',
  }));
  assert.deepEqual(spawnFailure, {
    status: 'failed',
    detail: 'subprocess provider failed before reporting an outcome',
  });

  const sandboxFailure = background.processOutcome(settledProcess({
    exitCode: 1,
    sandbox: { mode: 'read-only', denied: false, runnerFailed: true },
  }));
  assert.equal(sandboxFailure.status, 'failed');
  assert.match(sandboxFailure.detail, /sandbox runner itself failed under read-only mode/u);

  assert.deepEqual(background.processOutcome(settledProcess({ exitCode: 3 })), {
    status: 'completed',
    detail: 'exit code: 3',
    exitCode: 3,
  });
  assert.deepEqual(background.processOutcome(settledProcess({
    status: 'killed',
    exitCode: null,
    signal: 'SIGTERM',
  })), {
    status: 'killed',
    detail: 'signal: SIGTERM',
  });
}

for (const path of [
  'packages/shell/bash-local/src/index.ts',
  'packages/shell/pwsh-local/src/index.ts',
]) {
  const source = await readFile(join(target, path), 'utf8');
  assert.match(source, /proc\.providerFailure = 'spawn'/u);
}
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
        "Delta shell background outcome contract failed: "
        f"stdout={run.stdout[-1000:]} stderr={run.stderr[-2000:]}"
    )
