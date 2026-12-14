#!/usr/bin/env python3
"""Validate source naming for changed files without executing target code."""

from __future__ import annotations

import ast
import json
import re
import subprocess
import sys
from collections import Counter
from pathlib import Path

VAGUE_BANNED = {"impl", "helper", "helpers", "common", "misc", "shared"}
LIFECYCLE_BANNED = {"new", "final", "latest", "temp", "tmp"}
BOOL_HINTS = ("enabled", "disabled", "required", "available", "active", "visible", "writable", "replace")
BOOL_PREFIXES_PY = ("is_", "has_", "can_", "should_")
BOOL_PREFIXES_TS = ("is", "has", "can", "should")
SKIP_DIRS = {".git", ".venv", "node_modules", "target", "dist", "build", "__pycache__", ".pytest_cache"}


def parts(name: str) -> list[str]:
    return [part for part in re.split(r"[-_]+", name.strip("_-")) if part]


def camel_parts(name: str) -> list[str]:
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", name)
    return [part for part in re.split(r"[_\s]+", spaced.strip("_")) if part]


def is_test(path: Path) -> bool:
    return (
        "tests" in path.parts
        or path.name.startswith("test_")
        or ".test." in path.name
        or ".spec." in path.name
    )


def is_skipped(path: Path) -> bool:
    return any(part in SKIP_DIRS for part in path.parts)


def bool_annotation(annotation: str) -> bool:
    return annotation in {
        "bool",
        "bool | None",
        "None | bool",
        "Optional[bool]",
        "typing.Optional[bool]",
    }


def changed_paths(
    root: Path,
    base: str,
    head: str,
    diff_filter: str = "ACMR",
    shared_paths: list[str] | None = None,
) -> list[Path]:
    if shared_paths is None:
        proc = subprocess.run(
            ["git", "diff", "--name-only", f"--diff-filter={diff_filter}", base, head],
            cwd=root,
            check=True,
            text=True,
            stdout=subprocess.PIPE,
        )
        raw_paths = proc.stdout.splitlines()
    else:
        raw_paths = shared_paths
    result: list[Path] = []
    for raw in raw_paths:
        path = Path(raw)
        if raw and (root / path).is_file() and not is_skipped(path):
            result.append(path)
    return result


def read_change_paths(path: str) -> tuple[list[str], list[str]]:
    value = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError("shared change set must be an object")
    acmr = value.get("acmr_paths")
    acr = value.get("acr_paths")
    if not isinstance(acmr, list) or not all(isinstance(item, str) for item in acmr):
        raise ValueError("shared change set has invalid acmr_paths")
    if not isinstance(acr, list) or not all(isinstance(item, str) for item in acr):
        raise ValueError("shared change set has invalid acr_paths")
    return acmr, acr


def add(errors: list[str], path: Path, message: str) -> None:
    errors.append(f"{path.as_posix()}: {message}")


def kebab_pattern(max_segments: int) -> str:
    return r"[a-z0-9]+(?:-[a-z0-9]+){0," + str(max(0, max_segments - 1)) + r"}"


MAX_FILENAME_SEGMENTS = 3


def extension_only_source_renames(root: Path, base: str, head: str) -> set[Path]:
    proc = subprocess.run(
        ["git", "diff", "--name-status", "--find-renames", base, head],
        cwd=root,
        check=True,
        text=True,
        stdout=subprocess.PIPE,
    )
    renames: set[Path] = set()
    removed: set[Path] = set()
    added: set[Path] = set()
    for line in proc.stdout.splitlines():
        fields = line.split("\\t")
        if len(fields) == 3 and fields[0].startswith("R"):
            old_path, new_path = Path(fields[1]), Path(fields[2])
            if old_path.suffix.lower() in {".js", ".mjs"} and new_path.suffix.lower() == ".ts":
                if old_path.with_suffix("") == new_path.with_suffix(""):
                    renames.add(new_path)
        elif len(fields) == 2 and fields[0] == "D":
            old_path = Path(fields[1])
            if old_path.suffix.lower() in {".js", ".mjs"}:
                removed.add(old_path)
        elif len(fields) == 2 and fields[0] == "A":
            new_path = Path(fields[1])
            if new_path.suffix.lower() == ".ts":
                added.add(new_path)
    for old_path in removed:
        new_path = old_path.with_suffix(".ts")
        if new_path in added:
            renames.add(new_path)
    return renames


