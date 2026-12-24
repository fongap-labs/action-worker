//! Archive member safety for release asset verification.
//!
//! Names must stay inside the archive root, be portable across supported
//! filesystems, and never alias another member through case or link tricks.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use serde_json::Value;

pub const MAX_ENTRIES: usize = 40_000;
pub const MAX_EXPANDED_BYTES: u64 = 2 * 1024 * 1024 * 1024;
pub const MAX_ENTRY_BYTES: u64 = 1024 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchiveEntry {
    pub name: String,
    pub kind: String,
    pub size: u64,
    pub mode: u32,
}

fn normalized_parts(path: &str) -> Vec<&str> {
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|last| *last != "..") {
                    parts.pop();
                } else {
                    parts.push("..");
                }
            }
            other => parts.push(other),
        }
    }
    parts
}

fn normpath(path: &str) -> String {
    let parts = normalized_parts(path);
    if parts.is_empty() {
        ".".to_string()
    } else {
        parts.join("/")
    }
}

fn posix_dirname(path: &str) -> &str {
    match path.rfind('/') {
        Some(0) => "/",
        Some(index) => &path[..index],
        None => ".",
    }
}

fn posix_join(base: &str, target: &str) -> String {
    if base.is_empty() || base == "." {
        target.to_string()
    } else if target.is_empty() {
        base.to_string()
    } else {
        format!("{base}/{target}")
    }
}

fn is_reserved_windows_name(part: &str) -> bool {
    let stem = part.split('.').next().unwrap_or("").to_ascii_lowercase();
    matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
        || (stem.len() == 4
            && (stem.starts_with("com") || stem.starts_with("lpt"))
            && matches!(stem.as_bytes()[3], b'1'..=b'9'))
}

pub fn safe_member_name(name: &str) -> Result<String, String> {
    if name.is_empty() || name.contains('\0') {
        return Err("Archive member path is invalid.".to_string());
    }
    if name.contains('\\') || name.starts_with('/') {
        return Err("Archive member path is absolute or malformed.".to_string());
    }
    let bytes = name.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err("Archive member path is absolute or malformed.".to_string());
    }
    let mut name = name;
    while let Some(stripped) = name.strip_prefix("./") {
        name = stripped;
    }
    if name.is_empty() {
        return Err("Archive member path is invalid.".to_string());
    }
    let trimmed = name.strip_suffix('/').unwrap_or(name);
    let parts: Vec<&str> = trimmed.split('/').collect();
    if parts.iter().any(|part| matches!(*part, "" | "." | "..")) {
        return Err("Archive member path escapes its root.".to_string());
    }
    if parts.iter().any(|part| part.contains(':')) {
        return Err(
            "Archive member path contains a platform-specific stream name.".to_string(),
        );
    }
    if parts.iter().any(|part| {
        part.ends_with('.')
            || part.ends_with(' ')
            || part.bytes().any(|byte| matches!(byte, b'<' | b'>' | b'"' | b'|' | b'?' | b'*'))
            || is_reserved_windows_name(part)
    }) {
        return Err(
            "Archive member path is not portable across supported filesystems.".to_string(),
        );
    }
    let normalized = normpath(trimmed);
    if normalized != trimmed || normalized.is_empty() || normalized == "." {
        return Err("Archive member path is not canonical.".to_string());
    }
    Ok(normalized)
}

pub fn safe_link_target(name: &str, target: &str, hardlink: bool) -> Result<String, String> {
    if target.is_empty() || target.contains('\0') {
        return Err("Archive link target is invalid.".to_string());
    }
    if target.contains('\\') || target.starts_with('/') {
        return Err("Archive link target is absolute or malformed.".to_string());
    }
    let bytes = target.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err("Archive link target is absolute or malformed.".to_string());
    }
    if target.split('/').any(|part| part.contains(':')) {
        return Err(
            "Archive link target contains a platform-specific stream name.".to_string(),
        );
    }
    let base = if hardlink { "" } else { posix_dirname(name) };
    let resolved = normpath(&posix_join(base, target));
    if resolved.is_empty()
        || resolved == "."
        || resolved == ".."
        || resolved.starts_with("../")
    {
        return Err("Archive link escapes its root.".to_string());
    }
    Ok(resolved)
}

pub fn validate_entries(
    entries: &[ArchiveEntry],
    link_targets: &BTreeMap<String, (String, String)>,
) -> Result<u64, String> {
    if entries.is_empty() || entries.len() > MAX_ENTRIES {
        return Err("Archive entry count is outside the supported limit.".to_string());
    }
    let mut seen: BTreeMap<String, String> = BTreeMap::new();
    let mut children: BTreeSet<String> = BTreeSet::new();
    let mut total: u64 = 0;
    for entry in entries {
        let normalized = safe_member_name(&entry.name)?;
        let key = normalized.to_lowercase();
        if seen.contains_key(&key) {
            return Err("Archive contains duplicate or case-conflicting members.".to_string());
        }
        if !matches!(
            entry.kind.as_str(),
            "file" | "directory" | "symlink" | "hardlink"
        ) {
            return Err("Archive contains a special file.".to_string());
        }
        let parts: Vec<&str> = key.split('/').collect();
        let mut parents = Vec::new();
        for index in 1..parts.len() {
            let parent = parts[..index].join("/");
            parents.push(parent.clone());
            if matches!(
                seen.get(&parent).map(String::as_str),
                Some("file" | "symlink" | "hardlink")
            ) {
                return Err(
                    "Archive member conflicts with a file or link path.".to_string()
                );
            }
        }
        if matches!(entry.kind.as_str(), "file" | "symlink" | "hardlink")
            && children.contains(&key)
        {
            return Err("Archive member conflicts with a non-directory path.".to_string());
        }
        seen.insert(key, entry.kind.clone());
        children.extend(parents);
        if entry.kind == "file" {
            if entry.size > MAX_ENTRY_BYTES {
                return Err("Archive member exceeds the supported size limit.".to_string());
            }
            total = total.saturating_add(entry.size);
            if total > MAX_EXPANDED_BYTES {
                return Err("Archive expanded size exceeds the safety limit.".to_string());
            }
        }
    }
    let paths: BTreeMap<String, String> = entries
        .iter()
        .filter_map(|entry| {
            safe_member_name(&entry.name)
                .ok()
                .map(|name| (name, entry.kind.clone()))
        })
        .collect();
    for (name, (kind, target)) in link_targets {
        let resolved = safe_link_target(name, target, kind == "hardlink")?;
        if kind == "hardlink" {
            if paths.get(&resolved).map(String::as_str) != Some("file") {
                return Err("Archive hard link does not target a regular file.".to_string());
            }
            continue;
        }
        let mut candidate = resolved;
        let mut visited = BTreeSet::new();
        let mut resolved_chain = false;
        for _ in 0..128 {
            if !visited.insert(candidate.clone()) {
                return Err("Archive symbolic link chain contains a cycle.".to_string());
            }
            let parts: Vec<&str> = candidate.split('/').collect();
            let mut redirected = false;
            for index in 1..=parts.len() {
                let prefix = parts[..index].join("/");
                if let Some((kind, target)) = link_targets.get(&prefix) {
                    if kind == "symlink" {
                        let replacement = safe_link_target(&prefix, target, false)?;
                        candidate = posix_join(&replacement, &parts[index..].join("/"));
                        redirected = true;
                        break;
                    }
                }
            }
            if !redirected {
                resolved_chain = true;
                break;
            }
        }
        if !resolved_chain {
            return Err("Archive symbolic link chain is too deep.".to_string());
        }
        let exists = paths.contains_key(&candidate)
            || paths
                .keys()
                .any(|path| path.starts_with(&format!("{candidate}/")));
        if !exists {
            return Err("Archive symbolic link target is missing.".to_string());
        }
    }
    Ok(total)
}

pub type ArchiveListing = BTreeMap<String, (String, u64, u32)>;

pub fn read_zip<R: std::io::Read + std::io::Seek>(
    reader: R,
) -> Result<ArchiveListing, String> {
    let mut archive = zip::ZipArchive::new(reader)
        .map_err(|_| "ZIP archive is truncated, corrupt, or unreadable.".to_string())?;
    let mut entries = Vec::new();
    let mut links = BTreeMap::new();
    for index in 0..archive.len() {
        let mut member = archive
            .by_index(index)
            .map_err(|_| "ZIP archive is truncated, corrupt, or unreadable.".to_string())?;
        if member.encrypted() {
            return Err("Encrypted ZIP entries are not accepted.".to_string());
        }
        let name = member
            .name()
            .map(|name| name.to_string())
            .unwrap_or_default();
        let mode = member.unix_mode().unwrap_or(0);
        let kind = if member.is_dir() {
            "directory"
        } else if member.is_symlink() {
            "symlink"
        } else if member.is_file() {
            "file"
        } else {
            "special"
        };
        let size = member.size();
        entries.push(ArchiveEntry {
            name: name.clone(),
            kind: kind.to_string(),
            size,
            mode,
        });
        if kind == "symlink" {
            if size > 4096 {
                return Err("ZIP symbolic link target is too large.".to_string());
            }
            let mut target = String::new();
            use std::io::Read;
            member
                .read_to_string(&mut target)
                .map_err(|_| "Required ZIP package metadata is unreadable.".to_string())?;
            links.insert(safe_member_name(&name)?, (kind.to_string(), target));
        } else if kind == "file" {
            if size > 16 * 1024 * 1024 && size > member.compressed_size().max(1) * 1000 {
                return Err("ZIP compression ratio exceeds the safety limit.".to_string());
            }
            // Reading to EOF validates the member CRC.
            std::io::copy(&mut member, &mut std::io::sink())
                .map_err(|_| "ZIP CRC verification failed.".to_string())?;
        }
    }
    validate_entries(&entries, &links)?;
    Ok(entries
        .into_iter()
        .filter_map(|entry| {
            safe_member_name(&entry.name)
                .ok()
                .map(|name| (name, (entry.kind, entry.size, entry.mode)))
        })
        .collect())
}

pub fn read_tar<R: std::io::Read>(reader: R, archive_size: u64) -> Result<ArchiveListing, String> {
    let mut archive = tar::Archive::new(reader);
    let iterator = archive
        .entries()
        .map_err(|_| "TAR archive is truncated, corrupt, or unreadable.".to_string())?;
    let mut entries = Vec::new();
    let mut links = BTreeMap::new();
    let mut total: u64 = 0;
    for entry in iterator {
        let mut entry = entry
            .map_err(|_| "TAR archive is truncated, corrupt, or unreadable.".to_string())?;
        let kind = match entry.header().entry_type() {
            tar::EntryType::Regular | tar::EntryType::Continuous => "file",
            tar::EntryType::Directory => "directory",
            tar::EntryType::Symlink => "symlink",
            tar::EntryType::Link => "hardlink",
            _ => "special",
        };
        let path = entry
            .path()
            .map_err(|_| "TAR archive member path is invalid.".to_string())?
            .to_string_lossy()
            .to_string();
        if kind == "directory" && (path == "." || path == "./") {
            continue;
        }
        let name = if kind == "directory" && !path.ends_with('/') {
            format!("{path}/")
        } else {
            path
        };
        let size = entry
            .header()
            .size()
            .map_err(|_| "TAR archive member size is invalid.".to_string())?;
        let mode = entry.header().mode().unwrap_or(0);
        entries.push(ArchiveEntry {
            name: name.clone(),
            kind: kind.to_string(),
            size,
            mode,
        });
        if matches!(kind, "symlink" | "hardlink") {
            let target = entry
                .link_name()
                .ok()
                .flatten()
                .map(|path| path.to_string_lossy().to_string())
                .unwrap_or_default();
            links.insert(safe_member_name(&name)?, (kind.to_string(), target));
        }
        if kind == "file" {
            let copied = std::io::copy(&mut entry, &mut std::io::sink())
                .map_err(|_| "TAR member is truncated.".to_string())?;
            if copied != size {
                return Err("TAR member is truncated.".to_string());
            }
            total = total.saturating_add(copied);
        }
    }
    let mut remaining = archive.into_inner();
    std::io::copy(&mut remaining, &mut std::io::sink())
        .map_err(|_| "TAR archive is truncated, corrupt, or unreadable.".to_string())?;
    if total > archive_size.max(1).saturating_mul(1000) && total > 16 * 1024 * 1024 {
        return Err("TAR compression ratio exceeds the safety limit.".to_string());
    }
    validate_entries(&entries, &links)?;
    Ok(entries
        .into_iter()
        .filter_map(|entry| {
            safe_member_name(&entry.name)
                .ok()
                .map(|name| (name, (entry.kind, entry.size, entry.mode)))
        })
        .collect())
}

#[cfg(windows)]
fn filesystem_path(path: &Path) -> std::path::PathBuf {
    let text = path.to_string_lossy();
    if text.starts_with(r"\\?\") {
        return path.to_path_buf();
    }
    if let Some(rest) = text.strip_prefix(r"\\") {
        return std::path::PathBuf::from(format!(r"\\?\UNC\{rest}"));
    }
    if text.as_bytes().get(1) == Some(&b':') {
        return std::path::PathBuf::from(format!(r"\\?\{text}"));
    }
    path.to_path_buf()
}

#[cfg(not(windows))]
fn filesystem_path(path: &Path) -> std::path::PathBuf {
    path.to_path_buf()
}

fn member_path(root: &Path, name: &str) -> Result<std::path::PathBuf, String> {
    let mut path = root.to_path_buf();
    for part in name.split('/') {
        if part.is_empty() || part == "." || part == ".." {
            return Err("Archive member path escapes its root.".to_string());
        }
        path.push(part);
    }
    Ok(path)
}

#[cfg(unix)]
fn set_extracted_mode(path: &Path, mode: u32) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    if mode == 0 {
        return Ok(());
    }
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode & 0o777))
        .map_err(|_| "Extracted file permissions could not be set.".to_string())
}

