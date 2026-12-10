#!/usr/bin/env python3
import hashlib
import json
import mmap
import os
import plistlib
import posixpath
import re
import shutil
import stat
import struct
import subprocess
import sys
import tarfile
import threading
import tempfile
import unicodedata
import zipfile
from pathlib import Path, PurePosixPath

MAX_ENTRIES = 40_000
MAX_EXPANDED_BYTES = 2 * 1024 * 1024 * 1024
MAX_ENTRY_BYTES = 1024 * 1024 * 1024
MAX_COMPRESSION_RATIO = 1_000
MAX_METADATA_BYTES = 16 * 1024 * 1024
MAX_PE_HEADER_BYTES = 16 * 1024 * 1024 + 16 * 1024
with open(Path(__file__).parent.parent / "contracts" / "release-build.json", "rb") as contract_file:
    RELEASE_CONTRACT = json.load(contract_file)
NATIVE_ARCHITECTURES = RELEASE_CONTRACT["properties"]["builds"]["items"]["properties"]["packaging"]["x-native-architectures"]


class VerificationError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise VerificationError(message)


def native_architecture(platform, arch):
    mapping = NATIVE_ARCHITECTURES.get(platform, {}).get(arch)
    require(mapping is not None, "Native platform architecture mapping is missing from the packaging contract.")
    return mapping if isinstance(mapping, list) else [mapping]


