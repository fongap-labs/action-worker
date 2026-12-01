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

    def quote(value: str | Path) -> str:
        return "'" + str(value).replace("'", "''") + "'"

    central_ci = central_ci_source.read_text(encoding="utf-8")
    fast_path_start = central_ci.find("if ($onlyWinCleaner -or $onlyCi) {")
    full_path_start = central_ci.find(r'$projectRoot = Join-Path $TargetRoot "projects\SecurePigeon"')
    assert fast_path_start >= 0 and full_path_start > fast_path_start
    fast_path = central_ci[fast_path_start:full_path_start]
    dependency_install = fast_path.find("python -m pip install --disable-pip-version-check --require-hashes")
    shared_pack = fast_path.find(r'node "$env:CENTRAL_CI_AW_ROOT\tests\run-pack.mjs" app-source "$TargetRoot"')
    ci_only_exit = fast_path.find("if ($onlyCi) {")
    win_cleaner_tests = fast_path.find("$wcTests = Join-Path")
    assert dependency_install >= 0
    assert shared_pack > dependency_install
    assert ci_only_exit > shared_pack
    assert win_cleaner_tests > ci_only_exit

    commands = [
        "$ErrorActionPreference = 'Stop'",
        f". {quote(scope_source)}",
        f"$workflowOnly = Get-CiProjectScope -TargetRoot {quote(repository)} -BaseSha {quote(base)} -HeadSha {quote(workflow_head)} -PrNumber '1'",
        "if ($workflowOnly -cne 'CiOnly') { throw 'Workflow-only change must use CiOnly scope.' }",
        f"$mixed = Get-CiProjectScope -TargetRoot {quote(repository)} -BaseSha {quote(base)} -HeadSha {quote(project_head)} -PrNumber '1'",
        "if ($mixed -cne 'all') { throw 'Mixed workflow and product changes must use full CI.' }",
        f"$projectOnly = Get-CiProjectScope -TargetRoot {quote(repository)} -BaseSha {quote(workflow_head)} -HeadSha {quote(project_head)} -PrNumber '1'",
        "if ($projectOnly -cne 'Steno') { throw 'Steno-only changes must use Steno CI scope.' }",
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