#[cfg(not(unix))]
fn set_extracted_mode(_path: &Path, _mode: u32) -> Result<(), String> {
    Ok(())
}

fn write_extracted_member<R: std::io::Read>(
    root: &Path,
    name: &str,
    kind: &str,
    size: u64,
    mode: u32,
    reader: &mut R,
) -> Result<u64, String> {
    let path = member_path(root, name)?;
    if kind == "directory" {
        std::fs::create_dir_all(&path)
            .map_err(|_| "Extraction directory could not be created.".to_string())?;
        return Ok(0);
    }
    if kind != "file" {
        return Err("Archive links and special entries cannot be extracted.".to_string());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|_| "Extraction directory could not be created.".to_string())?;
    }
    let mut output = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|_| "Archive member could not be written.".to_string())?;
    let copied = std::io::copy(reader, &mut output)
        .map_err(|_| "Archive member could not be written.".to_string())?;
    if copied != size {
        return Err("Archive member is truncated.".to_string());
    }
    set_extracted_mode(&path, mode)?;
    Ok(copied)
}

pub fn extract_archive(
    format: &str,
    archive_path: &Path,
    destination: &Path,
) -> Result<(u64, u64), String> {
    if format != "zip" && format != "tar.gz" {
        return Err("Archive extraction supports only ZIP and TAR.GZ formats.".to_string());
    }
    let metadata = std::fs::symlink_metadata(archive_path)
        .map_err(|_| "Archive is unreadable.".to_string())?;
    if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() == 0 {
        return Err("Expected a nonempty regular archive file.".to_string());
    }
    let listing = if format == "zip" {
        read_zip(
            std::fs::File::open(archive_path)
                .map_err(|_| "ZIP archive is unreadable.".to_string())?,
        )?
    } else {
        read_tar(open_tar(archive_path)?, metadata.len())?
    };
    if listing
        .values()
        .any(|(kind, _, _)| kind != "file" && kind != "directory")
    {
        return Err("Archive links and special entries cannot be extracted.".to_string());
    }
    let destination_absolute = std::path::absolute(destination)
        .map_err(|_| "Extraction destination is invalid.".to_string())?;
    let root = filesystem_path(&destination_absolute);
    match std::fs::symlink_metadata(&root) {
        Ok(existing) => {
            if !existing.is_dir() || existing.file_type().is_symlink() {
                return Err("Extraction destination must be a real directory.".to_string());
            }
            if std::fs::read_dir(&root)
                .map_err(|_| "Extraction destination is unreadable.".to_string())?
                .next()
                .is_some()
            {
                return Err("Extraction destination must be empty.".to_string());
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir_all(&root)
                .map_err(|_| "Extraction destination could not be created.".to_string())?;
        }
        Err(_) => return Err("Extraction destination is unreadable.".to_string()),
    }
    let mut files = 0u64;
    let mut bytes = 0u64;
    if format == "zip" {
        use std::io::Read;
        let file = std::fs::File::open(archive_path)
            .map_err(|_| "ZIP archive is unreadable.".to_string())?;
        let mut archive = zip::ZipArchive::new(file)
            .map_err(|_| "ZIP archive is truncated, corrupt, or unreadable.".to_string())?;
        for index in 0..archive.len() {
            let member = archive
                .by_index(index)
                .map_err(|_| "ZIP archive is truncated, corrupt, or unreadable.".to_string())?;
            let raw_name = member
                .name()
                .map(|name| name.to_string())
                .unwrap_or_default();
            let name = safe_member_name(&raw_name)?;
            let (kind, size, mode) = listing
                .get(&name)
                .ok_or_else(|| "Archive listing is inconsistent.".to_string())?;
            let copied = write_extracted_member(
                &root,
                &name,
                kind,
                *size,
                *mode,
                &mut member.take(*size),
            )?;
            if *kind == "file" {
                files += 1;
                bytes += copied;
            }
        }
    } else {
        let reader = open_tar(archive_path)?;
        let mut archive = tar::Archive::new(reader);
        let entries = archive
            .entries()
            .map_err(|_| "TAR archive is truncated, corrupt, or unreadable.".to_string())?;
        for entry in entries {
            let mut entry = entry
                .map_err(|_| "TAR archive is truncated, corrupt, or unreadable.".to_string())?;
            let raw_path = entry
                .path()
                .map_err(|_| "TAR archive member path is invalid.".to_string())?
                .to_string_lossy()
                .to_string();
            if entry.header().entry_type() == tar::EntryType::Directory
                && (raw_path == "." || raw_path == "./")
            {
                continue;
            }
            let name = safe_member_name(&raw_path)?;
            let (kind, size, mode) = listing
                .get(&name)
                .ok_or_else(|| "Archive listing is inconsistent.".to_string())?;
            let copied = if *kind == "file" {
                write_extracted_member(
                    &root,
                    &name,
                    kind,
                    *size,
                    *mode,
                    &mut std::io::Read::take(&mut entry, *size),
                )?
            } else {
                write_extracted_member(&root, &name, kind, *size, *mode, &mut std::io::empty())?
            };
            if *kind == "file" {
                files += 1;
                bytes += copied;
            }
        }
    }
    Ok((files, bytes))
}

pub fn extract_packaging_asset(
    target: &Value,
    names: &Value,
    path: &Path,
    destination: &Path,
    contract: &Value,
) -> Result<Value, String> {
    let format = target.get("format").and_then(Value::as_str).unwrap_or("");
    if !matches!(format, "zip" | "tar.gz") {
        return Err("Only ZIP and TAR.GZ packaging assets can be extracted.".to_string());
    }
    if target.get("type").and_then(Value::as_str) == Some("portable") {
        let root = names.get("productRoot").and_then(Value::as_str).unwrap_or("");
        if root.is_empty()
            || root == "."
            || root == ".."
            || root.contains('/')
            || root.contains('\\')
        {
            return Err("Portable product root name is invalid.".to_string());
        }
    }
    verify_asset(target, names, path, "structural", contract)?;
    let (entries, bytes) = extract_archive(format, path, destination)?;
    let destination_absolute = std::path::absolute(destination)
        .map_err(|_| "Extraction destination is invalid.".to_string())?;
    let directory = if target.get("type").and_then(Value::as_str) == Some("portable") {
        let root = names.get("productRoot").and_then(Value::as_str).unwrap_or("");
        let product_root = destination_absolute.join(root);
        if !filesystem_path(&product_root).is_dir() {
            return Err("Portable product root was not extracted.".to_string());
        }
        product_root
    } else {
        destination_absolute
    };
    Ok(serde_json::json!({
        "format": format,
        "directory": directory.to_string_lossy(),
        "entries": entries,
        "bytes": bytes,
    }))
}

fn zip_mode(metadata: &std::fs::Metadata, directory: bool) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = directory;
        metadata.permissions().mode() & 0o777
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        if directory {
            0o755
        } else {
            0o644
        }
    }
}

fn write_zip_member<W: std::io::Write + std::io::Seek>(
    writer: &mut zip::ZipWriter<W>,
    source: &Path,
    name: &str,
    metadata: &std::fs::Metadata,
) -> Result<u64, String> {
    if metadata.is_dir() {
        let options = zip::write::SimpleFileOptions::default()
            .unix_permissions(zip_mode(metadata, true));
        writer
            .add_directory(name, options)
            .map_err(|_| "ZIP archive member could not be added.".to_string())?;
        let mut children = Vec::new();
        for entry in std::fs::read_dir(source)
            .map_err(|_| "ZIP archive member directory is unreadable.".to_string())?
        {
            let entry = entry.map_err(|_| "ZIP archive member directory is unreadable.".to_string())?;
            let child_name = entry
                .file_name()
                .into_string()
                .map_err(|_| "ZIP archive member names must be valid UTF-8.".to_string())?;
            children.push((child_name, entry.path()));
        }
        children.sort_by(|left, right| left.0.cmp(&right.0));
        let mut entries = 1u64;
        for (child_name, child_path) in children {
            let child_metadata = std::fs::symlink_metadata(&child_path)
                .map_err(|_| "ZIP archive member is unavailable.".to_string())?;
            if child_metadata.file_type().is_symlink()
                || (!child_metadata.is_file() && !child_metadata.is_dir())
            {
                return Err(
                    "ZIP archive members must be regular files or directories.".to_string()
                );
            }
            entries += write_zip_member(
                writer,
                &child_path,
                &format!("{name}/{child_name}"),
                &child_metadata,
            )?;
        }
        return Ok(entries);
    }
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .unix_permissions(zip_mode(metadata, false));
    writer
        .start_file(name, options)
        .map_err(|_| "ZIP archive member could not be added.".to_string())?;
    let mut input = std::fs::File::open(source)
        .map_err(|_| "ZIP archive member is unreadable.".to_string())?;
    let copied = std::io::copy(&mut input, writer)
        .map_err(|_| "ZIP archive member could not be written.".to_string())?;
    if copied != metadata.len() {
        return Err("ZIP archive member changed while being archived.".to_string());
    }
    Ok(1)
}

pub fn create_zip_archive(output: &Path, cwd: &Path, members: &[String]) -> Result<u64, String> {
    if members.is_empty() {
        return Err("ZIP archive requires at least one member.".to_string());
    }
    let cwd_absolute = std::path::absolute(cwd)
        .map_err(|_| "ZIP archive working directory is invalid.".to_string())?;
    let output_absolute = if output.is_absolute() {
        std::path::absolute(output)
    } else {
        std::path::absolute(cwd_absolute.join(output))
    }
    .map_err(|_| "ZIP archive output path is invalid.".to_string())?;
    let root = filesystem_path(&cwd_absolute);
    let output_path = filesystem_path(&output_absolute);
    let mut writer = zip::ZipWriter::new(
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&output_path)
            .map_err(|_| "ZIP archive output could not be created.".to_string())?,
    );
    let result = (|| -> Result<u64, String> {
        let mut entries = 0u64;
        for member in members {
            let relative = Path::new(member);
            let mut parts = Vec::new();
            for component in relative.components() {
                match component {
                    std::path::Component::Normal(part) => {
                        let part = part
                            .to_str()
                            .ok_or_else(|| "ZIP archive member names must be valid UTF-8.".to_string())?;
                        if part.contains('\\') {
                            return Err("ZIP archive member path is invalid.".to_string());
                        }
                        parts.push(part.to_string());
                    }
                    _ => return Err("ZIP archive member path must be relative.".to_string()),
                }
            }
            if parts.is_empty() {
                return Err("ZIP archive member path is invalid.".to_string());
            }
            let source = parts
                .iter()
                .fold(root.clone(), |path, part| path.join(part));
            let metadata = std::fs::symlink_metadata(&source)
                .map_err(|_| "ZIP archive member is unavailable.".to_string())?;
            if metadata.file_type().is_symlink()
                || (!metadata.is_file() && !metadata.is_dir())
            {
                return Err(
                    "ZIP archive members must be regular files or directories.".to_string()
                );
            }
            let name = parts.join("/");
            entries += write_zip_member(&mut writer, &source, &name, &metadata)?;
        }
        writer
            .finish()
            .map_err(|_| "ZIP archive could not be finalized.".to_string())?;
        let listing = read_zip(
            std::fs::File::open(&output_path)
                .map_err(|_| "ZIP archive is unreadable.".to_string())?,
        )?;
        if listing.is_empty() {
            return Err("ZIP archive is empty.".to_string());
        }
        Ok(entries)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&output_path);
    }
    result
}

pub fn native_architecture(
    contract: &serde_json::Value,
    platform: &str,
    arch: &str,
) -> Result<Vec<serde_json::Value>, String> {
    let value = contract
        .pointer("/properties/builds/items/properties/packaging/x-native-architectures")
        .and_then(|map| map.get(platform))
        .and_then(|map| map.get(arch))
        .ok_or_else(|| {
            "Native platform architecture mapping is missing from the packaging contract."
                .to_string()
        })?;
    match value {
        serde_json::Value::Array(items) => Ok(items.clone()),
        other => Ok(vec![other.clone()]),
    }
}

pub fn elf_architecture(data: &[u8]) -> Result<u16, String> {
    if data.len() < 20 || &data[..4] != b"\x7fELF" {
        return Err("Expected a valid ELF executable.".to_string());
    }
    if data[4] != 2 || data[6] != 1 {
        return Err("ELF executable class or version is invalid.".to_string());
    }
    let little = match data[5] {
        1 => true,
        2 => false,
        _ => return Err("ELF byte order is invalid.".to_string()),
    };
    let machine = if little {
        u16::from_le_bytes([data[18], data[19]])
    } else {
        u16::from_be_bytes([data[18], data[19]])
    };
    Ok(machine)
}

pub fn macho_architectures(data: &[u8]) -> Result<BTreeSet<u32>, String> {
    if data.len() < 8 {
        return Err("Mach-O executable is truncated.".to_string());
    }
    let magic = &data[..4];
    let thin = [
        (b"\xcf\xfa\xed\xfe".as_slice(), true),
        (b"\xfe\xed\xfa\xcf".as_slice(), false),
        (b"\xce\xfa\xed\xfe".as_slice(), true),
        (b"\xfe\xed\xfa\xce".as_slice(), false),
    ];
    if let Some((_, little)) = thin.iter().find(|(candidate, _)| *candidate == magic) {
        let value = if *little {
            u32::from_le_bytes(data[4..8].try_into().unwrap())
        } else {
            u32::from_be_bytes(data[4..8].try_into().unwrap())
        };
        return Ok(BTreeSet::from([value]));
    }
    let fat = [
        (b"\xca\xfe\xba\xbe".as_slice(), false, 20usize),
        (b"\xbe\xba\xfe\xca".as_slice(), true, 20usize),
        (b"\xca\xfe\xba\xbf".as_slice(), false, 32usize),
        (b"\xbf\xba\xfe\xca".as_slice(), true, 32usize),
    ];
    let Some((_, little, record_size)) = fat.iter().find(|(candidate, _, _)| *candidate == magic)
    else {
        return Err("Expected a valid Mach-O executable.".to_string());
    };
    let count = if *little {
        u32::from_le_bytes(data[4..8].try_into().unwrap())
    } else {
        u32::from_be_bytes(data[4..8].try_into().unwrap())
    } as usize;
    if count == 0 || count > 32 || data.len() < 8 + count * record_size {
        return Err("Universal Mach-O header is invalid.".to_string());
    }
    let mut architectures = BTreeSet::new();
    for index in 0..count {
        let start = 8 + index * record_size;
        let value = if *little {
            u32::from_le_bytes(data[start..start + 4].try_into().unwrap())
        } else {
            u32::from_be_bytes(data[start..start + 4].try_into().unwrap())
        };
        architectures.insert(value);
    }
    Ok(architectures)
}

