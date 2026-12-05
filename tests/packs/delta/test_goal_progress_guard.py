from __future__ import annotations

import subprocess

from kit_target import target_root


def test_goal_progress_guard_stops_three_identical_rounds() -> None:
    target = target_root()
    helper = target.joinpath(
        "packages/goal/goal-round-driver/src/goal-progress-guard.ts"
    )
    assert helper.is_file(), "Goal progress guard source is missing"

    script = """
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const {
  fingerprintGoalResponse,
  observeGoalResponse,
  MAX_IDENTICAL_NO_PROGRESS_ROUNDS,
} = await import(pathToFileURL(process.argv[1]).href);

const response = [{ type: 'text', text: 'The same visible answer.' }];
const responseHash = fingerprintGoalResponse(response, false);
assert.ok(responseHash);
assert.match(responseHash, /^[a-f0-9]{64}$/u);
assert.equal(
  fingerprintGoalResponse([{ type: 'reasoning', text: 'private' }, ...response], false),
  responseHash,
);
assert.equal(fingerprintGoalResponse([{ type: 'text', text: '  \\\\n' }], false), undefined);
assert.equal(fingerprintGoalResponse(response, true), undefined);
assert.equal(fingerprintGoalResponse([
  ...response,
  { type: 'tool-call', id: 'call-1', name: 'read_file', arguments: '{}' },
], false), undefined);
assert.equal(fingerprintGoalResponse([
  ...response,
  { type: 'image' },
], false), undefined);

let observation;
for (const round of [1, 2, 3]) {
  observation = observeGoalResponse(observation, {
    goalId: 'goal-a',
    revision: 1,
    round,
    responseHash,
  });
  assert.equal(observation.consecutiveRounds, round);
}
assert.equal(MAX_IDENTICAL_NO_PROGRESS_ROUNDS, 3);

const changedHash = fingerprintGoalResponse(
  [{ type: 'text', text: 'A different answer.' }],
  false,
);
assert.ok(changedHash);
assert.equal(observeGoalResponse(observation, {
  goalId: 'goal-a',
  revision: 1,
  round: 4,
  responseHash: changedHash,
}).consecutiveRounds, 1);
assert.equal(observeGoalResponse(observation, {
  goalId: 'goal-b',
  revision: 1,
  round: 4,
  responseHash,
}).consecutiveRounds, 1);
assert.equal(observeGoalResponse(observation, {
  goalId: 'goal-a',
  revision: 2,
  round: 4,
  responseHash,
}).consecutiveRounds, 1);
assert.equal(observeGoalResponse(observation, {
  goalId: 'goal-a',
  revision: 1,
  round: 5,
  responseHash,
}).consecutiveRounds, 1);
"""

    run = subprocess.run(
        [
            "node",
            "--experimental-strip-types",
            "--input-type=module",
            "-e",
            script,
            str(helper),
        ],
        cwd=target,
        capture_output=True,
        text=True,
        timeout=45,
        check=False,
    )
    assert run.returncode == 0, (
        "Delta goal progress guard contract failed: "
        f"stdout={run.stdout[-1000:]} stderr={run.stderr[-2000:]}"
    )
