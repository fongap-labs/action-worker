from __future__ import annotations

from pathlib import Path
import re

import pytest

import kit_target

pytestmark = pytest.mark.main_layout


def _read_target(path: str) -> str:
    return (Path(kit_target.target_root()) / path).read_text(encoding="utf-8")


def test_cordis_access_error_stack_creation_is_lazy() -> None:
    source = _read_target("vendor/cordis/src/reflect.ts")
    match = re.search(
        r"function createAccessError\(message: string\): Error \{(?P<body>[\s\S]*?)\n\}",
        source,
    )
    assert match is not None
    body = match.group("body")
    assert "Object.create(Error.prototype)" in body
    assert "error.message = message" in body
    assert "const error = Object.create(Error.prototype)" in source
    assert "new Error(" not in body
    assert ".stack" not in body
    assert "createAccessError(`cannot get property" in source
    assert "createAccessError(`cannot set property" in source
    assert source.count("enhanceAccessError(e)") == 2


def test_tool_rows_share_one_host_reset_listener() -> None:
    source = _read_target("packages/client/ui-tool/src/client/apply.ts")
    assert source.count("ctx.on('connection/reset'") == 1
    assert "const hostListeners = new Set<() => void>()" in source
    assert "for (const listener of [...hostListeners]) listener()" in source
    assert "hostListeners.add(listener)" in source
    assert "hostListeners.delete(listener)" in source