pub fn verify_macho(
    data: &[u8],
    arch: &str,
    platform: &str,
    contract: &serde_json::Value,
) -> Result<(), String> {
    let actual = macho_architectures(data)?;
    let required: BTreeSet<u32> = native_architecture(contract, platform, arch)?
        .into_iter()
        .filter_map(|value| value.as_u64().map(|value| value as u32))
        .collect();
    if required == actual {
        Ok(())
    } else {
        Err("Mach-O architecture does not match the target.".to_string())
    }
}

fn pe_u16(data: &[u8], offset: usize) -> Result<u16, String> {
    data.get(offset..offset + 2)
        .map(|bytes| u16::from_le_bytes([bytes[0], bytes[1]]))
        .ok_or_else(|| "PE headers are truncated or oversized.".to_string())
}

fn pe_u32(data: &[u8], offset: usize) -> Result<u32, String> {
    data.get(offset..offset + 4)
        .map(|bytes| u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
        .ok_or_else(|| "PE headers are truncated or oversized.".to_string())
}

fn pe_rva_file_offset(
    data: &[u8],
    section_table: usize,
    sections: usize,
    rva: u32,
    length: u64,
    file_size: u64,
) -> Result<Option<usize>, String> {
    if rva == 0 || length == 0 {
        return Ok(None);
    }
    for index in 0..sections {
        let section = section_table + index * 40;
        let virtual_size = pe_u32(data, section + 8)?;
        let virtual_address = pe_u32(data, section + 12)?;
        let raw_size = pe_u32(data, section + 16)?;
        let raw_offset = pe_u32(data, section + 20)?;
        let span = virtual_size.max(raw_size);
        let Some(virtual_end) = virtual_address.checked_add(span) else {
            return Err("PE section virtual range overflows.".to_string());
        };
        if rva < virtual_address || rva >= virtual_end {
            continue;
        }
        let section_offset = (rva - virtual_address) as u64;
        if section_offset + length > raw_size as u64 {
            return Ok(None);
        }
        let Some(file_offset) = raw_offset.checked_add(rva - virtual_address) else {
            return Err("PE section file offset overflows.".to_string());
        };
        let file_end = file_offset as u64 + length;
        if file_end > file_size || file_end > data.len() as u64 {
            return Ok(None);
        }
        return Ok(Some(file_offset as usize));
    }
    Ok(None)
}

fn pe64_managed_entry_is_valid(
    data: &[u8],
    optional: usize,
    optional_size: usize,
    section_table: usize,
    sections: usize,
    file_size: u64,
) -> Result<bool, String> {
    const CLI_DIRECTORY_INDEX: usize = 14;
    const PE64_DIRECTORY_START: usize = 112;
    const CLI_HEADER_SIZE: u32 = 72;

    if optional_size < PE64_DIRECTORY_START + (CLI_DIRECTORY_INDEX + 1) * 8 {
        return Ok(false);
    }
    let directory_count = pe_u32(data, optional + 108)? as usize;
    let available_directories = (optional_size - PE64_DIRECTORY_START) / 8;
    if directory_count <= CLI_DIRECTORY_INDEX || directory_count > available_directories {
        return Ok(false);
    }
    let cli_directory = optional + PE64_DIRECTORY_START + CLI_DIRECTORY_INDEX * 8;
    let cli_rva = pe_u32(data, cli_directory)?;
    let cli_size = pe_u32(data, cli_directory + 4)?;
    if cli_rva == 0 || cli_size < CLI_HEADER_SIZE {
        return Ok(false);
    }

    let Some(cli_offset) =
        pe_rva_file_offset(data, section_table, sections, cli_rva, 20, file_size)?
    else {
        return Ok(false);
    };
    let header_size = pe_u32(data, cli_offset)?;
    if header_size < CLI_HEADER_SIZE || header_size > cli_size {
        return Ok(false);
    }
    if pe_rva_file_offset(
        data,
        section_table,
        sections,
        cli_rva,
        header_size as u64,
        file_size,
    )?
    .is_none()
    {
        return Ok(false);
    }
    let flags = pe_u32(data, cli_offset + 16)?;
    let metadata_rva = pe_u32(data, cli_offset + 8)?;
    let metadata_size = pe_u32(data, cli_offset + 12)?;
    let entry_point_token = pe_u32(data, cli_offset + 20)?;
    let Some(metadata_offset) = pe_rva_file_offset(
        data,
        section_table,
        sections,
        metadata_rva,
        metadata_size as u64,
        file_size,
    )?
    else {
        return Ok(false);
    };
    Ok(
        data.get(metadata_offset..)
            .is_some_and(|metadata| metadata.starts_with(b"BSJB"))
            && flags & 0x0000_0001 != 0
            && flags & (0x0000_0002 | 0x0000_0010 | 0x0002_0000) == 0
            && entry_point_token >> 24 == 0x06
            && entry_point_token & 0x00FF_FFFF != 0,
    )
}

pub fn verify_pe_header(
    data: &[u8],
    arch: &str,
    file_size: u64,
    contract: &serde_json::Value,
) -> Result<(), String> {
    if data.len() < 64 || &data[..2] != b"MZ" {
        return Err("Executable does not contain a PE DOS header.".to_string());
    }
    let offset = pe_u32(data, 0x3C)? as usize;
    if !(64..=16 * 1024 * 1024).contains(&offset) {
        return Err("PE header offset is invalid.".to_string());
    }
    if data.get(offset..offset + 4) != Some(b"PE\0\0") {
        return Err("Executable does not contain a PE header.".to_string());
    }
    let machine = pe_u16(data, offset + 4)?;
    let expected: Vec<u64> = native_architecture(contract, "windows", arch)?
        .into_iter()
        .filter_map(|value| value.as_u64())
        .collect();
    if !expected.contains(&(machine as u64)) {
        return Err("PE machine architecture does not match the target.".to_string());
    }
    let sections = pe_u16(data, offset + 6)? as usize;
    let optional_size = pe_u16(data, offset + 20)? as usize;
    let characteristics = pe_u16(data, offset + 22)?;
    let optional = offset + 24;
    let optional_end = optional + optional_size;
    let section_table_end = optional_end + sections * 40;
    if optional_size > 8192 || section_table_end > data.len() {
        return Err("PE headers are truncated or oversized.".to_string());
    }
    let magic = pe_u16(data, optional)?;
    let minimum_optional_size = match magic {
        0x020B => 112,
        _ => return Err("PE optional header format is unsupported.".to_string()),
    };
    if optional_size < minimum_optional_size {
        return Err("PE optional header is truncated.".to_string());
    }
    let entry_point = pe_u32(data, optional + 16)?;
    let size_of_image = pe_u32(data, optional + 56)?;
    let size_of_headers = pe_u32(data, optional + 60)?;
    if sections == 0
        || sections > 96
        || characteristics & 0x0002 == 0
        || characteristics & 0x2000 != 0
        || !(section_table_end as u64 <= size_of_headers as u64)
        || size_of_headers as u64 > file_size
        || size_of_headers >= size_of_image
    {
        return Err(
            "PE executable structure is invalid or does not contain a 64-bit executable image."
                .to_string(),
        );
    }
    let managed_entry_point = if entry_point == 0 {
        pe64_managed_entry_is_valid(
            data,
            optional,
            optional_size,
            optional_end,
            sections,
            file_size,
        )?
    } else {
        false
    };
    if entry_point == 0 && !managed_entry_point {
        return Err(
            "PE executable structure is invalid or does not contain a 64-bit executable image."
                .to_string(),
        );
    }
    for index in 0..sections {
        let section = optional_end + index * 40;
        let raw_size = pe_u32(data, section + 16)?;
        let raw_offset = pe_u32(data, section + 20)?;
        if raw_size != 0
            && (raw_offset < size_of_headers
                || raw_offset as u64 + raw_size as u64 > file_size)
        {
            return Err("PE section data extends beyond the executable file.".to_string());
        }
    }
    Ok(())
}

pub const MAX_METADATA_BYTES: u64 = 16 * 1024 * 1024;

fn open_tar(path: &Path) -> Result<Box<dyn std::io::Read>, String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path).map_err(|_| "TAR archive is unreadable.".to_string())?;
    let mut magic = [0u8; 2];
    let read = file.read(&mut magic).unwrap_or(0);
    file.seek(SeekFrom::Start(0))
        .map_err(|_| "TAR archive is unreadable.".to_string())?;
    if read == 2 && magic == [0x1f, 0x8b] {
        Ok(Box::new(flate2::read::GzDecoder::new(file)))
    } else {
        Ok(Box::new(file))
    }
}

pub fn read_zip_member(path: &Path, name: &str, limit: u64) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let file = std::fs::File::open(path).map_err(|_| "ZIP archive is unreadable.".to_string())?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|_| "ZIP archive is unreadable.".to_string())?;
    let member = archive
        .by_name(name)
        .map_err(|_| "Required ZIP package metadata is unreadable.".to_string())?;
    if member.size() > limit {
        return Err("Embedded package metadata is too large.".to_string());
    }
    let mut buffer = Vec::new();
    member
        .take(limit + 1)
        .read_to_end(&mut buffer)
        .map_err(|_| "Required ZIP package metadata is unreadable.".to_string())?;
    Ok(buffer)
}

pub fn read_tar_member(path: &Path, name: &str, limit: u64) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let reader = open_tar(path)?;
    let mut archive = tar::Archive::new(reader);
    let entries = archive
        .entries()
        .map_err(|_| "TAR archive is unreadable.".to_string())?;
    for entry in entries {
        let mut entry = entry.map_err(|_| "TAR archive is unreadable.".to_string())?;
        let member_name = entry
            .path()
            .map_err(|_| "TAR archive is unreadable.".to_string())?
            .to_string_lossy()
            .to_string();
        if member_name != name {
            continue;
        }
        if !matches!(
            entry.header().entry_type(),
            tar::EntryType::Regular | tar::EntryType::Continuous
        ) || entry.size() > limit
        {
            return Err("Required TAR metadata is invalid.".to_string());
        }
        let mut buffer = Vec::new();
        std::io::Read::by_ref(&mut entry)
            .take(limit + 1)
            .read_to_end(&mut buffer)
            .map_err(|_| "Required TAR metadata is unreadable.".to_string())?;
        return Ok(buffer);
    }
    Err("Required TAR metadata is unreadable.".to_string())
}

pub fn read_member(path: &Path, name: &str, limit: u64) -> Result<Vec<u8>, String> {
    let lower = path.to_string_lossy().to_lowercase();
    if lower.ends_with(".zip")
        || lower.ends_with(".jar")
        || lower.ends_with(".apk")
        || lower.ends_with(".aab")
        || lower.ends_with(".ipa")
    {
        read_zip_member(path, name, limit)
    } else {
        read_tar_member(path, name, limit)
    }
}

/// Reads at most `limit` bytes of a member for header inspection. Unlike
/// [`read_member`], a member larger than `limit` is not an error: executables
/// are routinely larger than the header budget and only their prefix is read.
pub fn read_prefix(path: &Path, name: &str, limit: u64) -> Result<Vec<u8>, String> {
    let lower = path.to_string_lossy().to_lowercase();
    if lower.ends_with(".zip")
        || lower.ends_with(".jar")
        || lower.ends_with(".apk")
        || lower.ends_with(".aab")
        || lower.ends_with(".ipa")
    {
        read_zip_prefix(path, name, limit)
    } else {
        read_tar_prefix(path, name, limit)
    }
}

pub fn read_zip_prefix(path: &Path, name: &str, limit: u64) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let file = std::fs::File::open(path).map_err(|_| "ZIP archive is unreadable.".to_string())?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|_| "ZIP archive is unreadable.".to_string())?;
    let member = archive
        .by_name(name)
        .map_err(|_| "Required ZIP package metadata is unreadable.".to_string())?;
    let mut buffer = Vec::new();
    member
        .take(limit)
        .read_to_end(&mut buffer)
        .map_err(|_| "Required ZIP package metadata is unreadable.".to_string())?;
    Ok(buffer)
}

pub fn read_tar_prefix(path: &Path, name: &str, limit: u64) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let reader = open_tar(path)?;
    let mut archive = tar::Archive::new(reader);
    let entries = archive
        .entries()
        .map_err(|_| "TAR archive is unreadable.".to_string())?;
    for entry in entries {
        let mut entry = entry.map_err(|_| "TAR archive is unreadable.".to_string())?;
        let member_name = entry
            .path()
            .map_err(|_| "TAR archive is unreadable.".to_string())?
            .to_string_lossy()
            .to_string();
        if member_name != name {
            continue;
        }
        if !matches!(
            entry.header().entry_type(),
            tar::EntryType::Regular | tar::EntryType::Continuous
        ) {
            return Err("Required TAR metadata is invalid.".to_string());
        }
        let mut buffer = Vec::new();
        std::io::Read::by_ref(&mut entry)
            .take(limit)
            .read_to_end(&mut buffer)
            .map_err(|_| "Required TAR metadata is unreadable.".to_string())?;
        return Ok(buffer);
    }
    Err("Required TAR metadata is unreadable.".to_string())
}

