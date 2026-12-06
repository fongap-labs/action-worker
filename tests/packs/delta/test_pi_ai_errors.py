from __future__ import annotations

import subprocess

import pytest
from kit_target import target_root


def test_pi_ai_error_classification_prefers_explicit_http_status() -> None:
    target = target_root()
    stream = target.joinpath("packages/llm/llm-pi-ai/src/stream.ts")
    if not stream.is_file():
        pytest.skip("Delta has not introduced the pi-ai LLM adapter")

    script = """
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const targetRoot = process.argv[1];
const { mapStopReason } = await import(pathToFileURL(join(
  targetRoot,
  'packages/llm/llm-pi-ai/src/stream.ts',
)).href);

function classify(errorMessage) {
  const finish = mapStopReason({
    role: 'assistant',
    api: 'mistral',
    provider: 'mistral',
    model: 'mistral-small',
    timestamp: 0,
    content: [],
    stopReason: 'error',
    errorMessage,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
    },
  });
  assert.equal(finish.kind, 'error');
  return finish.failure.code;
}

assert.equal(classify('503 insufficient_quota'), 'SERVER');
assert.equal(
  classify('Mistral API error (503): upstream returned 401 insufficient_quota'),
  'SERVER',
);
assert.equal(
  classify('Mistral API error (503): invalid_request_error'),
  'SERVER',
);
assert.equal(
  classify('Mistral API error (401): insufficient_quota'),
  'AUTH',
);
assert.equal(
  classify('Mistral API error (403): insufficient_quota'),
  'AUTH',
);
assert.equal(
  classify('Mistral API error (413): insufficient_quota'),
  'INVALID_REQUEST',
);
assert.equal(
  classify('Mistral API error (429): invalid_request_error'),
  'RATE_LIMIT',
);
assert.equal(
  classify('Mistral API error (400): insufficient_quota'),
  'INVALID_REQUEST',
);
assert.equal(
  classify('Mistral API error (402): invalid_request_error'),
  'QUOTA',
);
assert.equal(
  classify('Mistral API error (408): insufficient_quota'),
  'TIMEOUT',
);
"""
    run = subprocess.run(
        ["node", "--experimental-strip-types", "--input-type=module", "-e", script, str(target)],
        cwd=target,
        capture_output=True,
        text=True,
        timeout=45,
        check=False,
    )
    assert run.returncode == 0, (
        "Delta pi-ai HTTP status classification regression failed: "
        f"stdout={run.stdout[-1000:]} stderr={run.stderr[-2000:]}"
    )
