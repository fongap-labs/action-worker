from __future__ import annotations

import os
import subprocess
from pathlib import Path

import pytest

from kit_target import target_root

pytestmark = pytest.mark.main_layout


def test_side_chat_regressions(tmp_path: Path) -> None:
    target = target_root()
    runner = Path(__file__).parent / "side-chat" / "run-side-chat-tests.mjs"
    environment = {
        name: value
        for name in ("PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC")
        if (value := os.environ.get(name))
    }
    environment.update(
        {
            "APPDATA": str(tmp_path / "AppData" / "Roaming"),
            "CENTRAL_TEST_TARGET_ROOT": str(target),
            "CI": "1",
            "HOME": str(tmp_path),
            "LOCALAPPDATA": str(tmp_path / "AppData" / "Local"),
            "NO_COLOR": "1",
            "TEMP": str(tmp_path),
            "TMP": str(tmp_path),
            "TMPDIR": str(tmp_path),
            "USERPROFILE": str(tmp_path),
        }
    )
    run = subprocess.run(
        ["node", str(runner), str(target)],
        cwd=target,
        env=environment,
        capture_output=True,
        text=True,
        timeout=240,
        check=False,
    )
    assert run.returncode == 0, (
        "Delta Side Chat regressions failed: "
        f"stdout={run.stdout[-3000:]!r}; stderr={run.stderr[-3000:]!r}"
    )
