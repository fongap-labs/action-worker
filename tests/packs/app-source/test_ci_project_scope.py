from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

from kit_target import target_root


def test_windows_ci_scope_routes_workflow_only_changes_without_product_builds(tmp_path: Path) -> None:
    pwsh = shutil.which("pwsh")
    if pwsh is None:
        pytest.skip("PowerShell scope contract runs on the Windows CI host")

    target = target_root()
    scope_source = target / ".github" / "scripts" / "ci-project-scope.ps1"
    central_ci_source = target / ".github" / "scripts" / "central-ci.ps1"
    assert scope_source.is_file()
    assert central_ci_source.is_file()

    repository = tmp_path / "scope-fixture"
    repository.mkdir()

    def git(*args: str) -> str:
        result = subprocess.run(
            ["git", *args],
            cwd=repository,
            check=True,
            capture_output=True,
            text=True,
        )
        return result.stdout.strip()

    git("init", "-q")
    git("config", "user.name", "CI scope test")
    git("config", "user.email", "ci-scope.invalid")
    (repository / "README.md").write_text("baseline\n", encoding="utf-8")
    git("add", "--all")
    git("commit", "-m", "baseline")
    base = git("rev-parse", "HEAD")

    workflow = repository / ".github" / "workflows" / "private-release-preflight.yml"
    workflow.parent.mkdir(parents=True)
    workflow.write_text("name: release preflight\n", encoding="utf-8")
    (repository / "CHANGELOG.md").write_text("## Unreleased\n", encoding="utf-8")
    git("add", "--all")
    git("commit", "-m", "workflow only")
    workflow_head = git("rev-parse", "HEAD")

    steno_lock = repository / "projects" / "Steno" / "Cargo.lock"
    steno_lock.parent.mkdir(parents=True)
    steno_lock.write_text("version = 3\n", encoding="utf-8")
    git("add", "--all")
    git("commit", "-m", "Steno dependency")
    project_head = git("rev-parse", "HEAD")

    control_script = repository / ".github" / "scripts" / "central-ci.ps1"
    control_script.parent.mkdir(parents=True)
    control_script.write_text("$ErrorActionPreference = 'Stop'\n", encoding="utf-8")
    git("add", "--all")
    git("commit", "-m", "CI control change")
    control_head = git("rev-parse", "HEAD")

    def merge(base_sha: str, head_sha: str) -> str:
        tree = git("rev-parse", f"{head_sha}^{{tree}}")
        return git("commit-tree", tree, "-p", base_sha, "-p", head_sha, "-m", "test merge")

    workflow_merge = merge(base, workflow_head)
    mixed_merge = merge(base, project_head)
    project_merge = merge(workflow_head, project_head)
    control_merge = merge(project_head, control_head)

    def quote(value: str | Path) -> str:
        return "'" + str(value).replace("'", "''") + "'"

    central_ci = central_ci_source.read_text(encoding="utf-8")
    ci_only_start = central_ci.find("if ($onlyCi) {")
    win_cleaner_start = central_ci.find("if ($onlyWinCleaner) {")
    full_path_start = central_ci.find(r'$projectRoot = Join-Path $TargetRoot "projects\SecurePigeon"')
    assert 0 <= ci_only_start < win_cleaner_start < full_path_start
    ci_only_path = central_ci[ci_only_start:win_cleaner_start]
    assert "exit 0" in ci_only_path
    assert "cargo " not in ci_only_path
    fast_path = central_ci[win_cleaner_start:full_path_start]
    dependency_install = fast_path.find("python -m pip install --disable-pip-version-check --require-hashes")
    shared_pack = fast_path.find(r'node "$env:CENTRAL_CI_AW_ROOT\tests\run-pack.mjs" app-source "$TargetRoot"')
    win_cleaner_tests = fast_path.find("$wcTests = Join-Path")
    assert dependency_install >= 0
    assert shared_pack > dependency_install
    assert win_cleaner_tests > shared_pack
    assert "exit 0" in fast_path

    commands = [
        "$ErrorActionPreference = 'Stop'",
        f". {quote(scope_source)}",
        f"git -C {quote(repository)} checkout --quiet --detach {workflow_merge}; if ($LASTEXITCODE -ne 0) {{ throw 'Cannot check out workflow merge.' }}",
        f"$workflowOnly = Get-CiProjectScope -TargetRoot {quote(repository)} -BaseSha {quote(base)} -HeadSha {quote(workflow_head)} -PrNumber '1'",
        "if ($workflowOnly -cne 'CiOnly') { throw 'Workflow-only change must use CiOnly scope.' }",
        f"git -C {quote(repository)} checkout --quiet --detach {mixed_merge}; if ($LASTEXITCODE -ne 0) {{ throw 'Cannot check out mixed merge.' }}",
        f"$mixed = Get-CiProjectScope -TargetRoot {quote(repository)} -BaseSha {quote(base)} -HeadSha {quote(project_head)} -PrNumber '1'",
        "if ($mixed -cne 'all') { throw 'Mixed workflow and product changes must use full CI.' }",
        f"git -C {quote(repository)} checkout --quiet --detach {project_merge}; if ($LASTEXITCODE -ne 0) {{ throw 'Cannot check out project merge.' }}",
        f"$projectOnly = Get-CiProjectScope -TargetRoot {quote(repository)} -BaseSha {quote(workflow_head)} -HeadSha {quote(project_head)} -PrNumber '1'",
        "if ($projectOnly -cne 'Steno') { throw 'Steno-only changes must use Steno CI scope.' }",
        f"git -C {quote(repository)} checkout --quiet --detach {control_merge}; if ($LASTEXITCODE -ne 0) {{ throw 'Cannot check out control merge.' }}",
        f"$controlOnly = Get-CiProjectScope -TargetRoot {quote(repository)} -BaseSha {quote(project_head)} -HeadSha {quote(control_head)} -PrNumber '1'",
        "if ($controlOnly -cne 'all') { throw 'CI control changes must retain full CI.' }",
    ]
    script = tmp_path / "verify-scope.ps1"
    script.write_text("\n".join(commands) + "\n", encoding="utf-8")
    result = subprocess.run(
        [pwsh, "-NoLogo", "-NoProfile", "-NonInteractive", "-File", str(script)],
        check=False,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr or result.stdout
