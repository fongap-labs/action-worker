# reason: Extend the existing Python pytest pack with its locked packaging parser for standard dependency constraints; no new runtime or dependency.
"""Direct dependency constraints remain aligned with compiled hash locks."""

from __future__ import annotations

import re

import pytest
from kit_target import target_root
from packaging.markers import default_environment
from packaging.requirements import Requirement
from packaging.utils import canonicalize_name


def _requirements(path, root, stack=frozenset(), constraint=False):
    path = path.resolve()
    if not path.is_relative_to(root.resolve()) or ".git" in path.relative_to(root.resolve()).parts:
        raise AssertionError("Requirement include leaves the declared source boundary.")
    if path in stack:
        raise AssertionError("Requirement include cycle.")
    with path.open(encoding="utf-8") as stream:
        text = stream.read(2 * 1024 * 1024 + 1)
    if len(text) > 2 * 1024 * 1024:
        raise AssertionError("Requirement file exceeds the inspection bound.")
    pending = ""
    for physical in text.splitlines():
        line = re.sub(r"(?<!\S)#.*$", "", physical).strip()
        if not line:
            continue
        continued = line.endswith("\\")
        pending += " " + line.removesuffix("\\").strip()
        if continued:
            continue
        line, pending = pending.strip(), ""
        include = re.fullmatch(r"(-r|-c|--requirement|--constraint)(?:\s+|=)(.+)", line)
        if include:
            yield from _requirements(path.parent / include[2], root, stack | {path}, constraint or include[1] in {"-c", "--constraint"})
            continue
        if line.startswith("--"):
            continue
        line = re.split(r"\s+--hash=", line, maxsplit=1)[0].strip()
        yield Requirement(line), constraint
    if pending:
        raise AssertionError("Requirement continuation is incomplete.")


def _check_lock(input_path, lock_path, root, environment=None):
    environment = environment or default_environment()
    locked = {}
    for item, constraint in _requirements(lock_path, root):
        if not constraint and (item.marker is None or item.marker.evaluate(environment)):
            locked.setdefault(canonicalize_name(item.name), []).append(item)
    for requested, constraint in _requirements(input_path, root):
        if requested.marker is not None and not requested.marker.evaluate(environment):
            continue
        candidates = locked.get(canonicalize_name(requested.name), [])
        if not candidates:
            if constraint:
                continue
            raise AssertionError("Compiled lock is missing a direct requirement.")
        for selected in candidates:
            if requested.url:
                if selected.url != requested.url:
                    raise AssertionError("Compiled lock changed a required artifact source.")
                continue
            versions = list(selected.specifier)
            if len(versions) != 1 or versions[0].operator != "==" or "*" in versions[0].version:
                raise AssertionError("Compiled lock does not contain an exact version.")
            if not requested.specifier.contains(versions[0].version):
                raise AssertionError("Compiled lock does not satisfy a direct input constraint.")


@pytest.mark.parametrize("stem", ["requirements", "requirements-ci"])
def test_direct_constraints_match_compiled_license_locks(stem):
    root = target_root()
    service = root / "projects" / "SecurePigeon" / "server-edge" / "app-hub" / "license-service"
    _check_lock(service / f"{stem}.in", service / f"{stem}.lock", root)


def test_lock_alignment_rejects_stale_pins_and_supports_standard_ranges(tmp_path):
    inputs, locked = tmp_path / "requirements.in", tmp_path / "requirements.lock"
    inputs.write_text("Example_Package[extra]==2.0.0\n", encoding="utf-8")
    locked.write_text("example-package==1.0.0 \\\n    --hash=sha256:fixture\n", encoding="utf-8")
    with pytest.raises(AssertionError, match="does not satisfy"):
        _check_lock(inputs, locked, tmp_path)
    inputs.write_text("example-package>=1,<3\n", encoding="utf-8")
    _check_lock(inputs, locked, tmp_path)
    inputs.write_text("example-package>=2,<3\n", encoding="utf-8")
    with pytest.raises(AssertionError, match="does not satisfy"):
        _check_lock(inputs, locked, tmp_path)


def test_lock_alignment_honors_markers_constraints_and_source_boundaries(tmp_path):
    inputs, locked = tmp_path / "requirements.in", tmp_path / "requirements.lock"
    inputs.write_text("example-package>=2; python_version >= '3.12'\n", encoding="utf-8")
    locked.write_text("example-package==1; python_version < '3.12'\nexample-package==2; python_version >= '3.12'\n", encoding="utf-8")
    environment = {**default_environment(), "python_version": "3.14"}
    _check_lock(inputs, locked, tmp_path, environment)
    inputs.write_text("-c constraints.in\nexample-package\n", encoding="utf-8")
    (tmp_path / "constraints.in").write_text("example-package>=3\n", encoding="utf-8")
    with pytest.raises(AssertionError, match="does not satisfy"):
        _check_lock(inputs, locked, tmp_path, environment)
    inputs.write_text("-r ../outside.in\n", encoding="utf-8")
    with pytest.raises(AssertionError, match="source boundary"):
        _check_lock(inputs, locked, tmp_path, environment)