def run_tool(arguments, timeout=120):
    try:
        result = subprocess.run(
            arguments,
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise VerificationError(f"Required packaging verification tool failed: {arguments[0]}.") from error
    if result.returncode != 0:
        raise VerificationError(f"Required packaging verification tool rejected the asset: {arguments[0]}.")
    return result.stdout


def safe_member_name(name):
    require(isinstance(name, str) and name and "\x00" not in name, "Archive member path is invalid.")
    require("\\" not in name and not name.startswith("/"), "Archive member path is absolute or malformed.")
    require(not re.match(r"^[A-Za-z]:", name), "Archive member path is absolute or malformed.")
    while name.startswith("./"):
        name = name[2:]
    require(name, "Archive member path is invalid.")
    trimmed = name[:-1] if name.endswith("/") else name
    parts = trimmed.split("/")
    require(all(part not in ("", ".", "..") for part in parts), "Archive member path escapes its root.")
    require(all(":" not in part for part in parts), "Archive member path contains a platform-specific stream name.")
    require(
        all(
            not part.endswith((".", " "))
            and not re.search(r'[<>"|?*]', part)
            and re.fullmatch(r"(?i:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?", part) is None
            for part in parts
        ),
        "Archive member path is not portable across supported filesystems.",
    )
    normalized = posixpath.normpath(trimmed)
    require(normalized == trimmed and normalized not in ("", "."), "Archive member path is not canonical.")
    return normalized


def remove_prefix(value, prefix):
    return value[len(prefix):] if value.startswith(prefix) else value


def safe_link_target(name, target, hardlink=False):
    require(isinstance(target, str) and target and "\x00" not in target, "Archive link target is invalid.")
    require("\\" not in target and not target.startswith("/"), "Archive link target is absolute or malformed.")
    require(not re.match(r"^[A-Za-z]:", target), "Archive link target is absolute or malformed.")
    require(all(":" not in part for part in target.split("/")), "Archive link target contains a platform-specific stream name.")
    base = "" if hardlink else posixpath.dirname(name)
    resolved = posixpath.normpath(posixpath.join(base, target))
    require(resolved not in ("", ".", "..") and not resolved.startswith("../"), "Archive link escapes its root.")
    return resolved


def validate_entries(entries, link_targets=None):
    require(0 < len(entries) <= MAX_ENTRIES, "Archive entry count is outside the supported limit.")
    seen = {}
    children = set()
    total = 0
    for name, kind, size, mode in entries:
        normalized = safe_member_name(name)
        key = unicodedata.normalize("NFC", normalized).casefold()
        require(key not in seen, "Archive contains duplicate or case-conflicting members.")
        require(kind in ("file", "directory", "symlink", "hardlink"), "Archive contains a special file.")
        parents = []
        parts = key.split("/")
        for index in range(1, len(parts)):
            parent = "/".join(parts[:index])
            parents.append(parent)
            require(seen.get(parent) not in ("file", "symlink", "hardlink"), "Archive member conflicts with a file or link path.")
        if kind in ("file", "symlink", "hardlink"):
            require(key not in children, "Archive member conflicts with a non-directory path.")
        seen[key] = kind
        children.update(parents)
        if kind == "file":
            require(0 <= size <= MAX_ENTRY_BYTES, "Archive member exceeds the supported size limit.")
            total += size
            require(total <= MAX_EXPANDED_BYTES, "Archive expanded size exceeds the safety limit.")
    paths = {safe_member_name(name): kind for name, kind, _, _ in entries}
    for name, (kind, target) in (link_targets or {}).items():
        resolved = safe_link_target(name, target, hardlink=kind == "hardlink")
        if kind == "hardlink":
            require(paths.get(resolved) == "file", "Archive hard link does not target a regular file.")
        else:
            candidate = resolved
            visited = set()
            for _ in range(128):
                require(candidate not in visited, "Archive symbolic link chain contains a cycle.")
                visited.add(candidate)
                is_redirected = False
                parts = candidate.split("/")
                for index in range(1, len(parts) + 1):
                    prefix = "/".join(parts[:index])
                    link = (link_targets or {}).get(prefix)
                    if link and link[0] == "symlink":
                        replacement = safe_link_target(prefix, link[1])
                        candidate = posixpath.join(replacement, *parts[index:])
                        is_redirected = True
                        break
                if not is_redirected:
                    break
            else:
                raise VerificationError("Archive symbolic link chain is too deep.")
            exists = candidate in paths or any(path.startswith(candidate + "/") for path in paths)
            require(exists, "Archive symbolic link target is missing.")
    return total


def read_zip(path):
    entries = []
    link_targets = {}
    try:
        with zipfile.ZipFile(path) as archive:
            infos = archive.infolist()
            for info in infos:
                mode = (info.external_attr >> 16) & 0xFFFF
                require(not (info.flag_bits & 1), "Encrypted ZIP entries are not accepted.")
                file_type = stat.S_IFMT(mode)
                kind = (
                    "directory" if info.is_dir() else
                    "symlink" if stat.S_ISLNK(mode) else
                    "file" if file_type in (0, stat.S_IFREG) else
                    "special"
                )
                entries.append((info.filename, kind, info.file_size, mode))
                if kind == "symlink":
                    require(info.file_size <= 4096, "ZIP symbolic link target is too large.")
                    target = archive.read(info).decode("utf-8")
                    link_targets[safe_member_name(info.filename)] = (kind, target)
            validate_entries(entries, link_targets)
            oversized = [
                info
                for info in infos
                if not info.is_dir()
                and info.file_size > 16 * 1024 * 1024
                and info.file_size > max(info.compress_size, 1) * MAX_COMPRESSION_RATIO
            ]
            require(not oversized, "ZIP compression ratio exceeds the safety limit.")
            require(archive.testzip() is None, "ZIP CRC verification failed.")
    except (zipfile.BadZipFile, OSError, EOFError, RuntimeError, ValueError) as error:
        if isinstance(error, VerificationError):
            raise
        raise VerificationError("ZIP archive is truncated, corrupt, or unreadable.") from error
    return {safe_member_name(name): (kind, size, mode) for name, kind, size, mode in entries}


def read_zip_member(path, name):
    try:
        with zipfile.ZipFile(path) as archive:
            info = archive.getinfo(name)
            require(info.file_size <= MAX_METADATA_BYTES, "Embedded package metadata is too large.")
            with archive.open(info) as stream:
                return stream.read(MAX_METADATA_BYTES + 1)
    except (KeyError, zipfile.BadZipFile, OSError, RuntimeError) as error:
        raise VerificationError("Required ZIP package metadata is unreadable.") from error


def read_zip_prefix(path, name, size=4096):
    try:
        with zipfile.ZipFile(path) as archive:
            info = archive.getinfo(name)
            require(info.file_size >= 8, "Embedded executable is truncated.")
            with archive.open(info) as stream:
                return stream.read(size)
    except (KeyError, zipfile.BadZipFile, OSError, RuntimeError) as error:
        raise VerificationError("Embedded executable is unreadable.") from error


def read_tar(path, mode="r:*"):
    entries = []
    link_targets = {}
    try:
        with tarfile.open(path, mode) as archive:
            members = archive.getmembers()
            members = [member for member in members if not (member.isdir() and member.name in (".", "./"))]
            records = []
            for member in members:
                kind = (
                    "directory" if member.isdir() else
                    "file" if member.isfile() else
                    "symlink" if member.issym() else
                    "hardlink" if member.islnk() else
                    "special"
                )
                name = member.name + ("/" if member.isdir() and not member.name.endswith("/") else "")
                records.append((name, kind, member.size, member.mode))
                if kind in ("symlink", "hardlink"):
                    link_targets[safe_member_name(name)] = (kind, member.linkname)
            total = validate_entries(records, link_targets)
            for member in members:
                if member.isfile():
                    stream = archive.extractfile(member)
                    require(stream is not None, "TAR member is unreadable.")
                    with stream:
                        remaining = member.size
                        while remaining:
                            block = stream.read(min(1024 * 1024, remaining))
                            require(block, "TAR member is truncated.")
                            remaining -= len(block)
                name = member.name + ("/" if member.isdir() and not member.name.endswith("/") else "")
                kind = (
                    "directory" if member.isdir() else
                    "file" if member.isfile() else
                    "symlink" if member.issym() else
                    "hardlink" if member.islnk() else
                    "special"
                )
                entries.append((safe_member_name(name), kind, member.size, member.mode))
    except (tarfile.TarError, OSError, EOFError, ValueError) as error:
        if isinstance(error, VerificationError):
            raise
        raise VerificationError("TAR archive is truncated, corrupt, or unreadable.") from error
    file_size = os.path.getsize(path)
    require(total <= max(file_size, 1) * MAX_COMPRESSION_RATIO or total <= 16 * 1024 * 1024, "TAR compression ratio exceeds the safety limit.")
    return {name: (kind, size, mode) for name, kind, size, mode in entries}


def read_tar_member(path, name):
    try:
        with tarfile.open(path, "r:*") as archive:
            member = archive.getmember(name)
            require(member.isfile() and member.size <= MAX_METADATA_BYTES, "Required TAR metadata is invalid.")
            stream = archive.extractfile(member)
            require(stream is not None, "Required TAR metadata is unreadable.")
            with stream:
                return stream.read(MAX_METADATA_BYTES + 1)
    except (KeyError, tarfile.TarError, OSError, EOFError) as error:
        raise VerificationError("Required TAR metadata is unreadable.") from error


def read_tar_prefix(path, name, size=4096):
    try:
        with tarfile.open(path, "r:*") as archive:
            member = archive.getmember(name)
            require(member.isfile() and member.size >= 8, "Embedded executable is truncated.")
            stream = archive.extractfile(member)
            require(stream is not None, "Embedded executable is unreadable.")
            with stream:
                return stream.read(size)
    except (KeyError, tarfile.TarError, OSError, EOFError) as error:
        raise VerificationError("Embedded executable is unreadable.") from error


def run_tar_stream(arguments):
    try:
        process = subprocess.Popen(arguments, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    except OSError as error:
        raise VerificationError(f"Required package inspection tool is unavailable: {arguments[0]}.") from error
    timer = threading.Timer(120, process.kill)
    timer.daemon = True
    timer.start()
    entries = []
    link_targets = {}
    total = 0
    try:
        with tarfile.open(fileobj=process.stdout, mode="r|") as archive:
            for member in archive:
                if member.isdir() and member.name in (".", "./"):
                    continue
                kind = (
                    "directory" if member.isdir() else
                    "file" if member.isfile() else
                    "symlink" if member.issym() else
                    "hardlink" if member.islnk() else
                    "special"
                )
                name = member.name + ("/" if member.isdir() and not member.name.endswith("/") else "")
                entries.append((name, kind, member.size, member.mode))
                if kind in ("symlink", "hardlink"):
                    link_targets[safe_member_name(name)] = (kind, member.linkname)
                if member.isfile():
                    stream = archive.extractfile(member)
                    require(stream is not None, "Package data member is unreadable.")
                    with stream:
                        while True:
                            block = stream.read(1024 * 1024)
                            if not block:
                                break
                            total += len(block)
                            require(total <= MAX_EXPANDED_BYTES, "Package data exceeds the safety limit.")
        validate_entries(entries, link_targets)
        archive_size = os.path.getsize(arguments[-1])
        require(
            total <= max(archive_size, 1) * MAX_COMPRESSION_RATIO or total <= 16 * 1024 * 1024,
            "Native package compression ratio exceeds the safety limit.",
        )
        process.wait(timeout=5)
        require(process.returncode == 0, "Native package metadata is corrupt.")
        return {safe_member_name(name): (kind, size, mode) for name, kind, size, mode in entries}
    except VerificationError:
        process.kill()
        process.wait()
        raise
    except (tarfile.TarError, OSError, subprocess.TimeoutExpired) as error:
        process.kill()
        process.wait()
        raise VerificationError("Native package archive is corrupt or unreadable.") from error
    finally:
        timer.cancel()
        if process.poll() is None:
            process.kill()
            process.wait()


def elf_architecture(data):
    require(len(data) >= 20 and data[:4] == b"\x7fELF", "Expected a valid ELF executable.")
    require(data[4] == 2 and data[6] == 1, "ELF executable class or version is invalid.")
    endian = "<" if data[5] == 1 else ">" if data[5] == 2 else None
    require(endian is not None, "ELF byte order is invalid.")
    machine = struct.unpack(endian + "H", data[18:20])[0]
    return machine


def verify_pe_header(data, arch, file_size):
    require(len(data) >= 64 and data[:2] == b"MZ", "Executable does not contain a PE DOS header.")
    offset = struct.unpack_from("<I", data, 0x3C)[0]
    require(64 <= offset <= 16 * 1024 * 1024, "PE header offset is invalid.")
    require(offset + 24 <= len(data) and data[offset:offset + 4] == b"PE\x00\x00", "Executable does not contain a PE header.")
    machine = struct.unpack_from("<H", data, offset + 4)[0]
    expected = native_architecture("windows", arch)
    require(machine in expected, "PE machine architecture does not match the target.")
    sections = struct.unpack_from("<H", data, offset + 6)[0]
    optional_size = struct.unpack_from("<H", data, offset + 20)[0]
    characteristics = struct.unpack_from("<H", data, offset + 22)[0]
    optional_offset = offset + 24
    optional_end = optional_offset + optional_size
    section_table_end = optional_end + sections * 40
    require(optional_size <= 8192 and section_table_end <= len(data), "PE headers are truncated or oversized.")
    optional_magic = struct.unpack_from("<H", data, optional_offset)[0]
    entry_point = struct.unpack_from("<I", data, optional_offset + 16)[0]
    size_of_image = struct.unpack_from("<I", data, optional_offset + 56)[0]
    size_of_headers = struct.unpack_from("<I", data, optional_offset + 60)[0]
    require(
        0 < sections <= 96
        and optional_size >= 112
        and characteristics & 0x0002
        and not characteristics & 0x2000
        and optional_magic == 0x020B
        and entry_point > 0
        and section_table_end <= size_of_headers <= file_size
        and size_of_headers < size_of_image,
        "PE executable structure is invalid or does not contain a 64-bit executable image.",
    )
    section_offset = optional_end
    for index in range(sections):
        section = section_offset + index * 40
        raw_size = struct.unpack_from("<I", data, section + 16)[0]
        raw_offset = struct.unpack_from("<I", data, section + 20)[0]
        require(
            raw_size == 0 or raw_offset >= size_of_headers and raw_offset + raw_size <= file_size,
            "PE section data extends beyond the executable file.",
        )


def verify_pe(path, arch):
    file_size = os.path.getsize(path)
    with open(path, "rb") as stream:
        data = stream.read(MAX_PE_HEADER_BYTES)
    verify_pe_header(data, arch, file_size)


def macho_architectures(data):
    require(len(data) >= 8, "Mach-O executable is truncated.")
    magic = data[:4]
    thin = {
        b"\xcf\xfa\xed\xfe": ("<", 64),
        b"\xfe\xed\xfa\xcf": (">", 64),
        b"\xce\xfa\xed\xfe": ("<", 32),
        b"\xfe\xed\xfa\xce": (">", 32),
    }
    if magic in thin:
        endian, _ = thin[magic]
        return {struct.unpack_from(endian + "I", data, 4)[0] & 0xFFFFFFFF}
    fat = {
        b"\xca\xfe\xba\xbe": (">", 20),
        b"\xbe\xba\xfe\xca": ("<", 20),
        b"\xca\xfe\xba\xbf": (">", 32),
        b"\xbf\xba\xfe\xca": ("<", 32),
    }
    require(magic in fat, "Expected a valid Mach-O executable.")
    endian, record_size = fat[magic]
    count = struct.unpack_from(endian + "I", data, 4)[0]
    require(0 < count <= 32 and len(data) >= 8 + count * record_size, "Universal Mach-O header is invalid.")
    return {
        struct.unpack_from(endian + "I", data, 8 + index * record_size)[0] & 0xFFFFFFFF
        for index in range(count)
    }


def verify_macho(data, arch, platform="macos"):
    actual = macho_architectures(data)
    required = set(native_architecture(platform, arch))
    require(required == actual, "Mach-O architecture does not match the target.")


def extract_zip_members(path, members, destination, validated_entries):
    wanted = {safe_member_name(name.rstrip("/")) for name in members}
    with zipfile.ZipFile(path) as archive:
        selected = []
        for info in archive.infolist():
            name = safe_member_name(info.filename)
            if not any(name == prefix or name.startswith(prefix + "/") for prefix in wanted):
                continue
            output = Path(destination, *PurePosixPath(name).parts)
            kind = validated_entries.get(name, (None,))[0]
            require(kind is not None, "ZIP extraction member was not validated.")
            selected.append((info, name, output, kind))
        for info, _, output, kind in selected:
            if kind == "directory":
                output.mkdir(parents=True, exist_ok=True)
        for info, _, output, kind in selected:
            if kind != "file":
                continue
            output.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(info) as source, output.open("wb") as target:
                shutil.copyfileobj(source, target)
            output.chmod((info.external_attr >> 16) & 0o777 or 0o600)
        for info, name, output, kind in selected:
            if kind != "symlink":
                continue
            target = archive.read(info).decode("utf-8")
            safe_link_target(name, target)
            output.parent.mkdir(parents=True, exist_ok=True)
            os.symlink(target, output)


def verify_portable(path, entries, target, names, mode):
    root = names.get("productRoot")
    launcher = names.get("launcher")
    require(isinstance(root, str) and isinstance(launcher, str), "Portable product naming is missing.")
    top = {name.split("/", 1)[0] for name in entries}
    require(top == {root}, "Portable archive must contain exactly one product root.")
    required = {f"{root}/App", f"{root}/Data", f"{root}/Other"}
    require(required.issubset(entries), "Portable package is missing App, Data, or Other.")
    require(all(entries[name][0] == "directory" for name in required), "Portable package roots must be directories.")
    root_children = {
        name.split("/", 1)[1].split("/", 1)[0]
        for name in entries
        if name.startswith(root + "/")
    }
    require(root_children == {"App", "Data", "Other", launcher}, "Portable product root has unexpected or missing members.")
    require(not any(name.startswith(f"{root}/{root}/") for name in entries), "Portable product root is nested more than once.")
    require(not any(name.startswith(f"{root}/Data/") for name in entries), "Portable Data directory must be empty.")
    app_files = [name for name, item in entries.items() if name.startswith(f"{root}/App/") and item[0] == "file"]
    require(app_files, "Portable App directory is empty.")
    launcher_path = f"{root}/{launcher}"
    require(launcher_path in entries, "Portable launcher is missing.")
    platform = target["platform"]
    if platform == "windows":
        application = f"{root}/App/{names['executable']}"
        require(entries.get(application, (None,))[0] == "file", "Portable Windows application entry is missing.")
        require(entries.get(launcher_path, (None,))[0] == "file", "Portable Windows launcher must be a regular file.")
        with tempfile.TemporaryDirectory(prefix="aw-portable-") as temporary:
            extract_zip_members(path, [application, launcher_path], temporary, entries)
            application_path = str(Path(temporary, *PurePosixPath(application).parts))
            launcher_file = str(Path(temporary, *PurePosixPath(launcher_path).parts))
            verify_pe(application_path, target["arch"])
            verify_pe(launcher_file, target["arch"])
            if target.get("signature_required", False) and mode == "native":
                require(os.name == "nt", "Authenticode verification requires a Windows runner.")
                run_tool(["signtool", "verify", "/pa", "/all", application_path])
                run_tool(["signtool", "verify", "/pa", "/all", launcher_file])
    elif platform == "linux":
        application = f"{root}/App/{names['executable']}"
        require(entries.get(application, (None,))[0] == "file", "Portable Linux application entry is missing.")
        data = read_zip_prefix(path, application) if path.lower().endswith(".zip") else read_tar_prefix(path, application)
        require(
            elf_architecture(data) in native_architecture("linux", target["arch"]),
            "Portable Linux application architecture does not match the target.",
        )
        require(entries[launcher_path][0] == "file", "Portable Linux launcher must be a regular file.")
        require(entries[launcher_path][2] & stat.S_IXUSR, "Portable Linux launcher must be executable.")
    else:
        app_info = f"{launcher_path}/Contents/Info.plist"
        require(entries.get(app_info, (None,))[0] == "file", "Portable macOS launcher is missing Info.plist.")
        plist = plistlib.loads(read_zip_member(path, app_info)) if path.lower().endswith(".zip") else plistlib.loads(read_tar_member(path, app_info))
        executable = plist.get("CFBundleExecutable") if isinstance(plist, dict) else None
        require(isinstance(executable, str) and executable and "/" not in executable and "\\" not in executable, "Portable macOS launcher has an invalid executable declaration.")
        executable_path = f"{launcher_path}/Contents/MacOS/{executable}"
        require(entries.get(executable_path, (None,))[0] == "file", "Portable macOS launcher executable is missing.")
        data = read_zip_prefix(path, executable_path) if path.lower().endswith(".zip") else read_tar_member(path, executable_path)
        verify_macho(data, target["arch"], "macos")
        if target.get("signature_required", False) and mode == "native":
            require(sys.platform == "darwin", "Code-signature verification requires a macOS runner.")
            with tempfile.TemporaryDirectory(prefix="aw-portable-") as temporary:
                require(path.lower().endswith(".zip"), "Native signature verification requires a ZIP archive.")
                extract_zip_members(path, [launcher_path], temporary, entries)
                run_tool(["codesign", "--verify", "--deep", "--strict", str(Path(temporary, *PurePosixPath(launcher_path).parts))])


def read_json_bytes(raw, message):
    try:
        value = json.loads(raw)
    except (json.JSONDecodeError, UnicodeDecodeError) as error:
        raise VerificationError(message) from error
    require(isinstance(value, dict), message)
    return value


def verify_tgz(path, entries):
    package_path = "package/package.json"
    require(package_path in entries, "TGZ package is missing package.json.")
    package = read_json_bytes(read_tar_member(path, package_path), "TGZ package.json is invalid.")
    require(isinstance(package.get("name"), str) and package["name"], "TGZ package name is missing.")
    require(isinstance(package.get("version"), str) and package["version"], "TGZ package version is missing.")
    require(any(key in package for key in ("main", "module", "exports", "bin")), "TGZ package entry is missing.")
    entry_paths = []
    for key in ("main", "module"):
        value = package.get(key)
        if value is not None:
            require(isinstance(value, str) and value, f"TGZ {key} entry is invalid.")
            entry_paths.append(value)
    binary = package.get("bin")
    if isinstance(binary, str):
        entry_paths.append(binary)
    elif binary is not None:
        require(isinstance(binary, dict), "TGZ bin entry must be a path or object.")
        entry_paths.extend(binary.values())
    for value in entry_paths:
        require(isinstance(value, str) and value, "TGZ package entry path is invalid.")
        normalized = safe_member_name("package/" + remove_prefix(value, "./"))
        require(normalized in entries and entries[normalized][0] == "file", "TGZ package entry file is missing.")
    exports = package.get("exports")
    export_paths = []
    def collect_export_paths(value):
        if isinstance(value, str):
            if value.startswith("./"):
                export_paths.append(value)
        elif isinstance(value, dict):
            for nested in value.values():
                collect_export_paths(nested)
        elif isinstance(value, list):
            for nested in value:
                collect_export_paths(nested)
    if exports is not None:
        collect_export_paths(exports)
    for value in export_paths:
        if "*" in value:
            require(value.count("*") == 1, "TGZ export pattern is unsupported.")
            prefix, suffix = value.split("*", 1)
            probe = safe_member_name("package/" + remove_prefix(value, "./").replace("*", "wildcard"))
            normalized_prefix = probe.split("wildcard", 1)[0]
            require(
                any(
                    item[0] == "file"
                    and name.startswith(normalized_prefix)
                    and name.endswith(suffix)
                    and len(name) > len(normalized_prefix) + len(suffix)
                    for name, item in entries.items()
                ),
                "TGZ exported package pattern matches no file.",
            )
        else:
            normalized = safe_member_name("package/" + remove_prefix(value, "./"))
            require(normalized in entries and entries[normalized][0] == "file", "TGZ exported package file is missing.")
    for key in ("dependencies", "optionalDependencies", "peerDependencies"):
        value = package.get(key, {})
        require(isinstance(value, dict), f"TGZ {key} must be an object.")
        require(all(isinstance(name, str) and isinstance(version, str) and version for name, version in value.items()), f"TGZ {key} contains an invalid declaration.")


def verify_cli(path, entries, target):
    platform = target["platform"]
    expected = set(native_architecture(platform, target["arch"]))
    suffixes = {".exe", ".dll", ".so", ".dylib", ".bin"}
    found = 0
    for name, (kind, _, mode) in entries.items():
        if kind != "file" or not (mode & stat.S_IXUSR or Path(name).suffix.lower() in suffixes):
            continue
        prefix = (
            read_zip_prefix(path, name, MAX_PE_HEADER_BYTES)
            if path.lower().endswith(".zip")
            else read_tar_prefix(path, name, MAX_PE_HEADER_BYTES)
        )
        if platform == "windows" and prefix.startswith(b"MZ"):
            verify_pe_header(prefix, target["arch"], entries[name][1])
            found += 1
        elif platform == "linux" and prefix.startswith(b"\x7fELF"):
            require(elf_architecture(prefix) in expected, "CLI ELF architecture does not match the target.")
            found += 1
        elif platform == "macos" and prefix[:4] in {
            b"\xcf\xfa\xed\xfe", b"\xfe\xed\xfa\xcf", b"\xce\xfa\xed\xfe", b"\xfe\xed\xfa\xce",
            b"\xca\xfe\xba\xbe", b"\xbe\xba\xfe\xca", b"\xca\xfe\xba\xbf", b"\xbf\xba\xfe\xca",
        }:
            verify_macho(prefix, target["arch"], "macos")
            found += 1
    require(found > 0, "CLI archive does not contain a native executable for its declared target.")


def verify_deb(path, target):
    require(shutil.which("dpkg-deb") is not None, "dpkg-deb is required to verify DEB packages.")
    package_name = run_tool(["dpkg-deb", "--field", path, "Package"]).decode("utf-8", "replace").strip()
    version = run_tool(["dpkg-deb", "--field", path, "Version"]).decode("utf-8", "replace").strip()
    require(bool(package_name) and bool(version), "DEB package name or version is missing.")
    architecture = run_tool(["dpkg-deb", "--field", path, "Architecture"]).decode("utf-8", "replace").strip()
    expected = set(native_architecture("deb", target["arch"])) | {"all"}
    require(architecture in expected, "DEB architecture does not match the target.")
    control = run_tar_stream(["dpkg-deb", "--ctrl-tarfile", path])
    require(control.get("control", (None,))[0] == "file", "DEB control archive is missing its control file.")
    run_tar_stream(["dpkg-deb", "--fsys-tarfile", path])
    run_tool(["dpkg-deb", "--info", path])


def android_tool(name):
    path = shutil.which(name)
    if path:
        return path
    sdk = os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT")
    if not sdk:
        return None
    suffix = ".exe" if os.name == "nt" else ""
    candidates = sorted(Path(sdk, "build-tools").glob(f"*/{name}{suffix}"), reverse=True)
    return str(candidates[0]) if candidates else None


def verify_apk(path, target, mode):
    entries = read_zip(path)
    require("AndroidManifest.xml" in entries, "APK is missing AndroidManifest.xml.")
    verify_android_abis(entries, target["arch"], "APK")
    if mode == "native":
        aapt = android_tool("aapt")
        require(aapt is not None, "Android aapt is required to verify APK manifests.")
        output = run_tool([aapt, "dump", "badging", path]).decode("utf-8", "replace")
        require(re.search(r"^package: name='[^']+'", output, re.MULTILINE) is not None, "APK package manifest is invalid.")
        apk_signer = android_tool("apksigner")
        if target.get("signature_required", False):
            require(apk_signer is not None, "apksigner is required by the signature policy.")
            run_tool([apk_signer, "verify", "--verbose", "--print-certs", path])


def verify_android_abis(entries, arch, label):
    abis = set(native_architecture("android", arch))
    packaged_abis = {
        match.group(1)
        for name, item in entries.items()
        if item[0] == "file"
        for match in [re.search(r"(?:^|/)lib/([^/]+)/", name)]
        if match is not None
    }
    require(
        not packaged_abis or packaged_abis == abis,
        f"{label} native libraries do not exactly match the target architectures.",
    )


def verify_aab(path, target, mode):
    entries = read_zip(path)
    require("BundleConfig.pb" in entries and "base/manifest/AndroidManifest.xml" in entries, "AAB is missing bundle metadata or a base module manifest.")
    verify_android_abis(entries, target["arch"], "AAB")
    if mode == "native":
        bundletool = os.environ.get("BUNDLETOOL_JAR", "")
        if bundletool:
            run_tool(["java", "-jar", bundletool, "validate", f"--bundle={path}"])
        else:
            command = shutil.which("bundletool")
            require(command is not None, "bundletool is required to verify AAB bundles.")
            run_tool([command, "validate", f"--bundle={path}"])
        if target.get("signature_required", False):
            run_tool(["jarsigner", "-verify", "-strict", "-certs", path])


def verify_ipa(path, target, mode):
    entries = read_zip(path)
    infos = [
        name
        for name, item in entries.items()
        if item[0] == "file" and re.fullmatch(r"Payload/[^/]+\.app/Info\.plist", name)
    ]
    require(len(infos) == 1, "IPA must contain one application Info.plist in Payload.")
    info_path = infos[0]
    try:
        plist = plistlib.loads(read_zip_member(path, info_path))
    except (plistlib.InvalidFileException, ValueError) as error:
        raise VerificationError("IPA Info.plist is invalid.") from error
    require(isinstance(plist, dict) and plist.get("CFBundlePackageType") == "APPL", "IPA application metadata is invalid.")
    executable = plist.get("CFBundleExecutable")
    require(isinstance(executable, str) and executable and "/" not in executable and "\\" not in executable, "IPA executable declaration is invalid.")
    app_root = info_path.rsplit("/", 1)[0]
    executable_path = f"{app_root}/{executable}"
    require(entries.get(executable_path, (None,))[0] == "file", "IPA application executable is missing.")
    data = read_zip_prefix(path, executable_path)
    verify_macho(data, target["arch"], "ios")
    if mode == "native" and target.get("signature_required", False):
        with tempfile.TemporaryDirectory(prefix="aw-ipa-") as temporary:
            extract_zip_members(path, [app_root], temporary, entries)
            run_tool(["codesign", "--verify", "--deep", "--strict", str(Path(temporary, *PurePosixPath(app_root).parts))])


def verify_dmg(path, target, mode):
    size = os.path.getsize(path)
    require(size >= 512, "DMG image is truncated.")
    with open(path, "rb") as stream:
        stream.seek(size - 512)
        require(stream.read(4) == b"koly", "DMG image is missing its UDIF trailer.")
    if mode == "native":
        require(shutil.which("hdiutil") is not None, "hdiutil is required to verify DMG images.")
        run_tool(["hdiutil", "verify", path], timeout=300)
        if target.get("signature_required", False):
            run_tool(["codesign", "--verify", "--deep", "--strict", path], timeout=120)


def verify_appimage(path, target, mode):
    with open(path, "rb") as stream:
        header = stream.read(64)
    require(len(header) >= 11 and header[8:11] in (b"AI\x01", b"AI\x02"), "AppImage marker is missing.")
    require(
        elf_architecture(header) in native_architecture("linux", target["arch"]),
        "AppImage ELF architecture does not match the target.",
    )
    if mode != "native":
        return
    appimage_type = header[10]
    if appimage_type == 1:
        isoinfo = shutil.which("isoinfo")
        require(isoinfo is not None, "isoinfo is required to inspect Type 1 AppImages.")
        listing = run_tool([isoinfo, "-i", path, "-f"], timeout=120).decode("utf-8", "replace")
        require(re.search(r"^/?AppRun$", listing, re.MULTILINE) is not None, "AppImage filesystem is missing AppRun.")
        return
    unsquashfs = shutil.which("unsquashfs")
    require(unsquashfs is not None, "unsquashfs is required to inspect Type 2 AppImages.")
    with open(path, "rb") as stream:
        with mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as image:
            offset = image.find(b"hsqs", 64)
            valid_offset = None
            while offset >= 0 and offset + 96 <= len(image):
                try:
                    block_size = struct.unpack_from("<I", image, offset + 12)[0]
                    major, minor = struct.unpack_from("<HH", image, offset + 28)
                    bytes_used = struct.unpack_from("<Q", image, offset + 40)[0]
                    if major == 4 and minor == 0 and 4096 <= block_size <= 1_048_576 and bytes_used >= 96 and offset + bytes_used <= len(image):
                        valid_offset = offset
                        break
                except struct.error:
                    pass
                offset = image.find(b"hsqs", offset + 4)
    require(valid_offset is not None, "AppImage does not contain a valid SquashFS filesystem.")
    listing = run_tool([unsquashfs, "-ll", "-offset", str(valid_offset), path], timeout=180).decode("utf-8", "replace")
    require(re.search(r"(?:^|\s)(?:squashfs-root/)?AppRun(?:\s|$)", listing, re.MULTILINE) is not None, "AppImage filesystem is missing AppRun.")


def json_member(path, name):
    return read_json_bytes(read_tar_member(path, name), f"OCI JSON metadata is invalid: {name}.")


def verify_oci(path, target):
    entries = read_tar(path, "r:*")
    require("oci-layout" in entries and "index.json" in entries, "OCI archive is missing its layout metadata.")
    layout = json_member(path, "oci-layout")
    require(layout.get("imageLayoutVersion") == "1.0.0", "OCI layout version is unsupported.")
    index = json_member(path, "index.json")
    require(index.get("schemaVersion") == 2 and isinstance(index.get("manifests"), list) and index["manifests"], "OCI index is invalid.")
    platforms = set()
    pending = list(index["manifests"])
    visited = set()

    def blob(descriptor):
        require(isinstance(descriptor, dict), "OCI descriptor is invalid.")
        media_type = descriptor.get("mediaType", "")
        require(isinstance(media_type, str) and media_type, "OCI descriptor media type is missing or invalid.")
        digest = descriptor.get("digest")
        match = re.fullmatch(r"sha256:([0-9a-f]{64})", digest or "")
        require(match is not None, "OCI descriptor digest is invalid.")
        name = f"blobs/sha256/{match.group(1)}"
        require(name in entries and entries[name][0] == "file", "OCI descriptor references a missing blob.")
        size = descriptor.get("size")
        require(isinstance(size, int) and size == entries[name][1], "OCI descriptor size does not match its blob.")
        hasher = hashlib.sha256()
        try:
            with tarfile.open(path, "r:*") as archive:
                member = archive.getmember(name)
                stream = archive.extractfile(member)
                require(stream is not None, "OCI blob is unreadable.")
                with stream:
                    while True:
                        block = stream.read(1024 * 1024)
                        if not block:
                            break
                        hasher.update(block)
        except (KeyError, tarfile.TarError, OSError) as error:
            raise VerificationError("OCI blob is unreadable.") from error
        require(hasher.hexdigest() == match.group(1), "OCI blob digest verification failed.")
        is_json = media_type.endswith("+json")
        if is_json:
            require(size <= MAX_METADATA_BYTES, "OCI JSON metadata blob exceeds its size limit.")
            return read_json_bytes(read_tar_member(path, name), "OCI JSON blob is invalid.")
        return None

    while pending:
        descriptor = pending.pop()
        digest = descriptor.get("digest") if isinstance(descriptor, dict) else None
        require(isinstance(digest, str), "OCI descriptor digest is missing.")
        if digest in visited:
            continue
        visited.add(digest)
        document = blob(descriptor)
        if not isinstance(document, dict):
            continue
        manifests = document.get("manifests")
        if isinstance(manifests, list):
            pending.extend(manifests)
            continue
        config = document.get("config")
        config_document = blob(config)
        require(isinstance(config_document, dict), "OCI image configuration is invalid.")
        os_name = config_document.get("os")
        architecture = config_document.get("architecture")
        require(os_name == "linux", "OCI image is not a Linux image.")
        platforms.add(architecture)
        for layer in document.get("layers", []):
            blob(layer)
    expected = set(native_architecture("oci", target["arch"]))
    require(expected == platforms, "OCI image platform coverage does not match the target.")


def verify(target, names, path, mode):
    require(mode in ("native", "structural"), "Packaging verification mode is invalid.")
    require(os.path.isfile(path) and not os.path.islink(path) and os.path.getsize(path) > 0, "Expected a nonempty regular release asset.")
    fmt = target["format"]
    signature_required = target.get("signature_required", False)
    if fmt in ("zip", "apk", "aab", "ipa"):
        entries = read_zip(path)
    elif fmt in ("tar.gz", "tgz"):
        with open(path, "rb") as stream:
            require(stream.read(3) == b"\x1f\x8b\x08", "Expected a gzip-compressed archive.")
        entries = read_tar(path, "r:gz")
    elif fmt == "oci":
        verify_oci(path, target)
        entries = None
    elif fmt == "exe":
        verify_pe(path, target["arch"])
        entries = None
    elif fmt == "deb":
        verify_deb(path, target)
        entries = None
    elif fmt == "dmg":
        verify_dmg(path, target, mode)
        entries = None
    elif fmt == "appimage":
        verify_appimage(path, target, mode)
        entries = None
    else:
        raise VerificationError("No verifier exists for the declared packaging format.")

    if fmt in ("zip", "tar.gz") and target["type"] == "cli":
        verify_cli(path, entries, target)
    if fmt in ("zip", "tar.gz") and target["type"] == "portable":
        verify_portable(path, entries, target, names, mode)
    elif fmt == "apk":
        verify_apk(path, target, mode)
    elif fmt == "aab":
        verify_aab(path, target, mode)
    elif fmt == "ipa":
        verify_ipa(path, target, mode)
    elif fmt == "tgz":
        verify_tgz(path, entries)
    if signature_required and mode == "native" and fmt == "exe":
        require(os.name == "nt", "Authenticode verification requires a Windows runner.")
        run_tool(["signtool", "verify", "/pa", "/all", path])
    if signature_required and mode == "native" and fmt == "dmg":
        require(sys.platform == "darwin", "Code-signature verification requires a macOS runner.")
    signature = "required-and-verified" if signature_required and mode == "native" else "required-not-checked" if signature_required else "not-required"
    return {"format": fmt, "signature": signature}


def main():
    if len(sys.argv) != 5:
        raise VerificationError("Usage: verify-packaging-asset.py <target-json> <names-json> <asset> <mode>")
    target = json.loads(sys.argv[1])
    names = json.loads(sys.argv[2])
    require(isinstance(target, dict) and isinstance(names, dict), "Packaging verification input is invalid.")
    result = verify(target, names, sys.argv[3], sys.argv[4])
    print(json.dumps(result, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except VerificationError as error:
        print(f"::error::{error}", file=sys.stderr)
        raise SystemExit(66)
    except (OSError, ValueError, KeyError, TypeError, struct.error) as error:
        print("::error::Packaging verification failed closed.", file=sys.stderr)
        raise SystemExit(66) from error
