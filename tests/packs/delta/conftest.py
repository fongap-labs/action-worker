"""Shared Foundation pytest fixtures."""

from __future__ import annotations

import os

import pytest

# Branches whose source tree does not carry the Delta main product layout.
# Since the branch migration of 2026-12-18 the main product layout lives on
# `custom` (the renamed former `main`); `main` carries the former `next` tree.
_BRANCHES_WITHOUT_MAIN_LAYOUT = frozenset({"main"})


def pytest_configure(config):
    config.addinivalue_line(
        "markers", "main_layout: requires the Delta main branch product source layout"
    )


def pytest_collection_modifyitems(config, items):
    """Skip main-layout suites only for a trusted branch known to lack that layout."""
    branch = os.environ.get("CENTRAL_CI_TARGET_BRANCH", "main")
    if branch not in _BRANCHES_WITHOUT_MAIN_LAYOUT:
        return
    skip = pytest.mark.skip(reason=f"Delta {branch} branch does not carry the main source layout")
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