def check_file_name(errors: list[str], path: Path, max_segments: int) -> None:
    suffix = path.suffix.lower()
    stem = path.stem

    if path.parts[:2] == (".github", "workflows") and suffix in {".yml", ".yaml"}:
        if not re.fullmatch(kebab_pattern(max_segments), stem):
            add(errors, path, f"workflow must be kebab-case with at most {max_segments} segments")

    if suffix in {".sh", ".ps1"}:
        if not re.fullmatch(kebab_pattern(max_segments), stem):
            add(errors, path, f"shell file must be kebab-case with at most {max_segments} segments")

    if suffix in {".ts", ".tsx"} and path.parts[0] in {"scripts", "tests"}:
        source_stem = stem.removesuffix(".test").removesuffix(".spec")
        if not re.fullmatch(kebab_pattern(max_segments), source_stem):
            add(errors, path, f"TypeScript filename must be kebab-case with at most {max_segments} segments")

    if suffix in {".py", ".rs"}:
        if stem in {"__init__", "main", "lib", "build"}:
            return
        if path.name.startswith("test_") and suffix == ".py":
            if len(parts(stem[5:])) > max_segments:
                add(errors, path, f"pytest filename payload must have at most {max_segments} segments")
            return
        tokens = parts(stem)
        if len(tokens) > max_segments:
            add(errors, path, f"module filename must have at most {max_segments} segments")
        bad = VAGUE_BANNED.intersection(tokens)
        if stem in LIFECYCLE_BANNED:
            bad.add(stem)
        if bad:
            add(errors, path, f"module filename contains banned term(s): {', '.join(sorted(bad))}")


def check_python(
    errors: list[str], root: Path, path: Path, source: str | None = None
) -> None:
    if is_test(path):
        return
    try:
        tree = ast.parse(
            source if source is not None else (root / path).read_text(encoding="utf-8"),
            filename=str(path),
        )
    except SyntaxError:
        return

    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue

        name = node.name.lstrip("_")
        if name and not (node.name.startswith("__") and node.name.endswith("__")):
            bad = VAGUE_BANNED.intersection(parts(name))
            if name in LIFECYCLE_BANNED:
                bad.add(name)
            if not node.name.startswith("_") and bad:
                add(errors, path, f"function '{node.name}' contains a banned naming term")

        args = [*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs]
        if node.args.vararg:
            args.append(node.args.vararg)
        if node.args.kwarg:
            args.append(node.args.kwarg)

        for arg in args:
            arg_name = arg.arg.lstrip("_")
            if arg_name in {"self", "cls"}:
                continue
            annotation = ast.unparse(arg.annotation) if arg.annotation is not None else ""
            hinted_bool = not annotation and (
                arg_name in BOOL_HINTS
                or any(arg_name.endswith("_" + hint) for hint in BOOL_HINTS)
            )
            if (bool_annotation(annotation) or hinted_bool) and not arg_name.startswith(BOOL_PREFIXES_PY):
                add(errors, path, f"boolean parameter '{arg.arg}' must start with is_/has_/can_/should_")

        for child in ast.walk(node):
            if not isinstance(child, (ast.Assign, ast.AnnAssign)):
                continue
            value = child.value
            is_bool_value = isinstance(value, ast.Constant) and isinstance(value.value, bool)
            annotation = (
                ast.unparse(child.annotation)
                if isinstance(child, ast.AnnAssign) and child.annotation is not None
                else ""
            )
            if not (is_bool_value or bool_annotation(annotation)):
                continue
            targets = child.targets if isinstance(child, ast.Assign) else [child.target]
            for target in targets:
                variable = ""
                if isinstance(target, ast.Name):
                    variable = target.id
                elif isinstance(target, ast.Attribute) and isinstance(target.value, ast.Name) and target.value.id == "self":
                    variable = target.attr
                variable = variable.lstrip("_")
                if variable and not variable.startswith(BOOL_PREFIXES_PY):
                    add(errors, path, f"boolean variable '{variable}' must start with is_/has_/can_/should_")


def parameter_block(text: str, start: int) -> str:
    open_index = text.find("(", start)
    if open_index < 0:
        return ""
    depth = 0
    for index in range(open_index, len(text)):
        char = text[index]
        if char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
            if depth == 0:
                return text[open_index + 1 : index]
    return ""