fn remove_prefix<'a>(value: &'a str, prefix: &str) -> &'a str {
    value.strip_prefix(prefix).unwrap_or(value)
}

fn package_entry(value: &Value) -> Option<&str> {
    value.as_str().filter(|value| !value.is_empty())
}

fn collect_export_paths(value: &Value, paths: &mut Vec<String>) {
    match value {
        Value::String(text) => {
            if text.starts_with("./") {
                paths.push(text.clone());
            }
        }
        Value::Object(object) => {
            for nested in object.values() {
                collect_export_paths(nested, paths);
            }
        }
        Value::Array(items) => {
            for nested in items {
                collect_export_paths(nested, paths);
            }
        }
        _ => {}
    }
}

pub fn verify_tgz(path: &Path, entries: &ArchiveListing) -> Result<(), String> {
    let package_path = "package/package.json";
    if !entries.contains_key(package_path) {
        return Err("TGZ package is missing package.json.".to_string());
    }
    let raw = read_tar_member(path, package_path, MAX_METADATA_BYTES)?;
    let package: Value = serde_json::from_slice(&raw).map_err(|_| "TGZ package.json is invalid.".to_string())?;
    if !package.is_object() {
        return Err("TGZ package.json is invalid.".to_string());
    }
    if package.get("name").and_then(Value::as_str).unwrap_or("").is_empty() {
        return Err("TGZ package name is missing.".to_string());
    }
    if package.get("version").and_then(Value::as_str).unwrap_or("").is_empty() {
        return Err("TGZ package version is missing.".to_string());
    }
    if !["main", "module", "exports", "bin"]
        .iter()
        .any(|key| package.get(*key).is_some())
    {
        return Err("TGZ package entry is missing.".to_string());
    }
    let mut entry_paths = Vec::new();
    for key in ["main", "module"] {
        match package.get(key) {
            None => {}
            Some(value) => entry_paths.push(
                package_entry(value)
                    .ok_or_else(|| format!("TGZ {key} entry is invalid."))?
                    .to_string(),
            ),
        }
    }
    match package.get("bin") {
        None => {}
        Some(Value::String(value)) => entry_paths.push(value.clone()),
        Some(Value::Object(values)) => {
            for value in values.values() {
                entry_paths.push(
                    value
                        .as_str()
                        .filter(|value| !value.is_empty())
                        .ok_or_else(|| "TGZ package entry path is invalid.".to_string())?
                        .to_string(),
                );
            }
        }
        Some(_) => return Err("TGZ bin entry must be a path or object.".to_string()),
    }
    for value in entry_paths {
        let normalized = safe_member_name(&format!("package/{}", remove_prefix(&value, "./")))?;
        if entries.get(&normalized).map(|entry| entry.0.as_str()) != Some("file") {
            return Err("TGZ package entry file is missing.".to_string());
        }
    }
    let mut export_paths = Vec::new();
    if let Some(exports) = package.get("exports") {
        collect_export_paths(exports, &mut export_paths);
    }
    for value in export_paths {
        if value.contains('*') {
            if value.matches('*').count() != 1 {
                return Err("TGZ export pattern is unsupported.".to_string());
            }
            let probe = safe_member_name(&format!(
                "package/{}",
                remove_prefix(&value, "./").replace('*', "wildcard")
            ))?;
            let prefix = probe.split("wildcard").next().unwrap_or("");
            let suffix = value.split('*').nth(1).unwrap_or("");
            let found = entries.iter().any(|(name, entry)| {
                entry.0 == "file"
                    && name.starts_with(prefix)
                    && name.ends_with(suffix)
                    && name.len() > prefix.len() + suffix.len()
            });
            if !found {
                return Err("TGZ exported package pattern matches no file.".to_string());
            }
        } else {
            let normalized = safe_member_name(&format!("package/{}", remove_prefix(&value, "./")))?;
            if entries.get(&normalized).map(|entry| entry.0.as_str()) != Some("file") {
                return Err("TGZ exported package file is missing.".to_string());
            }
        }
    }
    for key in ["dependencies", "optionalDependencies", "peerDependencies"] {
        match package.get(key) {
            None => {}
            Some(value) => {
                let object = value
                    .as_object()
                    .ok_or_else(|| format!("TGZ {key} must be an object."))?;
                if object.iter().any(|(name, version)| {
                    name.is_empty()
                        || version.as_str().is_none_or(|version| version.is_empty())
                }) {
                    return Err(format!("TGZ {key} contains an invalid declaration."));
                }
            }
        }
    }
    Ok(())
}

pub const MAX_PE_HEADER_BYTES: u64 = 16 * 1024 * 1024 + 16 * 1024;

fn macho_magic(prefix: &[u8]) -> bool {
    prefix.len() >= 4
        && [
            b"\xcf\xfa\xed\xfe".as_slice(),
            b"\xfe\xed\xfa\xcf",
            b"\xce\xfa\xed\xfe",
            b"\xfe\xed\xfa\xce",
            b"\xca\xfe\xba\xbe",
            b"\xbe\xba\xfe\xca",
            b"\xca\xfe\xba\xbf",
            b"\xbf\xba\xfe\xca",
        ]
        .iter()
        .any(|magic| *magic == &prefix[..4])
}

pub fn verify_cli(
    path: &Path,
    entries: &ArchiveListing,
    target: &Value,
    contract: &Value,
) -> Result<(), String> {
    let platform = target.get("platform").and_then(Value::as_str).unwrap_or("");
    let arch = target.get("arch").and_then(Value::as_str).unwrap_or("");
    let expected = native_architecture(contract, platform, arch)?;
    let suffixes = [".exe", ".dll", ".so", ".dylib", ".bin"];
    let mut found = 0;
    for (name, (kind, size, mode)) in entries {
        if kind != "file" {
            continue;
        }
        let extension = Path::new(name)
            .extension()
            .map(|extension| format!(".{}", extension.to_string_lossy().to_lowercase()))
            .unwrap_or_default();
        if mode & 0o100 == 0 && !suffixes.contains(&extension.as_str()) {
            continue;
        }
        let prefix = read_prefix(path, name, MAX_PE_HEADER_BYTES)?;
        if platform == "windows" && prefix.starts_with(b"MZ") {
            verify_pe_header(&prefix, arch, *size, contract)?;
            found += 1;
        } else if platform == "linux" && prefix.starts_with(b"\x7fELF") {
            let machine = Value::from(elf_architecture(&prefix)?);
            if !expected.contains(&machine) {
                return Err("CLI ELF architecture does not match the target.".to_string());
            }
            found += 1;
        } else if platform == "macos" && macho_magic(&prefix) {
            verify_macho(&prefix, arch, "macos", contract)?;
            found += 1;
        }
    }
    if found == 0 {
        return Err(
            "CLI archive does not contain a native executable for its declared target.".to_string(),
        );
    }
    Ok(())
}

fn extract_member(path: &Path, name: &str, destination: &Path) -> Result<(), String> {
    let bytes = read_member(path, name, MAX_ENTRY_BYTES)?;
    if let Some(parent) = destination.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|_| "Extraction directory is unavailable.".to_string())?;
    }
    std::fs::write(destination, bytes).map_err(|_| "Archive member could not be written.".to_string())
}

fn run_tool(arguments: &[&str]) -> Result<(), String> {
    let output = std::process::Command::new(arguments[0])
        .args(&arguments[1..])
        .output()
        .map_err(|_| {
            format!(
                "Required packaging verification tool failed: {}.",
                arguments[0]
            )
        })?;
    if !output.status.success() {
        return Err(format!(
            "Required packaging verification tool rejected the asset: {}.",
            arguments[0]
        ));
    }
    Ok(())
}

