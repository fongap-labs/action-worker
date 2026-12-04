"""Run Delta's independently tested Python packages against the pinned source checkout."""

from __future__ import annotations

import os
import subprocess
import sys

from kit_target import target_root


def test_delta_product_python_suite() -> None:
    target = target_root()
    environment = os.environ.copy()
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            "packages/python_runtime/tests",
            "packages/explore_pack/tests",
            "packages/office_worker/tests",
        ],
        cwd=target,
        env=environment,
        check=False,
        text=True,
        capture_output=True,
        timeout=240,
    )
    assert result.returncode == 0, f"{result.stdout}\n{result.stderr}"
