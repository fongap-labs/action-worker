//! Archive member safety for release asset verification.
//!
//! Names must stay inside the archive root, be portable across supported
//! filesystems, and never alias another member through case or link tricks.

use std::collections::{BTreeMap, BTreeSet};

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
