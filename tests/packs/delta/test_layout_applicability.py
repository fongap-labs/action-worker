"""Only a known Delta layout can declare the historical regressions inapplicable."""
from __future__ import annotations

import importlib.util
import subprocess
from pathlib import Path

import pytest

_SPEC = importlib.util.spec_from_file_location("delta_pack_fixtures", Path(__file__).with_name("conftest.py"))
assert _SPEC is not None and _SPEC.loader is not None
_FIXTURES = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_FIXTURES)
_REPO = "fongap-labs/delta"
_BRANCH = "arbitrary/research-line"
_POLICY = {
    "schema_version": 2,
    "repositories": {
        _REPO: {
            "default_branch": "product",
            "governed_branches": {
                "product": {"channels": ["stable"]},
                _BRANCH: {"ci_only": True, "channels": []},
            },
        },
    },
}


def _git(root: Path, *args: str) -> str:
    return subprocess.check_output(
        ["git", "-c", "user.name=CI", "-c", "user.email=ci@example.invalid", *args],
        cwd=root, text=True, stderr=subprocess.STDOUT,
    ).strip()


def _commit(root: Path, message: str) -> str:
    _git(root, "add", "-A")
    _git(root, "commit", "-m", message)
    return _git(root, "rev-parse", "HEAD")


def _repo(tmp_path: Path, markers: tuple[str, ...] = _FIXTURES._NATIVE_LAYOUT_PATHS) -> tuple[Path, str]:
    _git(tmp_path, "init", "-q")
    (tmp_path / "README.md").write_text("product\n", encoding="utf-8")
    for marker in markers:
        path = tmp_path / marker
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("tracked layout marker\n", encoding="utf-8")
    return tmp_path, _commit(tmp_path, "known layout base")


def _scope(root: Path, base: str, **overrides: str) -> dict:
    return {
        "TARGET_REPOSITORY": _REPO,
        "CENTRAL_CI_TARGET_BRANCH": _BRANCH,
        "CENTRAL_CI_BASE_SHA": base,
        "CENTRAL_CI_HEAD_SHA": _git(root, "rev-parse", "HEAD"),
        "CENTRAL_CI_PR_NUMBER": "0",
        **overrides,
    }


def test_native_layout_and_branch_rename_keep_legacy_regressions_inapplicable(tmp_path: Path) -> None:
    root, base = _repo(tmp_path)
    _git(root, "branch", "-m", _BRANCH)
    assert _FIXTURES._legacy_dsh_layout_absent(root, _scope(root, base), _POLICY)


def test_current_product_baseline_requires_positive_clean_product_markers(tmp_path: Path) -> None:
    root, base = _repo(tmp_path, _FIXTURES._CLEAN_PRODUCT_PATHS)
    assert _FIXTURES._legacy_dsh_layout_absent(root, _scope(root, base, CENTRAL_CI_TARGET_BRANCH="product"), _POLICY)
    assert not _FIXTURES._legacy_dsh_layout_absent(root, _scope(root, base), _POLICY)


@pytest.mark.parametrize("legacy_path", _FIXTURES._LEGACY_DSH_PATHS)
def test_legacy_presence_and_candidate_deletion_keep_regressions_applicable(tmp_path: Path, legacy_path: str) -> None:
    root, base = _repo(tmp_path)
    path = root / (f"{legacy_path}fixture.ts" if legacy_path.endswith("/") else legacy_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("source\n", encoding="utf-8")
    legacy = _commit(root, "introduce legacy contract")
    assert not _FIXTURES._legacy_dsh_layout_absent(root, _scope(root, base), _POLICY)
    path.unlink()
    _commit(root, "attempt to remove existing source")
    assert not _FIXTURES._legacy_dsh_layout_absent(root, _scope(root, legacy), _POLICY)


def test_pr_requires_exact_merge_parent_identity(tmp_path: Path) -> None:
    root, base = _repo(tmp_path)
    _git(root, "checkout", "-b", "candidate")
    (root / "change").write_text("candidate", encoding="utf-8")
    head = _commit(root, "candidate")
    _git(root, "checkout", "--detach", base)
    _git(root, "merge", "--no-ff", "-m", "synthetic merge", head)
    accepted = _scope(root, base, CENTRAL_CI_HEAD_SHA=head, CENTRAL_CI_PR_NUMBER="42")
    assert _FIXTURES._legacy_dsh_layout_absent(root, accepted, _POLICY)
    assert not _FIXTURES._legacy_dsh_layout_absent(root, {**accepted, "CENTRAL_CI_HEAD_SHA": base}, _POLICY)


def test_unknown_identity_or_invalid_git_evidence_never_skips(tmp_path: Path) -> None:
    root, base = _repo(tmp_path)
    for overrides in (
        {"CENTRAL_CI_BASE_SHA": ""}, {"CENTRAL_CI_BASE_SHA": "HEAD"},
        {"CENTRAL_CI_BASE_SHA": "f" * 40}, {"CENTRAL_CI_HEAD_SHA": "f" * 40},
        {"CENTRAL_CI_TARGET_BRANCH": "unknown"}, {"TARGET_REPOSITORY": "example/other"},
        {"CENTRAL_CI_PR_NUMBER": ""}, {"CENTRAL_CI_PR_NUMBER": "42"},
    ):
        assert not _FIXTURES._legacy_dsh_layout_absent(root, _scope(root, base, **overrides), _POLICY)
    assert not _FIXTURES._legacy_dsh_layout_absent(root, _scope(root, base), {})


def test_unknown_source_architecture_never_skips(tmp_path: Path) -> None:
    root, base = _repo(tmp_path, ())
    assert not _FIXTURES._legacy_dsh_layout_absent(root, _scope(root, base), _POLICY)
