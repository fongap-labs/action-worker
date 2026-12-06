from __future__ import annotations

import subprocess

import pytest
from kit_target import target_root


def test_deepseek_error_classification_prefers_explicit_http_status() -> None:
    target = target_root()
    transport = target.joinpath("packages/llm/llm-deepseek/src/transport.ts")
    if not transport.is_file():
        pytest.skip("Delta has not introduced the DeepSeek LLM adapter")

    script = """
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const targetRoot = process.argv[1];
const { providerError } = await import(pathToFileURL(join(
  targetRoot,
  'packages/llm/llm-deepseek/src/transport.ts',
)).href);

const cases = [
  { status: 401, type: 'insufficient_quota', expected: 'AUTH' },
  { status: 403, type: 'insufficient_quota', expected: 'AUTH' },
  { status: 402, type: 'invalid_request_error', expected: 'QUOTA' },
  { status: 400, type: 'insufficient_quota', expected: 'INVALID_REQUEST' },
  { status: 413, type: 'insufficient_quota', expected: 'INVALID_REQUEST' },
  { status: 429, type: 'invalid_request_error', expected: 'RATE_LIMIT' },
  { status: 503, type: 'insufficient_quota', expected: 'SERVER' },
];

for (const { status, type, expected } of cases) {
  const failure = providerError({ error: { type, message: type } }, status);
  assert.equal(failure.failure.code, expected, `HTTP ${status} must override ${type}`);
}

assert.equal(
  providerError({ error: { type: 'insufficient_quota', message: 'insufficient_quota' } }, undefined).failure.code,
  'QUOTA',
);
assert.equal(
  providerError({ error: { type: 'invalid_request_error', message: 'invalid_request_error' } }, 418).failure.code,
  'INVALID_REQUEST',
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
        "Delta DeepSeek HTTP status classification regression failed: "
        f"stdout={run.stdout[-1000:]} stderr={run.stderr[-2000:]}"
    )