def split_parameters(block: str) -> list[str]:
    params: list[str] = []
    start = 0
    round_depth = square_depth = brace_depth = angle_depth = 0
    for index, char in enumerate(block):
        if char == "(":
            round_depth += 1
        elif char == ")":
            round_depth = max(0, round_depth - 1)
        elif char == "[":
            square_depth += 1
        elif char == "]":
            square_depth = max(0, square_depth - 1)
        elif char == "{":
            brace_depth += 1
        elif char == "}":
            brace_depth = max(0, brace_depth - 1)
        elif char == "<":
            angle_depth += 1
        elif char == ">":
            angle_depth = max(0, angle_depth - 1)
        elif char == "," and round_depth == square_depth == brace_depth == angle_depth == 0:
            params.append(block[start:index].strip())
            start = index + 1
    tail = block[start:].strip()
    if tail:
        params.append(tail)
    return params


def strip_rust_tests(text: str) -> str:
    marker = text.find("#[cfg(test)]")
    return text if marker < 0 else text[:marker]


def check_rust(
    errors: list[str], root: Path, path: Path, source: str | None = None
) -> None:
    if is_test(path):
        return
    text = strip_rust_tests(
        source if source is not None else (root / path).read_text(encoding="utf-8")
    )
    fn_pattern = re.compile(
        r"(?m)^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([a-z_][a-z0-9_]*)"
    )
    bool_param = re.compile(r"\b([a-z][a-z0-9_]*)\s*:\s*(?:Option\s*<\s*)?bool\s*>?")
    bool_local = re.compile(
        r"\blet\s+(?:mut\s+)?([a-z_][a-z0-9_]*)\s*(?::\s*bool)?\s*=\s*(?:true|false)\b"
    )

    for match in fn_pattern.finditer(text):
        name = match.group(1)
        for param in split_parameters(parameter_block(text, match.start())):
            typed = bool_param.search(param)
            if typed and not typed.group(1).startswith(BOOL_PREFIXES_PY):
                add(
                    errors,
                    path,
                    f"boolean Rust parameter '{typed.group(1)}' must start with is_/has_/can_/should_",
                )

    for name in sorted(set(bool_local.findall(text))):
        if not name.startswith(BOOL_PREFIXES_PY):
            add(errors, path, f"boolean Rust variable '{name}' must start with is_/has_/can_/should_")


def check_ts_parameters(errors: list[str], path: Path, block: str) -> None:
    for param in split_parameters(block):
        typed = re.match(r"([A-Za-z][A-Za-z0-9]*)\??\s*:\s*boolean\b", param)
        default = re.match(r"([A-Za-z][A-Za-z0-9]*)\s*=\s*(?:true|false)\b", param)
        match = typed or default
        if match and not match.group(1).startswith(BOOL_PREFIXES_TS):
            add(errors, path, f"boolean TypeScript parameter '{match.group(1)}' must start with is/has/can/should")


def check_typescript(
    errors: list[str], root: Path, path: Path, source: str | None = None
) -> None:
    if is_test(path) or path.name.endswith(".d.ts"):
        return
    text = source if source is not None else (root / path).read_text(encoding="utf-8")
    function_name = re.compile(
        r"(?m)^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z][A-Za-z0-9]*)"
    )
    arrow_name = re.compile(
        r"(?m)^\s*(?:export\s+)?const\s+([A-Za-z][A-Za-z0-9]*)\s*=\s*(?:async\s*)?\("
    )
    bool_local = re.compile(
        r"\b(?:let|const)\s+([A-Za-z][A-Za-z0-9]*)\s*=\s*(?:true|false)\b"
    )
    bool_state = re.compile(
        r"\bconst\s*\[\s*([A-Za-z][A-Za-z0-9]*)\s*,[^\]]+\]\s*=\s*useState(?:<boolean>)?\(\s*(?:true|false)\s*\)"
    )

    for pattern in (function_name, arrow_name):
        for match in pattern.finditer(text):
            name = match.group(1)
            check_ts_parameters(errors, path, parameter_block(text, match.start()))

    for name in bool_local.findall(text):
        if not name.startswith(BOOL_PREFIXES_TS):
            add(errors, path, f"boolean TypeScript variable '{name}' must start with is/has/can/should")

    for name in bool_state.findall(text):
        if not name.startswith(BOOL_PREFIXES_TS):
            add(errors, path, f"boolean TypeScript state '{name}' must start with is/has/can/should")