pub fn verify_portable(
    path: &Path,
    entries: &ArchiveListing,
    target: &Value,
    names: &Value,
    mode: &str,
    contract: &Value,
) -> Result<(), String> {
    let field = |key: &str| names.get(key).and_then(Value::as_str).unwrap_or("");
    let root = field("productRoot");
    let launcher = field("launcher");
    let executable = field("executable");
    if root.is_empty() || launcher.is_empty() {
        return Err("Portable product naming is missing.".to_string());
    }
    let top: BTreeSet<&str> = entries
        .keys()
        .filter_map(|name| name.split('/').next())
        .collect();
    if top != BTreeSet::from([root]) {
        return Err("Portable archive must contain exactly one product root.".to_string());
    }
    let required = [
        format!("{root}/App"),
        format!("{root}/Data"),
        format!("{root}/Other"),
    ];
    for name in &required {
        if entries.get(name).map(|entry| entry.0.as_str()) != Some("directory") {
            return Err("Portable package is missing App, Data, or Other.".to_string());
        }
    }
    let root_children: BTreeSet<&str> = entries
        .keys()
        .filter_map(|name| name.strip_prefix(&format!("{root}/")))
        .filter_map(|rest| rest.split('/').next())
        .collect();
    if root_children != BTreeSet::from(["App", "Data", "Other", launcher]) {
        return Err(
            "Portable product root has unexpected or missing members.".to_string(),
        );
    }
    if entries
        .keys()
        .any(|name| name.starts_with(&format!("{root}/{root}/")))
    {
        return Err("Portable product root is nested more than once.".to_string());
    }
    if entries
        .keys()
        .any(|name| name.starts_with(&format!("{root}/Data/")))
    {
        return Err("Portable Data directory must be empty.".to_string());
    }
    let app_files = entries
        .iter()
        .filter(|(name, entry)| name.starts_with(&format!("{root}/App/")) && entry.0 == "file")
        .count();
    if app_files == 0 {
        return Err("Portable App directory is empty.".to_string());
    }
    let launcher_path = format!("{root}/{launcher}");
    if !entries.contains_key(&launcher_path) {
        return Err("Portable launcher is missing.".to_string());
    }
    let platform = target.get("platform").and_then(Value::as_str).unwrap_or("");
    let arch = target.get("arch").and_then(Value::as_str).unwrap_or("");
    let signature_required = target
        .get("signature_required")
        .and_then(Value::as_bool)
        == Some(true);
    let application = format!("{root}/App/{executable}");
    match platform {
        "windows" => {
            if entries.get(&application).map(|entry| entry.0.as_str()) != Some("file")
                || entries.get(&launcher_path).map(|entry| entry.0.as_str()) != Some("file")
            {
                return Err("Portable Windows application entry is missing.".to_string());
            }
            let application_data = read_prefix(path, &application, MAX_PE_HEADER_BYTES)?;
            verify_pe_header(&application_data, arch, entries[&application].1, contract)
                .map_err(|error| format!("{application}: {error}"))?;
            let launcher_data = read_prefix(path, &launcher_path, MAX_PE_HEADER_BYTES)?;
            verify_pe_header(&launcher_data, arch, entries[&launcher_path].1, contract)
                .map_err(|error| format!("{launcher_path}: {error}"))?;
            if signature_required && mode == "native" {
                if !cfg!(windows) {
                    return Err("Authenticode verification requires a Windows runner.".to_string());
                }
                let directory = std::env::temp_dir().join(format!(
                    "aw-portable-{}-{}",
                    std::process::id(),
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_nanos()
                ));
                let application_path = directory.join("application.exe");
                let launcher_file = directory.join("launcher.exe");
                extract_member(path, &application, &application_path)?;
                extract_member(path, &launcher_path, &launcher_file)?;
                let result = (|| {
                    run_tool(&["signtool", "verify", "/pa", "/all", application_path.to_str().unwrap_or("")])?;
                    run_tool(&["signtool", "verify", "/pa", "/all", launcher_file.to_str().unwrap_or("")])
                })();
                let _ = std::fs::remove_dir_all(directory);
                result?;
            }
        }
        "linux" => {
            if entries.get(&application).map(|entry| entry.0.as_str()) != Some("file") {
                return Err("Portable Linux application entry is missing.".to_string());
            }
            let prefix = read_prefix(path, &application, MAX_PE_HEADER_BYTES)?;
            let expected = native_architecture(contract, "linux", arch)?;
            if !expected.contains(&Value::from(elf_architecture(&prefix)?)) {
                return Err(
                    "Portable Linux application architecture does not match the target."
                        .to_string(),
                );
            }
            match entries.get(&launcher_path) {
                Some((kind, _, mode)) if kind == "file" && mode & 0o100 != 0 => {}
                _ => {
                    return Err("Portable Linux launcher must be a regular file.".to_string());
                }
            }
        }
        "macos" => {
            let info = format!("{launcher_path}/Contents/Info.plist");
            if entries.get(&info).map(|entry| entry.0.as_str()) != Some("file") {
                return Err("Portable macOS launcher is missing Info.plist.".to_string());
            }
            let raw = read_member(path, &info, MAX_METADATA_BYTES)?;
            let plist = plist::Value::from_reader(std::io::Cursor::new(raw))
                .map_err(|_| "Portable macOS Info.plist is invalid.".to_string())?;
            let executable_name = plist
                .as_dictionary()
                .and_then(|dictionary| dictionary.get("CFBundleExecutable"))
                .and_then(|value| value.as_string())
                .unwrap_or("");
            if executable_name.is_empty()
                || executable_name.contains('/')
                || executable_name.contains('\\')
            {
                return Err(
                    "Portable macOS launcher has an invalid executable declaration.".to_string(),
                );
            }
            let executable_path =
                format!("{launcher_path}/Contents/MacOS/{executable_name}");
            if entries.get(&executable_path).map(|entry| entry.0.as_str()) != Some("file") {
                return Err(
                    "Portable macOS launcher executable is missing.".to_string(),
                );
            }
            let prefix = read_prefix(path, &executable_path, MAX_PE_HEADER_BYTES)?;
            verify_macho(&prefix, arch, "macos", contract)?;
            if signature_required && mode == "native" {
                if !cfg!(target_os = "macos") {
                    return Err(
                        "Code-signature verification requires a macOS runner.".to_string(),
                    );
                }
                if !path.to_string_lossy().to_lowercase().ends_with(".zip") {
                    return Err(
                        "Native signature verification requires a ZIP archive.".to_string(),
                    );
                }
                let directory = std::env::temp_dir().join(format!(
                    "aw-portable-{}-{}",
                    std::process::id(),
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_nanos()
                ));
                let extracted = directory.join("launcher");
                extract_member(path, &launcher_path, &extracted)?;
                let result = run_tool(&[
                    "codesign",
                    "--verify",
                    "--deep",
                    "--strict",
                    extracted.to_str().unwrap_or(""),
                ]);
                let _ = std::fs::remove_dir_all(directory);
                result?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub fn sha256_file(path: &Path) -> std::io::Result<String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 65_536];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn oci_blob(
    path: &Path,
    entries: &ArchiveListing,
    descriptor: &Value,
) -> Result<Option<Value>, String> {
    if !descriptor.is_object() {
        return Err("OCI descriptor is invalid.".to_string());
    }
    let media_type = descriptor
        .get("mediaType")
        .and_then(Value::as_str)
        .unwrap_or("");
    if media_type.is_empty() {
        return Err("OCI descriptor media type is missing or invalid.".to_string());
    }
    let digest = descriptor.get("digest").and_then(Value::as_str).unwrap_or("");
    let Some(hex) = digest.strip_prefix("sha256:") else {
        return Err("OCI descriptor digest is invalid.".to_string());
    };
    if hex.len() != 64 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("OCI descriptor digest is invalid.".to_string());
    }
    let name = format!("blobs/sha256/{hex}");
    if entries.get(&name).map(|entry| entry.0.as_str()) != Some("file") {
        return Err("OCI descriptor references a missing blob.".to_string());
    }
    let size = descriptor.get("size").and_then(Value::as_u64);
    if size != Some(entries[&name].1) {
        return Err("OCI descriptor size does not match its blob.".to_string());
    }
    let raw = read_tar_member(path, &name, MAX_METADATA_BYTES)?;
    if sha256_hex(&raw) != hex {
        return Err("OCI blob digest verification failed.".to_string());
    }
    if media_type.ends_with("+json") {
        serde_json::from_slice(&raw)
            .map(Some)
            .map_err(|_| "OCI JSON blob is invalid.".to_string())
    } else {
        Ok(None)
    }
}

pub fn verify_oci(path: &Path, target: &Value, contract: &Value) -> Result<(), String> {
    let size = std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(1);
    let reader = open_tar(path)?;
    let entries = read_tar(reader, size)?;
    if !entries.contains_key("oci-layout") || !entries.contains_key("index.json") {
        return Err("OCI archive is missing its layout metadata.".to_string());
    }
    let layout: Value = serde_json::from_slice(&read_tar_member(
        path,
        "oci-layout",
        MAX_METADATA_BYTES,
    )?)
    .map_err(|_| "OCI layout metadata is invalid.".to_string())?;
    if layout.get("imageLayoutVersion").and_then(Value::as_str) != Some("1.0.0") {
        return Err("OCI layout version is unsupported.".to_string());
    }
    let index: Value = serde_json::from_slice(&read_tar_member(
        path,
        "index.json",
        MAX_METADATA_BYTES,
    )?)
    .map_err(|_| "OCI index is invalid.".to_string())?;
    let manifests = index.get("manifests").and_then(Value::as_array);
    if index.get("schemaVersion").and_then(Value::as_i64) != Some(2)
        || !manifests.is_some_and(|items| !items.is_empty())
    {
        return Err("OCI index is invalid.".to_string());
    }
    let mut platforms = BTreeSet::new();
    let mut pending: Vec<Value> = manifests.cloned().unwrap_or_default();
    let mut visited = BTreeSet::new();
    while let Some(descriptor) = pending.pop() {
        let digest = descriptor.get("digest").and_then(Value::as_str).unwrap_or("");
        if digest.is_empty() {
            return Err("OCI descriptor digest is missing.".to_string());
        }
        if !visited.insert(digest.to_string()) {
            continue;
        }
        let Some(document) = oci_blob(path, &entries, &descriptor)? else {
            continue;
        };
        if let Some(manifests) = document.get("manifests").and_then(Value::as_array) {
            pending.extend(manifests.iter().cloned());
            continue;
        }
        let config = document.get("config").cloned().unwrap_or(Value::Null);
        let Some(config_document) = oci_blob(path, &entries, &config)? else {
            return Err("OCI image configuration is invalid.".to_string());
        };
        if !config_document.is_object() {
            return Err("OCI image configuration is invalid.".to_string());
        }
        if config_document.get("os").and_then(Value::as_str) != Some("linux") {
            return Err("OCI image is not a Linux image.".to_string());
        }
        platforms.insert(
            config_document
                .get("architecture")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        );
        for layer in document
            .get("layers")
            .and_then(Value::as_array)
            .unwrap_or(&Vec::new())
        {
            let _ = oci_blob(path, &entries, layer)?;
        }
    }
    let arch = target.get("arch").and_then(Value::as_str).unwrap_or("");
    let expected: BTreeSet<String> = native_architecture(contract, "oci", arch)?
        .into_iter()
        .filter_map(|value| value.as_str().map(str::to_string))
        .collect();
    if expected != platforms {
        return Err("OCI image platform coverage does not match the target.".to_string());
    }
    Ok(())
}

fn run_tool_output(arguments: &[&str]) -> Result<Vec<u8>, String> {
    let output = std::process::Command::new(arguments[0])
        .args(&arguments[1..])
        .output()
        .map_err(|_| {
            format!(
                "Required packaging verification tool failed: {}.",
                arguments[0]
            )
        })?;
    if !output.status.success() {
        return Err(format!(
            "Required packaging verification tool rejected the asset: {}.",
            arguments[0]
        ));
    }
    Ok(output.stdout)
}

fn read_tar_stream(arguments: &[&str]) -> Result<ArchiveListing, String> {
    let mut child = std::process::Command::new(arguments[0])
        .args(&arguments[1..])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|_| {
            format!(
                "Required package inspection tool is unavailable: {}.",
                arguments[0]
            )
        })?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Package data member is unreadable.".to_string())?;
    let mut archive = tar::Archive::new(stdout);
    let entries_result = (|| {
        let iterator = archive
            .entries()
            .map_err(|_| "Native package archive is corrupt or unreadable.".to_string())?;
        let mut entries = Vec::new();
        let mut links = BTreeMap::new();
        let mut total: u64 = 0;
        for entry in iterator {
            let mut entry = entry
                .map_err(|_| "Native package archive is corrupt or unreadable.".to_string())?;
            let kind = match entry.header().entry_type() {
                tar::EntryType::Regular | tar::EntryType::Continuous => "file",
                tar::EntryType::Directory => "directory",
                tar::EntryType::Symlink => "symlink",
                tar::EntryType::Link => "hardlink",
                _ => "special",
            };
            let path = entry
                .path()
                .map_err(|_| "Native package archive is corrupt or unreadable.".to_string())?
                .to_string_lossy()
                .to_string();
            if kind == "directory" && (path == "." || path == "./") {
                continue;
            }
            let name = if kind == "directory" && !path.ends_with('/') {
                format!("{path}/")
            } else {
                path
            };
            let size = entry
                .header()
                .size()
                .map_err(|_| "Native package archive is corrupt or unreadable.".to_string())?;
            let mode = entry.header().mode().unwrap_or(0);
            entries.push(ArchiveEntry {
                name: name.clone(),
                kind: kind.to_string(),
                size,
                mode,
            });
            if matches!(kind, "symlink" | "hardlink") {
                let target = entry
                    .link_name()
                    .ok()
                    .flatten()
                    .map(|path| path.to_string_lossy().to_string())
                    .unwrap_or_default();
                links.insert(safe_member_name(&name)?, (kind.to_string(), target));
            }
            if kind == "file" {
                let copied = std::io::copy(&mut entry, &mut std::io::sink())
                    .map_err(|_| "Package data member is unreadable.".to_string())?;
                total = total.saturating_add(copied);
                if total > MAX_EXPANDED_BYTES {
                    return Err("Package data exceeds the safety limit.".to_string());
                }
            }
        }
        validate_entries(&entries, &links)?;
        Ok((entries, total))
    })();
    let status = child
        .wait()
        .map_err(|_| "Native package archive is corrupt or unreadable.".to_string())?;
    if !status.success() {
        return Err("Native package metadata is corrupt.".to_string());
    }
    let (entries, _) = entries_result?;
    Ok(entries
        .into_iter()
        .filter_map(|entry| {
            safe_member_name(&entry.name)
                .ok()
                .map(|name| (name, (entry.kind, entry.size, entry.mode)))
        })
        .collect())
}

pub fn verify_deb(path: &Path, target: &Value, contract: &Value) -> Result<(), String> {
    if std::process::Command::new("dpkg-deb")
        .arg("--version")
        .output()
        .is_err()
    {
        return Err("dpkg-deb is required to verify DEB packages.".to_string());
    }
    let path_text = path.to_string_lossy().to_string();
    let package_name = String::from_utf8_lossy(&run_tool_output(&[
        "dpkg-deb", "--field", &path_text, "Package",
    ])?)
    .trim()
    .to_string();
    let version = String::from_utf8_lossy(&run_tool_output(&[
        "dpkg-deb", "--field", &path_text, "Version",
    ])?)
    .trim()
    .to_string();
    if package_name.is_empty() || version.is_empty() {
        return Err("DEB package name or version is missing.".to_string());
    }
    let architecture = String::from_utf8_lossy(&run_tool_output(&[
        "dpkg-deb", "--field", &path_text, "Architecture",
    ])?)
    .trim()
    .to_string();
    let arch = target.get("arch").and_then(Value::as_str).unwrap_or("");
    let mut expected: BTreeSet<String> = native_architecture(contract, "deb", arch)?
        .into_iter()
        .filter_map(|value| value.as_str().map(str::to_string))
        .collect();
    expected.insert("all".to_string());
    if !expected.contains(&architecture) {
        return Err("DEB architecture does not match the target.".to_string());
    }
    let control = read_tar_stream(&["dpkg-deb", "--ctrl-tarfile", &path_text])?;
    if control.get("control").map(|entry| entry.0.as_str()) != Some("file") {
        return Err("DEB control archive is missing its control file.".to_string());
    }
    read_tar_stream(&["dpkg-deb", "--fsys-tarfile", &path_text])?;
    run_tool(&["dpkg-deb", "--info", &path_text])
}

fn find_tool(name: &str) -> Option<std::path::PathBuf> {
    let paths = std::env::var_os("PATH")?;
    for directory in std::env::split_paths(&paths) {
        for candidate in [name.to_string(), format!("{name}.exe")] {
            let path = directory.join(candidate);
            if path.is_file() {
                return Some(path);
            }
        }
    }
    None
}

fn android_tool(name: &str) -> Option<std::path::PathBuf> {
    if let Some(path) = find_tool(name) {
        return Some(path);
    }
    let sdk = std::env::var_os("ANDROID_HOME").or_else(|| std::env::var_os("ANDROID_SDK_ROOT"))?;
    let suffix = if cfg!(windows) { ".exe" } else { "" };
    let mut candidates = Vec::new();
    for entry in std::fs::read_dir(std::path::Path::new(&sdk).join("build-tools")).ok()? {
        let directory = entry.ok()?.path();
        let candidate = directory.join(format!("{name}{suffix}"));
        if candidate.is_file() {
            candidates.push(candidate);
        }
    }
    candidates.sort();
    candidates.pop()
}

pub fn verify_android_abis(
    entries: &ArchiveListing,
    arch: &str,
    label: &str,
    contract: &Value,
) -> Result<(), String> {
    let abis: BTreeSet<String> = native_architecture(contract, "android", arch)?
        .into_iter()
        .filter_map(|value| value.as_str().map(str::to_string))
        .collect();
    let matcher = regex::Regex::new(r"(?:^|/)lib/([^/]+)/").expect("abi path");
    let packaged: BTreeSet<String> = entries
        .iter()
        .filter(|(_, entry)| entry.0 == "file")
        .filter_map(|(name, _)| {
            matcher
                .captures(name)
                .and_then(|captures| captures.get(1))
                .map(|abi| abi.as_str().to_string())
        })
        .collect();
    if !packaged.is_empty() && packaged != abis {
        return Err(format!(
            "{label} native libraries do not exactly match the target architectures."
        ));
    }
    Ok(())
}

pub fn verify_apk(
    path: &Path,
    entries: &ArchiveListing,
    target: &Value,
    mode: &str,
    contract: &Value,
) -> Result<(), String> {
    if !entries.contains_key("AndroidManifest.xml") {
        return Err("APK is missing AndroidManifest.xml.".to_string());
    }
    let arch = target.get("arch").and_then(Value::as_str).unwrap_or("");
    verify_android_abis(entries, arch, "APK", contract)?;
    if mode != "native" {
        return Ok(());
    }
    let aapt = android_tool("aapt").ok_or_else(|| {
        "Android aapt is required to verify APK manifests.".to_string()
    })?;
    let output = run_tool_output(&[
        aapt.to_str().unwrap_or("aapt"),
        "dump",
        "badging",
        path.to_str().unwrap_or(""),
    ])?;
    let output = String::from_utf8_lossy(&output);
    if !regex::Regex::new(r"(?m)^package: name='[^']+'")
        .expect("package line")
        .is_match(&output)
    {
        return Err("APK package manifest is invalid.".to_string());
    }
    if target.get("signature_required").and_then(Value::as_bool) == Some(true) {
        let signer = android_tool("apksigner")
            .ok_or_else(|| "apksigner is required by the signature policy.".to_string())?;
        run_tool(&[
            signer.to_str().unwrap_or("apksigner"),
            "verify",
            "--verbose",
            "--print-certs",
            path.to_str().unwrap_or(""),
        ])?;
    }
    Ok(())
}

pub fn verify_aab(
    path: &Path,
    entries: &ArchiveListing,
    target: &Value,
    mode: &str,
    contract: &Value,
) -> Result<(), String> {
    if !entries.contains_key("BundleConfig.pb")
        || !entries.contains_key("base/manifest/AndroidManifest.xml")
    {
        return Err("AAB is missing bundle metadata or a base module manifest.".to_string());
    }
    let arch = target.get("arch").and_then(Value::as_str).unwrap_or("");
    verify_android_abis(entries, arch, "AAB", contract)?;
    if mode != "native" {
        return Ok(());
    }
    let path_text = path.to_str().unwrap_or("");
    if let Ok(jar) = std::env::var("BUNDLETOOL_JAR") {
        if !jar.is_empty() {
            run_tool(&[
                "java",
                "-jar",
                &jar,
                "validate",
                &format!("--bundle={path_text}"),
            ])?;
            if target.get("signature_required").and_then(Value::as_bool) == Some(true) {
                run_tool(&["jarsigner", "-verify", "-strict", "-certs", path_text])?;
            }
            return Ok(());
        }
    }
    let bundletool = find_tool("bundletool")
        .ok_or_else(|| "bundletool is required to verify AAB bundles.".to_string())?;
    run_tool(&[
        bundletool.to_str().unwrap_or("bundletool"),
        "validate",
        &format!("--bundle={path_text}"),
    ])?;
    if target.get("signature_required").and_then(Value::as_bool) == Some(true) {
        run_tool(&["jarsigner", "-verify", "-strict", "-certs", path_text])?;
    }
    Ok(())
}

pub fn verify_ipa(
    path: &Path,
    entries: &ArchiveListing,
    target: &Value,
    mode: &str,
    contract: &Value,
) -> Result<(), String> {
    let info_paths: Vec<&String> = entries
        .iter()
        .filter(|(name, entry)| {
            entry.0 == "file"
                && regex::Regex::new(r"^Payload/[^/]+\.app/Info\.plist$")
                    .expect("ipa plist")
                    .is_match(name)
        })
        .map(|(name, _)| name)
        .collect();
    if info_paths.len() != 1 {
        return Err("IPA must contain one application Info.plist in Payload.".to_string());
    }
    let info_path = info_paths[0];
    let raw = read_zip_member(path, info_path, MAX_METADATA_BYTES)?;
    let plist = plist::Value::from_reader(std::io::Cursor::new(raw))
        .map_err(|_| "IPA Info.plist is invalid.".to_string())?;
    let dictionary = plist
        .as_dictionary()
        .ok_or_else(|| "IPA application metadata is invalid.".to_string())?;
    if dictionary
        .get("CFBundlePackageType")
        .and_then(|value| value.as_string())
        != Some("APPL")
    {
        return Err("IPA application metadata is invalid.".to_string());
    }
    let executable = dictionary
        .get("CFBundleExecutable")
        .and_then(|value| value.as_string())
        .unwrap_or("");
    if executable.is_empty() || executable.contains('/') || executable.contains('\\') {
        return Err("IPA executable declaration is invalid.".to_string());
    }
    let app_root = info_path.rsplit_once('/').map(|(root, _)| root).unwrap_or("");
    let executable_path = format!("{app_root}/{executable}");
    if entries.get(&executable_path).map(|entry| entry.0.as_str()) != Some("file") {
        return Err("IPA application executable is missing.".to_string());
    }
    let prefix = read_zip_prefix(path, &executable_path, MAX_PE_HEADER_BYTES)?;
    let arch = target.get("arch").and_then(Value::as_str).unwrap_or("");
    verify_macho(&prefix, arch, "ios", contract)?;
    if mode == "native" && target.get("signature_required").and_then(Value::as_bool) == Some(true)
    {
        if !cfg!(target_os = "macos") {
            return Err("Code-signature verification requires a macOS runner.".to_string());
        }
        let directory = std::env::temp_dir().join(format!(
            "aw-ipa-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let extracted = directory.join("app");
        extract_member(path, app_root, &extracted)?;
        let result = run_tool(&[
            "codesign",
            "--verify",
            "--deep",
            "--strict",
            extracted.to_str().unwrap_or(""),
        ]);
        let _ = std::fs::remove_dir_all(directory);
        result?;
    }
    Ok(())
}

pub fn verify_dmg(path: &Path, target: &Value, mode: &str) -> Result<(), String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path).map_err(|_| "DMG image is unreadable.".to_string())?;
    let size = file
        .metadata()
        .map(|metadata| metadata.len())
        .unwrap_or(0);
    if size < 512 {
        return Err("DMG image is truncated.".to_string());
    }
    file.seek(SeekFrom::Start(size - 512))
        .map_err(|_| "DMG image is unreadable.".to_string())?;
    let mut trailer = [0u8; 4];
    file.read_exact(&mut trailer)
        .map_err(|_| "DMG image is unreadable.".to_string())?;
    if &trailer != b"koly" {
        return Err("DMG image is missing its UDIF trailer.".to_string());
    }
    if mode != "native" {
        return Ok(());
    }
    let path_text = path.to_str().unwrap_or("");
    if find_tool("hdiutil").is_none() {
        return Err("hdiutil is required to verify DMG images.".to_string());
    }
    run_tool(&["hdiutil", "verify", path_text])?;
    if target.get("signature_required").and_then(Value::as_bool) == Some(true) {
        run_tool(&["codesign", "--verify", "--deep", "--strict", path_text])?;
    }
    Ok(())
}

fn find_squashfs(file: &mut std::fs::File) -> Result<Option<u64>, String> {
    use std::io::{Read, Seek, SeekFrom};
    let length = file
        .metadata()
        .map(|metadata| metadata.len())
        .unwrap_or(0);
    let mut position = 64u64;
    let mut buffer = vec![0u8; 1024 * 1024 + 3];
    while position + 4 <= length {
        file.seek(SeekFrom::Start(position))
            .map_err(|_| "AppImage is unreadable.".to_string())?;
        let read = file
            .read(&mut buffer)
            .map_err(|_| "AppImage is unreadable.".to_string())?;
        if read < 4 {
            break;
        }
        for index in 0..=read - 4 {
            if &buffer[index..index + 4] != b"hsqs" {
                continue;
            }
            let candidate = position + index as u64;
            if candidate + 96 > length {
                continue;
            }
            let mut header = [0u8; 96];
            file.seek(SeekFrom::Start(candidate))
                .map_err(|_| "AppImage is unreadable.".to_string())?;
            if file.read_exact(&mut header).is_err() {
                continue;
            }
            let block_size = u32::from_le_bytes(header[12..16].try_into().unwrap());
            let major = u16::from_le_bytes(header[28..30].try_into().unwrap());
            let minor = u16::from_le_bytes(header[30..32].try_into().unwrap());
            let bytes_used = u64::from_le_bytes(header[40..48].try_into().unwrap());
            if major == 4
                && minor == 0
                && (4096..=1_048_576).contains(&block_size)
                && bytes_used >= 96
                && candidate + bytes_used <= length
            {
                return Ok(Some(candidate));
            }
        }
        position += (read as u64).saturating_sub(3);
    }
    Ok(None)
}

pub fn verify_appimage(
    path: &Path,
    target: &Value,
    mode: &str,
    contract: &Value,
) -> Result<(), String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path).map_err(|_| "AppImage is unreadable.".to_string())?;
    let mut header = [0u8; 64];
    let read = file.read(&mut header).unwrap_or(0);
    if read < 11 || !(header[8..11] == *b"AI\x01" || header[8..11] == *b"AI\x02") {
        return Err("AppImage marker is missing.".to_string());
    }
    let arch = target.get("arch").and_then(Value::as_str).unwrap_or("");
    let expected = native_architecture(contract, "linux", arch)?;
    if !expected.contains(&Value::from(elf_architecture(&header)?)) {
        return Err("AppImage ELF architecture does not match the target.".to_string());
    }
    if mode != "native" {
        return Ok(());
    }
    let path_text = path.to_str().unwrap_or("");
    let appimage_type = header[10];
    if appimage_type == 1 {
        if find_tool("isoinfo").is_none() {
            return Err("isoinfo is required to inspect Type 1 AppImages.".to_string());
        }
        let listing = run_tool_output(&["isoinfo", "-i", path_text, "-f"])?;
        let listing = String::from_utf8_lossy(&listing);
        if !regex::Regex::new(r"(?m)^/?AppRun$")
            .expect("AppRun")
            .is_match(&listing)
        {
            return Err("AppImage filesystem is missing AppRun.".to_string());
        }
        return Ok(());
    }
    if find_tool("unsquashfs").is_none() {
        return Err("unsquashfs is required to inspect Type 2 AppImages.".to_string());
    }
    let offset = find_squashfs(&mut file)?
        .ok_or_else(|| "AppImage does not contain a valid SquashFS filesystem.".to_string())?;
    let listing = run_tool_output(&[
        "unsquashfs",
        "-ll",
        "-offset",
        &offset.to_string(),
        path_text,
    ])?;
    let listing = String::from_utf8_lossy(&listing);
    if !regex::Regex::new(r"(?m)(?:^|\s)(?:squashfs-root/)?AppRun(?:\s|$)")
        .expect("AppRun")
        .is_match(&listing)
    {
        return Err("AppImage filesystem is missing AppRun.".to_string());
    }
    Ok(())
}

