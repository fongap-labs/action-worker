"""Shared Foundation pytest fixtures."""

from __future__ import annotations

import json
import os
import re
import subprocess
from pathlib import Path

import pytest

# Only these historical DSH-derived paths are covered by main_layout tests.
# Applicability follows trusted source and governance facts, not branch names.
_LEGACY_DSH_PATHS = (
    "vendor/cordis/",
    "packages/client/ui-tool/",
    "packages/client/ui-chat/",
    "packages/client/ui-conversation/",
    "packages/client/ui-subagent/",
    "packages/api/session-controller/",
    "packages/goal/goal-round-driver/",
    "packages/shell/tool-bash/",
    "packages/shell/tool-pwsh/",
    "packages/shell/bash-local/",
    "packages/shell/pwsh-local/",
    "packages/todo/tool-todo/",
    "scripts/verify-repository-references.ts",
    "apps/desktop/scripts/build-delta-release.ps1",
    "apps/desktop/scripts/verify-delta-release.mjs",
)
_NATIVE_LAYOUT_PATHS = ("crates/delta-core/Cargo.toml", "apps/desktop/src-tauri/Cargo.toml", "pyproject.toml")
_CLEAN_PRODUCT_PATHS = ("delta-baseline.json", "engine/lock.json")
_SHA = re.compile(r"[0-9a-f]{40}")


def _registered_layout(repository: str, branch: str, policy: dict) -> tuple[str, ...]:
    """Accept only registered Delta roles with positive layout evidence."""
    if repository != "fongap-labs/delta" or policy.get("schema_version") != 2:
        return ()
    repo = policy.get("repositories", {}).get(repository, {})
    entry = repo.get("governed_branches", {}).get(branch, {})
    if not branch or not entry:
        return ()
    if branch != repo.get("default_branch") and entry.get("ci_only") is True and entry.get("channels") == []:
        return _NATIVE_LAYOUT_PATHS
    if branch == repo.get("default_branch") and "stable" in entry.get("channels", []) and not entry.get("ci_only"):
        return _CLEAN_PRODUCT_PATHS
    return ()


def _legacy_dsh_layout_absent(target: Path, scope: dict, policy: dict) -> bool:
    """Prove non-legacy applicability from the admitted immutable trees."""
    base_sha = scope.get("CENTRAL_CI_BASE_SHA", "")
    head_sha = scope.get("CENTRAL_CI_HEAD_SHA", "")
    pr = scope.get("CENTRAL_CI_PR_NUMBER", "")
    try:
        required = _registered_layout(scope.get("TARGET_REPOSITORY", ""), scope.get("CENTRAL_CI_TARGET_BRANCH", ""), policy)
        if not required or not target.is_absolute() or not _SHA.fullmatch(base_sha) or not _SHA.fullmatch(head_sha):
            return False
        git_env = {**os.environ, "GIT_NO_REPLACE_OBJECTS": "1"}

        def git(*args: str) -> bytes:
            return subprocess.run(
                ["git", *args], cwd=target, env=git_env, capture_output=True, check=True, timeout=30
            ).stdout

        # The sandbox independently verified this checkout before the target
        # script ran. Match its same immutable head/base identity here.
        checkout, *parents = git("rev-list", "--parents", "-n", "1", "HEAD").decode("ascii").split()
        if not _SHA.fullmatch(checkout):
            return False
        if pr == "0":
            if checkout != head_sha:
                return False
        elif not re.fullmatch(r"[1-9][0-9]*", pr) or parents != [base_sha, head_sha]:
            return False
        for revision in set((base_sha, checkout)):
            # Keeping the base as well as the target prevents a PR deleting
            # old paths from suppressing its own applicable regressions.
            if git("ls-tree", "-r", "-z", revision, "--", *_LEGACY_DSH_PATHS):
                return False
            entries = git("ls-tree", "-r", "-z", revision, "--", *required).split(b"\0")
            names = set()
            for item in entries:
                if item:
                    metadata, name = item.split(b"\t", 1)
                    mode, kind, _ = metadata.split()
                    if mode not in (b"100644", b"100755") or kind != b"blob":
                        return False
                    names.add(name.decode("utf-8"))
            if names != set(required):
                return False
    except (OSError, UnicodeError, ValueError, TypeError, AttributeError, subprocess.SubprocessError):
        return False
    return True


def pytest_configure(config):
    config.addinivalue_line(
        "markers", "main_layout: historical DSH-derived layout specific regression"
    )


def pytest_collection_modifyitems(config, items):
    """Keep all non-legacy suites and fail closed on missing source evidence."""
    target = Path(os.environ.get("CENTRAL_TEST_TARGET_ROOT", ""))
    try:
        policy = json.loads((Path(__file__).resolve().parents[3] / "policies" / "rulesets.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return
    if not _legacy_dsh_layout_absent(target, dict(os.environ), policy):
        return
    skip = pytest.mark.skip(reason="Legacy DSH source layout absent from verified baseline and target")
    for item in items:
        if item.get_closest_marker("main_layout") is not None:
            item.add_marker(skip)


@pytest.fixture(autouse=True)
def _isolated_state_dir(tmp_path, monkeypatch):
    """Give every test an isolated SecretStore/state directory."""
    monkeypatch.setenv("DELTA_STATE_DIR", str(tmp_path / "delta-state"))
    monkeypatch.delenv("DELTA_API_TOKEN", raising=False)


@pytest.fixture(autouse=True)
def _close_delta_core_client():
    """Close the process-wide DeltaCoreClient after each test."""
    yield
    try:
        from packages.delta_core_client import close_default_client

        close_default_client()
    except Exception:
        pass