def source_violations(
    root: Path, path: Path, source: str | None = None
) -> list[str]:
    violations: list[str] = []
    suffix = path.suffix.lower()
    if suffix == ".py":
        check_python(violations, root, path, source)
    elif suffix == ".rs":
        check_rust(violations, root, path, source)
    elif suffix in {".ts", ".tsx"}:
        check_typescript(violations, root, path, source)
    return violations


def added_violations(
    root: Path, path: Path, base: str, is_introduced: bool
) -> list[str]:
    current = source_violations(root, path)
    if is_introduced or not current:
        return current

    # Only new source-naming defects count. Re-evaluate the pinned base file
    # rather than treating inherited identifiers as violations of this PR.
    # Missing base blobs and Git failures fail closed instead of suppressing checks.
    result = subprocess.run(
        ["git", "show", f"{base}:{path.as_posix()}"],
        cwd=root,
        check=True,
        stdout=subprocess.PIPE,
    )
    previous = source_violations(root, path, result.stdout.decode("utf-8"))
    previous_counts = Counter(previous)
    delta: list[str] = []
    for problem in current:
        if previous_counts[problem] > 0:
            previous_counts[problem] -= 1
        else:
            delta.append(problem)
    return delta


def load_naming_policy() -> dict:
    policy_path = Path(__file__).resolve().parent.parent / "policies" / "naming.json"
    if not policy_path.is_file():
        return {}
    value = json.loads(policy_path.read_text(encoding="utf-8"))
    if not isinstance(value, dict) or value.get("schema_version") != 1:
        raise ValueError("policies/naming.json has an unsupported schema")
    return value


def main() -> int:
    if len(sys.argv) not in {3, 4}:
        print("usage: validate-source-naming.py <base-sha> <head-sha> [shared-change-set]", file=sys.stderr)
        return 64

    root = Path.cwd()
    try:
        policy = load_naming_policy()
    except (OSError, json.JSONDecodeError, ValueError) as error:
        print(f"unable to load naming policy: {error}", file=sys.stderr)
        return 65
    file_policy = policy.get("file_names", {})
    identifier_policy = policy.get("source_identifiers", {})
    global MAX_FILENAME_SEGMENTS, VAGUE_BANNED, LIFECYCLE_BANNED
    global BOOL_HINTS, BOOL_PREFIXES_PY, BOOL_PREFIXES_TS
    if isinstance(file_policy, dict):
        MAX_FILENAME_SEGMENTS = int(file_policy.get("max_source_module_segments", MAX_FILENAME_SEGMENTS))
        LIFECYCLE_BANNED = set(file_policy.get("lifecycle_banned_terms", LIFECYCLE_BANNED))
        VAGUE_BANNED = set(file_policy.get("source_banned_terms", VAGUE_BANNED))
    if isinstance(identifier_policy, dict):
        VAGUE_BANNED = set(identifier_policy.get("vague_banned_terms", VAGUE_BANNED))
        LIFECYCLE_BANNED = set(identifier_policy.get("lifecycle_banned_terms", LIFECYCLE_BANNED))
        BOOL_HINTS = tuple(identifier_policy.get("boolean_hints", BOOL_HINTS))
        BOOL_PREFIXES_PY = tuple(identifier_policy.get("boolean_prefixes_python_rust", BOOL_PREFIXES_PY))
        BOOL_PREFIXES_TS = tuple(identifier_policy.get("boolean_prefixes_typescript", BOOL_PREFIXES_TS))
    errors: list[str] = []
    try:
        shared_acmr, shared_acr = read_change_paths(sys.argv[3]) if len(sys.argv) == 4 else (None, None)
    except (OSError, json.JSONDecodeError, ValueError) as error:
        print(f"unable to load shared change set: {error}", file=sys.stderr)
        return 65
    files = changed_paths(root, sys.argv[1], sys.argv[2], shared_paths=shared_acmr)
    introduced = set(
        changed_paths(root, sys.argv[1], sys.argv[2], "ACR", shared_paths=shared_acr)
    )

    extension_renames = extension_only_source_renames(root, sys.argv[1], sys.argv[2])
    for path in files:
        if path in introduced and path not in extension_renames:
            check_file_name(errors, path, MAX_FILENAME_SEGMENTS)
        errors.extend(added_violations(root, path, sys.argv[1], path in introduced))

    if errors:
        print("source naming violations:", file=sys.stderr)
        for error in sorted(set(errors)):
            print(f"  {error}", file=sys.stderr)
        return 1

    print(f"source naming conventions passed ({len(files)} changed files)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
