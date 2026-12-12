"""Trusted contracts for Delta's current centrally managed CI bridge."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from kit_target import target_root


PRODUCT_ROOT = target_root()
REPOSITORY_ROOT = PRODUCT_ROOT.parents[1]
PACK_ROOT = Path(__file__).resolve().parent
WORKFLOWS = REPOSITORY_ROOT / ".github" / "workflows"


def _workflow_source(name: str) -> str:
    return (WORKFLOWS / name).read_text(encoding="utf-8")


def test_pull_request_workflows_use_only_approved_central_bridges() -> None:
    pull_request_workflows = {
        path.name
        for path in WORKFLOWS.glob("*.yml")
        if re.search(r"(?m)^\s*pull_request(?:_target)?:\s*$", path.read_text(encoding="utf-8"))
    }
    assert pull_request_workflows == {
        "notify-action-worker.yml",
        "private-source-ci.yml",
        "refresh-sqlite-locks.yml",
    }


def test_notification_workflow_only_dispatches_pr_facts() -> None:
    source = _workflow_source("notify-action-worker.yml")
    assert "pull_request_target:" in source
    assert re.search(
        r"types: \[opened, synchronize, reopened(?:, edited)?, closed\]", source
    )
    assert "merge_group:\n    types: [checks_requested]" in source
    assert "name: Observe merge group" in source
    assert "push:\n    branches: [main]" in source
    assert "permissions: {}" in source
    assert "github.actor != 'dependabot[bot]'" in source
    for event in ("run-pr-governance", "cancel-pr-work", "run-intake"):
        assert event in source
    assert "AW_DISPATCH_TOKEN: ${{ secrets.AW_DISPATCH_TOKEN }}" in source
    assert "actions/checkout@" not in source
    assert "pnpm install" not in source


def test_private_source_pull_request_workflow_uses_pinned_central_ci() -> None:
    source = _workflow_source("private-source-ci.yml")
    assert "pull_request_target:" in source
    assert "branches: [main]" in source
    assert "permissions:\n  contents: read" in source
    match = re.search(
        r"uses: fongap-labs/action-worker/\.github/workflows/private-source-ci\.yml@([0-9a-f]{40})",
        source,
    )
    assert match is not None
    assert f"action_worker_sha: {match.group(1)}" in source
    assert "actions/checkout@" not in source


def test_private_main_workflow_uses_pinned_central_ci() -> None:
    source = _workflow_source("private-ref-ci.yml")
    assert "push:\n    branches: [main]" in source
    assert "permissions:\n  contents: read" in source
    match = re.search(
        r"uses: fongap-labs/action-worker/\.github/workflows/private-ref-ci\.yml@([0-9a-f]{40})",
        source,
    )
    assert match is not None
    assert f"action_worker_sha: {match.group(1)}" in source


def test_sqlite_lock_refresh_is_limited_to_its_approved_pr() -> None:
    source = _workflow_source("refresh-sqlite-locks.yml")
    assert "pull_request:" in source
    assert "branches: [main]" in source
    assert '"projects/delta/**/Cargo.toml"' in source
    assert "pull_request_target:" not in source
    assert "head.repo.full_name == github.repository" in source
    assert "head.ref == 'fix/sqlite-cve-upgrade-20261114'" in source
    assert 'git push origin "HEAD:${GITHUB_HEAD_REF}"' in source


def test_execution_manifest_preserves_trusted_ci_shards() -> None:
    manifest = json.loads(
        (REPOSITORY_ROOT / ".github" / "execution-manifest.json").read_text(encoding="utf-8")
    )
    assert manifest["schema_version"] == "1"
    jobs = manifest["operations"]["ci"]["jobs"]
    assert [job["id"] for job in jobs] == ["linux", "windows"]

    linux = jobs[0]
    assert linux["runner_profile"] == "linux-standard"
    assert linux["command"] == [
        "bash",
        "{control_root}/.github/scripts/central-ci.sh",
        "{target_root}",
        "{matrix.shard}",
    ]
    assert linux["matrix"]["shard"] == [
        "checks",
        "python",
        "desktop",
        "rust-app-lint",
        "rust-app-test",
        "rust-crates",
        "deny",
    ]
    assert linux["capability_requests"] == ["source.read"]

    windows = jobs[1]
    assert windows == {
        "id": "windows",
        "runner_profile": "windows-build",
        "command": [
            "pwsh",
            "-File",
            "{control_root}/.github/scripts/central-ci.ps1",
            "-TargetRoot",
            "{target_root}",
        ],
        "timeout_minutes": 90,
        "capability_requests": ["source.read"],
    }


@pytest.mark.main_layout
def test_windows_ci_builds_and_relocates_the_portable_layout() -> None:
    source = (PACK_ROOT / "windows-desktop-ci.ps1").read_text(encoding="utf-8")
    assert PRODUCT_ROOT.joinpath(".nvmrc").read_text(encoding="utf-8").strip() == "22"
    assert "$env:AW_NODE_VERSION" in source
    assert "$env:AW_PNPM_VERSION" in source
    assert "build-delta-release.ps1" in source
    assert "verify-delta-release.mjs" in source
    assert "App,Data,Other" in source
    assert "portable-checksum-verification" in source
    assert "Other/THIRD_PARTY_NOTICES.md" in source
    assert "App/Delta.exe" in source
    assert "Data/UserData" in source
    assert "Data/Home" in source
    assert "release-archive-extraction" in source
    assert "DELTA_REUSE_ELECTRON_OUTPUT" not in source
    assert "Get-ChildItem -LiteralPath $portableOutput" in source
    assert "relocated-executable-startup" in source
