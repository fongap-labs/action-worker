from __future__ import annotations

import os
import subprocess
from pathlib import Path


def _run_target_suite(suite_name: str) -> None:
    pack_dir = Path(__file__).resolve().parent
    target_value = os.environ.get("CENTRAL_TEST_TARGET_ROOT")
    assert target_value, "CENTRAL_TEST_TARGET_ROOT must identify the target checkout."
    target = Path(target_value)
    assert target.is_absolute()

    result = subprocess.run(
        [
            "node",
            "--experimental-strip-types",
            "--import",
            str(pack_dir.parents[1] / "kit" / "register-target.mjs"),
            "--test",
            str(pack_dir / suite_name),
        ],
        cwd=target,
        env=os.environ.copy(),
        check=False,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, "{}\n{}".format(result.stdout, result.stderr)


def test_agent_loop_guard_contract() -> None:
    _run_target_suite("tool-loop-guard.test.mjs")


def test_agent_turn_budget_contract() -> None:
    _run_target_suite("agent-turn-budget.test.mjs")