pub fn verify_asset(
    target: &Value,
    names: &Value,
    path: &Path,
    mode: &str,
    contract: &Value,
) -> Result<Value, String> {
    if !matches!(mode, "native" | "structural") {
        return Err("Packaging verification mode is invalid.".to_string());
    }
    let metadata = std::fs::symlink_metadata(path)
        .map_err(|_| "Expected a nonempty regular release asset.".to_string())?;
    if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() == 0 {
        return Err("Expected a nonempty regular release asset.".to_string());
    }
    let format = target.get("format").and_then(Value::as_str).unwrap_or("");
    let kind = target.get("type").and_then(Value::as_str).unwrap_or("");
    let signature_required = target
        .get("signature_required")
        .and_then(Value::as_bool)
        == Some(true);
    let mut entries: Option<ArchiveListing> = None;
    if matches!(format, "zip" | "apk" | "aab" | "ipa") {
        entries = Some(read_zip(std::fs::File::open(path).map_err(|_| "ZIP archive is unreadable.".to_string())?)?);
    } else if matches!(format, "tar.gz" | "tgz") {
        let size = metadata.len();
        entries = Some(read_tar(open_tar(path)?, size)?);
    } else if format == "oci" {
        verify_oci(path, target, contract)?;
    } else if format == "exe" {
        use std::io::Read;
        let mut data = Vec::new();
        std::fs::File::open(path)
            .and_then(|file| file.take(MAX_PE_HEADER_BYTES).read_to_end(&mut data))
            .map_err(|_| "Executable is unreadable.".to_string())?;
        let arch = target.get("arch").and_then(Value::as_str).unwrap_or("");
        verify_pe_header(&data, arch, metadata.len(), contract)?;
    } else if format == "deb" {
        verify_deb(path, target, contract)?;
    } else if format == "dmg" {
        verify_dmg(path, target, mode)?;
    } else if format == "appimage" {
        verify_appimage(path, target, mode, contract)?;
    } else {
        return Err("No verifier exists for the declared packaging format.".to_string());
    }
    if let Some(entries) = &entries {
        if matches!(format, "zip" | "tar.gz") && kind == "cli" {
            verify_cli(path, entries, target, contract)?;
        }
        if matches!(format, "zip" | "tar.gz") && kind == "portable" {
            verify_portable(path, entries, target, names, mode, contract)?;
        }
    }
    match format {
        "apk" => verify_apk(path, entries.as_ref().unwrap_or(&BTreeMap::new()), target, mode, contract)?,
        "aab" => verify_aab(path, entries.as_ref().unwrap_or(&BTreeMap::new()), target, mode, contract)?,
        "ipa" => verify_ipa(path, entries.as_ref().unwrap_or(&BTreeMap::new()), target, mode, contract)?,
        "tgz" => verify_tgz(path, entries.as_ref().unwrap_or(&BTreeMap::new()))?,
        _ => {}
    }
    if signature_required && mode == "native" && format == "exe" {
        if !cfg!(windows) {
            return Err("Authenticode verification requires a Windows runner.".to_string());
        }
        run_tool(&["signtool", "verify", "/pa", "/all", path.to_str().unwrap_or("")])?;
    }
    if signature_required && mode == "native" && format == "dmg" && !cfg!(target_os = "macos") {
        return Err("Code-signature verification requires a macOS runner.".to_string());
    }
    let signature = if signature_required && mode == "native" {
        "required-and-verified"
    } else if signature_required {
        "required-not-checked"
    } else {
        "not-required"
    };
    Ok(serde_json::json!({"format": format, "signature": signature}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn member_names_are_canonical_and_portable() {
        assert_eq!(safe_member_name("a/b.txt").unwrap(), "a/b.txt");
        assert_eq!(safe_member_name("./a/b.txt").unwrap(), "a/b.txt");
        assert_eq!(safe_member_name("a/dir/").unwrap(), "a/dir");
        for invalid in [
            "",
            "/a",
            "a\\b",
            "C:/a",
            "a/../b",
            "a//b",
            "a/.",
            "a:b",
            "CON",
            "dir/nul.txt",
            "a/b.",
            "a/b ",
            "a/b?",
        ] {
            assert!(safe_member_name(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn link_targets_resolve_relative_to_their_member() {
        assert_eq!(safe_link_target("dir/link", "../x", false).unwrap(), "x");
        assert_eq!(safe_link_target("dir/link", "sub/x", false).unwrap(), "dir/sub/x");
        assert_eq!(safe_link_target("dir/link", "target", true).unwrap(), "target");
        for invalid in ["", "/x", "a\\b", "C:/x", "../../x"] {
            assert!(safe_link_target("dir/link", invalid, false).is_err(), "{invalid}");
        }
    }

    fn entry(name: &str, kind: &str, size: u64) -> ArchiveEntry {
        ArchiveEntry {
            name: name.to_string(),
            kind: kind.to_string(),
            size,
            mode: 0o644,
        }
    }

    #[test]
    fn entries_reject_case_conflicts_and_file_children() {
        assert!(validate_entries(
            &[entry("a", "file", 1), entry("a/b", "file", 1)],
            &BTreeMap::new()
        )
        .is_err());
        assert!(validate_entries(
            &[entry("A", "file", 1), entry("a", "file", 1)],
            &BTreeMap::new()
        )
        .is_err());
        assert!(validate_entries(
            &[entry("dir", "directory", 0), entry("dir/file", "file", 3)],
            &BTreeMap::new()
        )
        .is_ok());
        assert!(validate_entries(
            &[entry("big", "file", MAX_ENTRY_BYTES + 1)],
            &BTreeMap::new()
        )
        .is_err());
    }

    #[test]
    fn tar_archives_are_listed_and_size_checked() {
        let mut builder = tar::Builder::new(Vec::new());
        let mut header = tar::Header::new_gnu();
        header.set_size(5);
        header.set_mode(0o644);
        header.set_cksum();
        builder
            .append_data(&mut header, "dir/file.txt", &b"hello"[..])
            .unwrap();
        let data = builder.into_inner().unwrap();
        let listing = read_tar(std::io::Cursor::new(data.clone()), data.len() as u64).unwrap();
        let (kind, size, _) = listing.get("dir/file.txt").unwrap();
        assert_eq!(kind, "file");
        assert_eq!(*size, 5);
    }

    #[test]
    fn zip_archives_are_listed_and_crc_checked() {
        use std::io::Write;
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let options =
            zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        writer.start_file("dir/file.txt", options).unwrap();
        writer.write_all(b"hello").unwrap();
        let data = writer.finish().unwrap().into_inner();
        let listing = read_zip(std::io::Cursor::new(data)).unwrap();
        let (kind, size, _) = listing.get("dir/file.txt").unwrap();
        assert_eq!(kind, "file");
        assert_eq!(*size, 5);
    }

    fn unique_test_directory(label: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "aw-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ))
    }

    #[test]
    fn zip_extraction_preserves_unicode_spaces_long_paths_and_empty_directories() {
        use std::io::Write;
        let directory = unique_test_directory("extract-zip");
        std::fs::create_dir_all(&directory).unwrap();
        let archive = directory.join("package.zip");
        let long_segment = "l".repeat(50);
        let long_path = format!(
            "long/{0}/{0}/{0}/{0}/{0}/{0}/leaf.txt",
            long_segment
        );
        assert!(long_path.len() > 260);
        {
            let mut writer = zip::ZipWriter::new(std::fs::File::create(&archive).unwrap());
            let stored = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            writer.add_directory("产品 目录/", stored).unwrap();
            writer.add_directory("产品 目录/空 目录/", stored).unwrap();
            writer.start_file("产品 目录/hello world.txt", stored).unwrap();
            writer.write_all(b"hello").unwrap();
            writer.start_file(&long_path, stored).unwrap();
            writer.write_all(b"long").unwrap();
            writer.finish().unwrap();
        }
        let destination = directory.join("extracted");
        let (files, bytes) = extract_archive("zip", &archive, &destination).unwrap();
        assert_eq!(files, 2);
        assert_eq!(bytes, 9);
        let root = filesystem_path(&destination);
        assert!(root.join("产品 目录").join("空 目录").is_dir());
        assert_eq!(
            std::fs::read(root.join("产品 目录").join("hello world.txt")).unwrap(),
            b"hello"
        );
        assert_eq!(std::fs::read(root.join(&long_path)).unwrap(), b"long");
        let _ = std::fs::remove_dir_all(directory);
    }

    #[test]
    fn zip_creation_round_trips_unicode_spaces_and_empty_directories() {
        let directory = unique_test_directory("create-zip");
        let layout = directory.join("layout");
        let product = layout.join("产品 目录");
        std::fs::create_dir_all(product.join("空 目录")).unwrap();
        std::fs::write(product.join("hello world.txt"), b"hello").unwrap();
        let archive = directory.join("package.zip");
        let members = vec!["产品 目录".to_string()];
        let entries = create_zip_archive(&archive, &layout, &members).unwrap();
        assert_eq!(entries, 3);
        assert!(create_zip_archive(&archive, &layout, &members).is_err());
        let listing = read_zip(std::fs::File::open(&archive).unwrap()).unwrap();
        assert!(listing.contains_key("产品 目录"));
        assert_eq!(
            listing.get("产品 目录/空 目录").map(|entry| entry.0.as_str()),
            Some("directory")
        );
        assert_eq!(
            listing.get("产品 目录/hello world.txt").map(|entry| entry.1),
            Some(5)
        );
        let destination = directory.join("extracted");
        extract_archive("zip", &archive, &destination).unwrap();
        assert_eq!(
            std::fs::read(destination.join("产品 目录").join("hello world.txt")).unwrap(),
            b"hello"
        );
        assert!(destination.join("产品 目录").join("空 目录").is_dir());
        let _ = std::fs::remove_dir_all(directory);
    }

    #[test]
    fn corrupt_and_hostile_archives_are_rejected_before_writing_files() {
        use std::io::Write;
        let directory = unique_test_directory("extract-hostile");
        std::fs::create_dir_all(&directory).unwrap();
        let write_zip = |name: &str, entries: &[(&str, &[u8])]| {
            let path = directory.join(name);
            let mut writer = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
            let stored = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            for (entry, data) in entries {
                writer.start_file(*entry, stored).unwrap();
                writer.write_all(data).unwrap();
            }
            writer.finish().unwrap();
            path
        };

        let valid = write_zip("valid.zip", &[("file.txt", b"original")]);
        let corrupt = directory.join("corrupt.zip");
        let bytes = std::fs::read(&valid).unwrap();
        std::fs::write(&corrupt, &bytes[..bytes.len() / 2]).unwrap();
        let corrupt_destination = directory.join("corrupt-out");
        assert!(extract_archive("zip", &corrupt, &corrupt_destination).is_err());
        assert!(!corrupt_destination.exists());

        for (index, name) in ["../escape.txt", "/absolute.txt", "C:/drive.txt", "a\\b.txt"]
            .into_iter()
            .enumerate()
        {
            let path = write_zip(&format!("bad-{index}.zip"), &[(name, b"bad")]);
            let destination = directory.join(format!("bad-out-{index}"));
            assert!(
                extract_archive("zip", &path, &destination).is_err(),
                "{name}"
            );
            assert!(!destination.exists());
            assert!(!directory.join("escape.txt").exists());
            assert!(!directory.join("absolute.txt").exists());
        }

        let duplicate = write_zip("duplicate.zip", &[("File.txt", b"a"), ("file.txt", b"b")]);
        assert!(extract_archive("zip", &duplicate, &directory.join("duplicate-out")).is_err());

        let link = directory.join("link.zip");
        {
            let mut writer = zip::ZipWriter::new(std::fs::File::create(&link).unwrap());
            let stored = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            writer
                .start_file("target.txt", stored.unix_permissions(0o644))
                .unwrap();
            writer.write_all(b"target").unwrap();
            writer
                .add_symlink("link.txt", "target.txt", stored)
                .unwrap();
            writer.finish().unwrap();
        }
        let link_destination = directory.join("link-out");
        assert!(extract_archive("zip", &link, &link_destination).is_err());
        assert!(!link_destination.exists());

        let existing = directory.join("existing");
        std::fs::create_dir_all(&existing).unwrap();
        std::fs::write(existing.join("keep.txt"), b"keep").unwrap();
        assert!(extract_archive("zip", &valid, &existing).is_err());
        assert_eq!(std::fs::read(existing.join("keep.txt")).unwrap(), b"keep");
        let _ = std::fs::remove_dir_all(directory);
    }

    #[test]
    fn portable_archive_extraction_verifies_layout_and_returns_product_root() {
        use std::io::Write;
        let directory = unique_test_directory("extract-portable");
        std::fs::create_dir_all(&directory).unwrap();
        let mut elf = vec![0u8; 20];
        elf[..4].copy_from_slice(b"\x7fELF");
        elf[4] = 2;
        elf[5] = 1;
        elf[6] = 1;
        elf[18..20].copy_from_slice(&62u16.to_le_bytes());
        let mut builder = tar::Builder::new(Vec::new());
        let mut add = |name: &str, kind: tar::EntryType, mode: u32, data: &[u8]| {
            let mut header = tar::Header::new_gnu();
            header.set_entry_type(kind);
            header.set_size(data.len() as u64);
            header.set_mode(mode);
            header.set_cksum();
            builder
                .append_data(&mut header, name, data)
                .unwrap();
        };
        add("Example/", tar::EntryType::Directory, 0o755, b"");
        add("Example/App/", tar::EntryType::Directory, 0o755, b"");
        add("Example/App/example", tar::EntryType::Regular, 0o755, &elf);
        add("Example/Data/", tar::EntryType::Directory, 0o755, b"");
        add("Example/Other/", tar::EntryType::Directory, 0o755, b"");
        add("Example/Example", tar::EntryType::Regular, 0o755, &elf);
        let raw = builder.into_inner().unwrap();
        let mut encoder =
            flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(&raw).unwrap();
        let compressed = encoder.finish().unwrap();
        let archive = directory.join("Example-linux-x64.tar.gz");
        std::fs::write(&archive, compressed).unwrap();
        let target = serde_json::json!({
            "type": "portable",
            "platform": "linux",
            "arch": "x64",
            "format": "tar.gz",
            "product": "Example"
        });
        let names = serde_json::json!({
            "productRoot": "Example",
            "executable": "example",
            "launcher": "Example"
        });
        let contract = serde_json::json!({
            "properties": {"builds": {"items": {"properties": {"packaging": {
                "x-native-architectures": {"linux": {"x64": 62}}
            }}}}}
        });
        let destination = directory.join("extracted");
        let result = extract_packaging_asset(
            &target,
            &names,
            &archive,
            &destination,
            &contract,
        )
        .unwrap();
        let root = destination.join("Example");
        assert_eq!(
            result.get("directory").and_then(Value::as_str).map(std::path::PathBuf::from),
            Some(root.clone())
        );
        assert_eq!(result.get("entries").and_then(Value::as_u64), Some(2));
        assert_eq!(result.get("bytes").and_then(Value::as_u64), Some(40));
        assert_eq!(std::fs::read(root.join("App/example")).unwrap(), elf);
        assert!(root.join("Data").is_dir());
        let _ = std::fs::remove_dir_all(directory);
    }

    #[test]
    fn prefix_reads_accept_members_larger_than_the_header_budget() {
        use std::io::Write;
        let directory = std::env::temp_dir().join(format!(
            "aw-asset-prefix-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let archive = directory.join("bundle.zip");
        let mut writer = zip::ZipWriter::new(std::fs::File::create(&archive).unwrap());
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        writer.start_file("big.exe", options).unwrap();
        writer.write_all(b"MZ-prefix").unwrap();
        writer.write_all(&[0u8; 4096]).unwrap();
        writer.finish().unwrap();
        let limit = 16;
        let prefix = read_prefix(&archive, "big.exe", limit).unwrap();
        assert_eq!(prefix.len() as u64, limit);
        assert!(prefix.starts_with(b"MZ"));
        assert_eq!(
            read_member(&archive, "big.exe", limit),
            Err("Embedded package metadata is too large.".to_string())
        );
        let _ = std::fs::remove_dir_all(directory);
    }

    #[test]
    fn native_executable_headers_are_read_without_executing_them() {
        let contract = serde_json::json!({"properties": {"builds": {"items": {"properties": {"packaging": {
            "x-native-architectures": {"linux": {"x64": 62}, "macos": {"universal": [7, 0x0100000c]}}
        }}}}}});
        let mut elf = vec![0u8; 20];
        elf[..4].copy_from_slice(b"\x7fELF");
        elf[4] = 2;
        elf[5] = 1;
        elf[6] = 1;
        elf[18..20].copy_from_slice(&62u16.to_le_bytes());
        assert_eq!(elf_architecture(&elf).unwrap(), 62);
        assert!(elf_architecture(&elf[..16]).is_err());

        let mut thin = vec![0u8; 8];
        thin[..4].copy_from_slice(b"\xcf\xfa\xed\xfe");
        thin[4..8].copy_from_slice(&0x0100000cu32.to_le_bytes());
        assert_eq!(
            macho_architectures(&thin).unwrap(),
            BTreeSet::from([0x0100000c])
        );
        assert!(verify_macho(&thin, "universal", "macos", &contract).is_err());

        let mut fat = vec![0u8; 48];
        fat[..4].copy_from_slice(b"\xca\xfe\xba\xbe");
        fat[4..8].copy_from_slice(&2u32.to_be_bytes());
        fat[8..12].copy_from_slice(&7u32.to_be_bytes());
        fat[28..32].copy_from_slice(&0x0100000cu32.to_be_bytes());
        assert_eq!(
            macho_architectures(&fat).unwrap(),
            BTreeSet::from([7, 0x0100000c])
        );
        assert!(verify_macho(&fat, "universal", "macos", &contract).is_ok());
        assert!(macho_architectures(b"nope").is_err());
    }

    #[test]
    fn amd64_managed_pe_plus_launchers_with_a_zero_native_entrypoint_are_verified() {
        let contract = serde_json::json!({"properties": {"builds": {"items": {"properties": {"packaging": {
            "x-native-architectures": {"windows": {"x64": 0x8664}}
        }}}}}});
        let mut data = vec![0u8; 0x400];
        let write_u16 = |data: &mut [u8], offset: usize, value: u16| {
            data[offset..offset + 2].copy_from_slice(&value.to_le_bytes());
        };
        let write_u32 = |data: &mut [u8], offset: usize, value: u32| {
            data[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
        };

        let pe = 0x80;
        let optional = pe + 24;
        let optional_size = 240;
        let section = optional + optional_size;
        data[..2].copy_from_slice(b"MZ");
        write_u32(&mut data, 0x3C, pe as u32);
        data[pe..pe + 4].copy_from_slice(b"PE\0\0");
        write_u16(&mut data, pe + 4, 0x8664);
        write_u16(&mut data, pe + 6, 1);
        write_u16(&mut data, pe + 20, optional_size as u16);
        write_u16(&mut data, pe + 22, 0x0022);
        write_u16(&mut data, optional, 0x020B);
        write_u32(&mut data, optional + 56, 0x2000);
        write_u32(&mut data, optional + 60, 0x0200);
        write_u32(&mut data, optional + 108, 16);
        let cli_directory = optional + 112 + 14 * 8;
        write_u32(&mut data, cli_directory, 0x1000);
        write_u32(&mut data, cli_directory + 4, 72);
        write_u32(&mut data, section + 8, 0x1000);
        write_u32(&mut data, section + 12, 0x1000);
        write_u32(&mut data, section + 16, 0x0200);
        write_u32(&mut data, section + 20, 0x0200);
        write_u32(&mut data, 0x0200, 72);
        write_u32(&mut data, 0x0208, 0x1048);
        write_u32(&mut data, 0x020C, 16);
        write_u32(&mut data, 0x0210, 0x0001);
        write_u32(&mut data, 0x0214, 0x0600_0001);
        data[0x0248..0x024C].copy_from_slice(b"BSJB");

        assert!(verify_pe_header(&data, "x64", data.len() as u64, &contract).is_ok());

        write_u32(&mut data, 0x0210, 0x0003);
        assert!(verify_pe_header(&data, "x64", data.len() as u64, &contract).is_err());
        write_u32(&mut data, 0x0210, 0x0001);
        write_u32(&mut data, 0x0214, 0);
        assert!(verify_pe_header(&data, "x64", data.len() as u64, &contract).is_err());
        write_u32(&mut data, 0x0214, 0x0600_0001);
        data[0x0248..0x024C].copy_from_slice(b"NOPE");
        assert!(verify_pe_header(&data, "x64", data.len() as u64, &contract).is_err());
    }

    #[test]
    fn tgz_package_entries_and_exports_are_verified() {
        use std::io::Write;
        let directory = std::env::temp_dir().join(format!(
            "aw-asset-tgz-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let package = serde_json::json!({
            "name": "example",
            "version": "1.0.0",
            "main": "index.js",
            "exports": {".": "./index.js", "./feature/*": "./feature/*.js"},
            "bin": {"example": "./cli.js"},
            "dependencies": {"dep": "^1.0.0"}
        });
        let mut builder = tar::Builder::new(Vec::new());
        for (name, content) in [
            ("package/package.json", package.to_string()),
            ("package/index.js", "export {};\n".to_string()),
            ("package/cli.js", "#!/usr/bin/env node\n".to_string()),
            ("package/feature/a.js", "export {};\n".to_string()),
        ] {
            let mut header = tar::Header::new_gnu();
            header.set_size(content.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            builder
                .append_data(&mut header, name, content.as_bytes())
                .unwrap();
        }
        let raw = builder.into_inner().unwrap();
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(&raw).unwrap();
        let path = directory.join("example.tgz");
        std::fs::write(&path, encoder.finish().unwrap()).unwrap();
        let listing =
            read_tar(std::io::Cursor::new(raw.clone()), raw.len() as u64).unwrap();
        assert!(verify_tgz(&path, &listing).is_ok());
        let mut broken = listing.clone();
        broken.remove("package/index.js");
        assert!(verify_tgz(&path, &broken).is_err());
        let _ = std::fs::remove_dir_all(directory);
    }

    #[test]
    fn cli_archives_must_contain_a_matching_native_executable() {
        use std::io::Write;
        let directory = std::env::temp_dir().join(format!(
            "aw-asset-cli-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("cli.zip");
        let contract = serde_json::json!({"properties": {"builds": {"items": {"properties": {"packaging": {
            "x-native-architectures": {"linux": {"x64": 62}}
        }}}}}});
        let mut elf = vec![0u8; 20];
        elf[..4].copy_from_slice(b"\x7fELF");
        elf[4] = 2;
        elf[5] = 1;
        elf[6] = 1;
        elf[18..20].copy_from_slice(&62u16.to_le_bytes());
        let mut writer =
            zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored)
            .external_attributes(0o100755 << 16);
        writer.start_file("bin/tool.bin", options).unwrap();
        writer.write_all(&elf).unwrap();
        writer.finish().unwrap();
        let entries = read_zip(std::fs::File::open(&path).unwrap()).unwrap();
        let target = serde_json::json!({"platform": "linux", "arch": "x64"});
        let result = verify_cli(&path, &entries, &target, &contract);
        assert!(result.is_ok(), "{:?}", result.err());
        let mut missing = entries.clone();
        missing.remove("bin/tool.bin");
        assert!(verify_cli(&path, &missing, &target, &contract).is_err());
        let _ = std::fs::remove_dir_all(directory);
    }

    #[test]
    fn portable_layout_and_launcher_are_verified() {
        use std::io::Write;
        let directory = std::env::temp_dir().join(format!(
            "aw-asset-portable-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("portable.zip");
        let contract = serde_json::json!({"properties": {"builds": {"items": {"properties": {"packaging": {
            "x-native-architectures": {"linux": {"x64": 62}}
        }}}}}});
        let mut elf = vec![0u8; 20];
        elf[..4].copy_from_slice(b"\x7fELF");
        elf[4] = 2;
        elf[5] = 1;
        elf[6] = 1;
        elf[18..20].copy_from_slice(&62u16.to_le_bytes());
        let mut writer = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        let plain = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        let executable = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored)
            .external_attributes(0o100755 << 16);
        for name in ["Sample/App/", "Sample/Data/", "Sample/Other/"] {
            writer.add_directory(name, plain).unwrap();
        }
        writer.start_file("Sample/sample", executable).unwrap();
        writer.write_all(&elf).unwrap();
        writer.start_file("Sample/App/sample", plain).unwrap();
        writer.write_all(&elf).unwrap();
        writer.finish().unwrap();
        let mut entries = read_zip(std::fs::File::open(&path).unwrap()).unwrap();
        entries.get_mut("Sample/sample").unwrap().2 = 0o755;
        let target = serde_json::json!({"platform": "linux", "arch": "x64"});
        let names = serde_json::json!({"productRoot": "Sample", "launcher": "sample", "executable": "sample"});
        let result = verify_portable(&path, &entries, &target, &names, "structural", &contract);
        assert!(result.is_ok(), "{:?}", result.err());
        let mut missing_data = entries.clone();
        missing_data.remove("Sample/Data");
        assert!(verify_portable(&path, &missing_data, &target, &names, "structural", &contract).is_err());
        let _ = std::fs::remove_dir_all(directory);
    }

    #[test]
    fn oci_platform_coverage_matches_the_declared_target() {
        let directory = std::env::temp_dir().join(format!(
            "aw-asset-oci-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let contract = serde_json::json!({"properties": {"builds": {"items": {"properties": {"packaging": {
            "x-native-architectures": {"oci": {"x64": "amd64"}}
        }}}}}});
        let config = serde_json::json!({"os": "linux", "architecture": "amd64"}).to_string();
        let layer = b"layer".to_vec();
        let config_hex = sha256_hex(config.as_bytes());
        let layer_hex = sha256_hex(&layer);
        let manifest = serde_json::json!({
            "schemaVersion": 2,
            "config": {
                "mediaType": "application/vnd.oci.image.config.v1+json",
                "digest": format!("sha256:{config_hex}"),
                "size": config.len()
            },
            "layers": [{
                "mediaType": "application/vnd.oci.image.layer.v1.tar",
                "digest": format!("sha256:{layer_hex}"),
                "size": layer.len()
            }]
        })
        .to_string();
        let manifest_hex = sha256_hex(manifest.as_bytes());
        let index = serde_json::json!({
            "schemaVersion": 2,
            "manifests": [{
                "mediaType": "application/vnd.oci.image.manifest.v1+json",
                "digest": format!("sha256:{manifest_hex}"),
                "size": manifest.len()
            }]
        })
        .to_string();
        let builder_entries = [
            ("oci-layout", br#"{"imageLayoutVersion":"1.0.0"}"#.to_vec()),
            ("index.json", index.into_bytes()),
            (format!("blobs/sha256/{config_hex}").leak(), config.into_bytes()),
            (format!("blobs/sha256/{layer_hex}").leak(), layer),
            (format!("blobs/sha256/{manifest_hex}").leak(), manifest.into_bytes()),
        ];
        let mut builder = tar::Builder::new(Vec::new());
        for (name, content) in builder_entries {
            let mut header = tar::Header::new_gnu();
            header.set_size(content.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            builder.append_data(&mut header, name, content.as_slice()).unwrap();
        }
        let path = directory.join("image.tar");
        std::fs::write(&path, builder.into_inner().unwrap()).unwrap();
        let target = serde_json::json!({"arch": "x64"});
        let result = verify_oci(&path, &target, &contract);
        assert!(result.is_ok(), "{:?}", result.err());
        let wrong = serde_json::json!({"arch": "arm64"});
        assert!(verify_oci(&path, &wrong, &contract).is_err());
        let _ = std::fs::remove_dir_all(directory);
    }

    #[test]
    fn android_abis_must_match_the_target() {
        let contract = serde_json::json!({"properties": {"builds": {"items": {"properties": {"packaging": {
            "x-native-architectures": {"android": {"arm64": "arm64-v8a"}}
        }}}}}});
        let entries: ArchiveListing = BTreeMap::from([
            (
                "lib/arm64-v8a/libx.so".to_string(),
                ("file".to_string(), 1, 0o644),
            ),
            ("classes.dex".to_string(), ("file".to_string(), 1, 0o644)),
        ]);
        assert!(verify_android_abis(&entries, "arm64", "APK", &contract).is_ok());
        assert!(verify_android_abis(&entries, "x64", "APK", &contract).is_err());
        let empty: ArchiveListing = BTreeMap::from([(
            "classes.dex".to_string(),
            ("file".to_string(), 1, 0o644),
        )]);
        assert!(verify_android_abis(&empty, "arm64", "APK", &contract).is_ok());
    }

    #[test]
    fn dmg_requires_a_udif_trailer() {
        let directory = std::env::temp_dir().join(format!(
            "aw-asset-dmg-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("image.dmg");
        let mut bytes = vec![0u8; 1024];
        bytes[1024 - 512..1024 - 508].copy_from_slice(b"koly");
        std::fs::write(&path, &bytes).unwrap();
        assert!(verify_dmg(&path, &serde_json::json!({}), "structural").is_ok());
        std::fs::write(&path, vec![0u8; 1024]).unwrap();
        assert!(verify_dmg(&path, &serde_json::json!({}), "structural").is_err());
        let _ = std::fs::remove_dir_all(directory);
    }

    #[test]
    fn appimage_marker_and_architecture_are_checked() {
        let directory = std::env::temp_dir().join(format!(
            "aw-asset-appimage-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("app.appimage");
        let mut header = vec![0u8; 128];
        header[..4].copy_from_slice(b"\x7fELF");
        header[4] = 2;
        header[5] = 1;
        header[6] = 1;
        header[18..20].copy_from_slice(&62u16.to_le_bytes());
        header[8..11].copy_from_slice(b"AI\x02");
        std::fs::write(&path, &header).unwrap();
        let contract = serde_json::json!({"properties": {"builds": {"items": {"properties": {"packaging": {
            "x-native-architectures": {"linux": {"x64": 62}}
        }}}}}});
        let target = serde_json::json!({"arch": "x64"});
        assert!(verify_appimage(&path, &target, "structural", &contract).is_ok());
        header[8..11].copy_from_slice(b"XX\x02");
        std::fs::write(&path, &header).unwrap();
        assert!(verify_appimage(&path, &target, "structural", &contract).is_err());
        let _ = std::fs::remove_dir_all(directory);
    }

    #[test]
    fn links_must_resolve_to_existing_members_without_cycles() {
        let entries = [
            entry("real", "file", 1),
            entry("link", "symlink", 0),
            entry("chain", "symlink", 0),
        ];
        let targets = BTreeMap::from([
            ("link".to_string(), ("symlink".to_string(), "real".to_string())),
            ("chain".to_string(), ("symlink".to_string(), "link".to_string())),
        ]);
        assert!(validate_entries(&entries, &targets).is_ok());
        let missing = BTreeMap::from([(
            "link".to_string(),
            ("symlink".to_string(), "missing".to_string()),
        )]);
        assert!(validate_entries(&entries, &missing).is_err());
        let cycle = BTreeMap::from([
            ("link".to_string(), ("symlink".to_string(), "chain".to_string())),
            ("chain".to_string(), ("symlink".to_string(), "link".to_string())),
        ]);
        assert!(validate_entries(&entries, &cycle).is_err());
        let hardlink = BTreeMap::from([(
            "link".to_string(),
            ("hardlink".to_string(), "real".to_string()),
        )]);
        assert!(validate_entries(&entries, &hardlink).is_ok());
    }
}
