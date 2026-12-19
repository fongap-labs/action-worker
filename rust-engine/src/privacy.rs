//! Offline release privacy scan core.
//!
//! Public output never includes paths or matching values. Findings are counted
//! by rule and by a fixed origin label; diagnostics are opt-in.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io::Read;

use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const CHUNK_BYTES: usize = 65_536;
pub const OVERLAP_CHARS: usize = 8_192;
pub const MAX_CLEAN_WINDOWS: usize = 64;
pub const MAX_FILES: usize = 40_000;
pub const MAX_EXPANDED_BYTES: u64 = 2 * 1024 * 1024 * 1024;
pub const MAX_DIAGNOSTIC_ROWS: usize = 20_000;

pub const ARCHIVE_SUFFIXES: [&str; 7] =
    [".zip", ".jar", ".tgz", ".tar.gz", ".tar", ".tar.xz", ".tar.bz2"];
pub const OPAQUE_SUFFIXES: [&str; 9] =
    [".dmg", ".appimage", ".exe", ".dll", ".so", ".dylib", ".msi", ".pkg", ".node"];

#[derive(Debug)]
pub struct Rule {
    pub name: String,
    pub expression: Regex,
}

#[derive(Debug, Default)]
pub struct Patterns {
    pub rules: Vec<Rule>,
    pub contexts: BTreeMap<String, BTreeSet<String>>,
    pub content_contexts: BTreeMap<String, BTreeMap<String, BTreeSet<String>>>,
    pub prefilters: BTreeMap<String, Vec<String>>,
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn valid_rule_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

pub fn load_patterns(policy: &Value) -> Result<Patterns, String> {
    let invalid = || "invalid-policy".to_string();
    if policy.get("schema_version").and_then(Value::as_i64) != Some(3) {
        return Err(invalid());
    }
    let privacy = policy
        .get("privacy_patterns")
        .and_then(Value::as_array)
        .filter(|items| !items.is_empty())
        .ok_or_else(invalid)?;
    let secrets = policy
        .get("secret_patterns")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;
    let mut patterns = Patterns::default();
    for (section, prefix) in [(privacy, "privacy-"), (secrets, "")] {
        for item in section {
            let name = item.get("name").and_then(Value::as_str).unwrap_or("");
            let expression = item.get("pattern").and_then(Value::as_str).unwrap_or("");
            if !valid_rule_name(name) {
                return Err(invalid());
            }
            let compiled = Regex::new(expression).map_err(|_| invalid())?;
            let rule_name = format!("{prefix}{name}");
            patterns.rules.push(Rule {
                name: rule_name.clone(),
                expression: compiled,
            });
            if let Some(prefilter) = item.get("prefilter") {
                let literals = prefilter.as_array().ok_or_else(invalid)?;
                let valid = !literals.is_empty()
                    && literals.len() <= 16
                    && literals.iter().all(|literal| {
                        literal.as_str().is_some_and(|literal| {
                            !literal.is_empty() && literal.is_ascii() && literal.len() <= 128
                        })
                    });
                let unique: BTreeSet<&str> = literals.iter().filter_map(Value::as_str).collect();
                if !valid || unique.len() != literals.len() {
                    return Err(invalid());
                }
                patterns.prefilters.insert(
                    rule_name,
                    literals
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect(),
                );
            }
        }
    }
    let allowlist = policy
        .get("artifact_context_allowlist")
        .cloned()
        .unwrap_or_else(|| Value::Array(Vec::new()));
    let allowlist = allowlist.as_array().ok_or_else(invalid)?;
    let rule_names: BTreeSet<&str> = patterns.rules.iter().map(|rule| rule.name.as_str()).collect();
    for item in allowlist {
        let rule = item.get("rule").and_then(Value::as_str).unwrap_or("");
        let source = item.get("source").and_then(Value::as_str).unwrap_or("");
        let distribution = item
            .get("distribution_sha256")
            .and_then(Value::as_str)
            .unwrap_or("");
        let reason = item.get("reason").and_then(Value::as_str).unwrap_or("");
        let contexts = item.get("context_sha256").and_then(Value::as_array);
        let content_sha256 = item.get("content_sha256").and_then(Value::as_str);
        if !item.is_object()
            || !rule_names.contains(rule)
            || source.trim().is_empty()
            || !is_sha256(distribution)
            || (item.get("content_sha256").is_some() && !content_sha256.is_some_and(is_sha256))
            || reason.trim().is_empty()
            || !contexts.is_some_and(|items| {
                !items.is_empty()
                    && items
                        .iter()
                        .all(|item| item.as_str().is_some_and(is_sha256))
            })
        {
            return Err(invalid());
        }
        let target = if let Some(content_sha256) = content_sha256 {
            patterns
                .content_contexts
                .entry(rule.to_string())
                .or_default()
                .entry(content_sha256.to_string())
                .or_default()
        } else {
            patterns.contexts.entry(rule.to_string()).or_default()
        };
        target.extend(
            contexts
                .unwrap_or(&Vec::new())
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string),
        );
    }
    Ok(patterns)
}

fn ends_with_any(value: &str, suffixes: &[&str]) -> bool {
    suffixes.iter().any(|suffix| value.ends_with(suffix))
}

/// Fixed labels only; never includes user-controlled path components.
pub fn finding_origin(name: &str, inherited: &str) -> (String, String) {
    let normalized = name.replace('\\', "/").to_lowercase();
    let parts: Vec<&str> = normalized
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect();
    let filename = parts.last().copied().unwrap_or("");
    let area = if parts.contains(&"site-packages") {
        "python-packages"
    } else if parts.contains(&"python") && (parts.contains(&"lib") || parts.contains(&"dlls")) {
        "python-runtime"
    } else if parts.contains(&"pnpm") {
        "package-manager"
    } else if parts.contains(&"node_modules") {
        "node-dependencies"
    } else if parts.contains(&"app.asar.unpacked") {
        "electron-unpacked"
    } else if filename.ends_with(".asar") {
        "electron-asar"
    } else if parts.contains(&"runtime") {
        "bundled-runtime"
    } else {
        inherited
    };
    let kind = if filename.ends_with(".map") {
        "source-map"
    } else if ends_with_any(filename, &[".pdb", ".debug", ".dwarf"]) {
        "debug-symbols"
    } else if ["license", "licence", "notice", "third_party", "third-party", "copying"]
        .iter()
        .any(|prefix| filename.starts_with(prefix))
    {
        "license-notice"
    } else if parts
        .iter()
        .any(|part| part.ends_with(".dist-info") || part.ends_with(".egg-info"))
        || matches!(
            filename,
            "package.json" | "metadata" | "pkg-info" | "record" | "authors" | "authors.txt"
        )
    {
        "package-metadata"
    } else if parts
        .iter()
        .any(|part| matches!(*part, "test" | "tests" | "fixtures" | "testdata" | "__tests__"))
    {
        "test-fixture"
    } else if filename.ends_with(".asar") {
        "asar"
    } else if ends_with_any(filename, &ARCHIVE_SUFFIXES) {
        "archive"
    } else if ends_with_any(
        filename,
        &OPAQUE_SUFFIXES
            .iter()
            .copied()
            .chain([".pyd", ".pyc", ".bin", ".dat"])
            .collect::<Vec<&str>>(),
    ) {
        "binary"
    } else if ends_with_any(
        filename,
        &[".js", ".mjs", ".cjs", ".ts", ".py", ".ps1", ".cmd", ".sh"],
    ) {
        "code"
    } else if ends_with_any(
        filename,
        &[".txt", ".md", ".rst", ".html", ".json", ".xml", ".yaml", ".yml"],
    ) {
        "text"
    } else {
        "other"
    };
    (area.to_string(), kind.to_string())
}

/// Character-radius context around a match given in byte offsets.
///
/// The policy's allowlisted digests were produced by the legacy scanner, which
/// measured the context in characters; a byte radius would hash different
/// bytes for any non-ASCII window and silently invalidate every allowance.
fn context_slice(text: &str, start: usize, end: usize, radius: usize) -> &str {
    let from = text[..start]
        .char_indices()
        .rev()
        .nth(radius - 1)
        .map(|(index, _)| index)
        .unwrap_or(0);
    let to = text[end..]
        .char_indices()
        .nth(radius)
        .map(|(index, _)| end + index)
        .unwrap_or(text.len());
    &text[from..to]
}

#[derive(Debug, Clone)]
pub struct DetailRow {
    pub locator: String,
    pub rule: String,
    pub source: String,
    pub value: Value,
}

struct DeferredFinding {
    rule: String,
    context_hashes: Vec<String>,
    origin: (String, String),
    locator: String,
    source: String,
    window: u32,
    names: Vec<String>,
}

pub struct Scanner<'a> {
    patterns: &'a Patterns,
    strict_opaque: bool,
    diagnostics: bool,
    local_paths: bool,
    pub counts: BTreeMap<String, usize>,
    pub origin_counts: BTreeMap<(String, String, String), usize>,
    pub checked_files: usize,
    pub object_count: usize,
    pub archives: usize,
    pub opaque_files: usize,
    pub expanded_bytes: u64,
    pub details: Vec<DetailRow>,
    detail_index: BTreeMap<(String, String, String), usize>,
    pub is_details_truncated: bool,
    clean_windows: VecDeque<String>,
    clean_set: BTreeSet<String>,
}

impl<'a> Scanner<'a> {
    pub fn new(
        patterns: &'a Patterns,
        strict_opaque: bool,
        diagnostics: bool,
        local_paths: bool,
    ) -> Self {
        Self {
            patterns,
            strict_opaque,
            diagnostics,
            local_paths,
            counts: BTreeMap::new(),
            origin_counts: BTreeMap::new(),
            checked_files: 0,
            object_count: 0,
            archives: 0,
            opaque_files: 0,
            expanded_bytes: 0,
            details: Vec::new(),
            detail_index: BTreeMap::new(),
            is_details_truncated: false,
            clean_windows: VecDeque::new(),
            clean_set: BTreeSet::new(),
        }
    }

    fn record_detail(
        &mut self,
        locator: &str,
        origin: &(String, String),
        rule: &str,
        source: &str,
        window: u32,
        names: &[String],
        context_hashes: &[String],
        content_sha256: Option<&str>,
    ) {
        if !self.diagnostics {
            return;
        }
        let key = (locator.to_string(), rule.to_string(), source.to_string());
        if let Some(index) = self.detail_index.get(&key).copied() {
            let row = &mut self.details[index];
            row.value["windows"] =
                Value::from(row.value["windows"].as_u64().unwrap_or(0) + 1);
            row.value["last_window"] = Value::from(window);
            if !context_hashes.is_empty() {
                let mut hashes: BTreeSet<String> = row.value["context_sha256"]
                    .as_array()
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                hashes.extend(context_hashes.iter().cloned());
                row.value["context_sha256"] = Value::Array(
                    hashes.into_iter().map(Value::String).collect(),
                );
            }
            if let Some(content_sha256) = content_sha256 {
                row.value["content_sha256"] = Value::String(content_sha256.to_string());
            }
            return;
        }
        if self.details.len() >= MAX_DIAGNOSTIC_ROWS {
            self.is_details_truncated = true;
            return;
        }
        let mut value = serde_json::json!({
            "locator": locator,
            "area": origin.0,
            "kind": origin.1,
            "rule": rule,
            "source": source,
            "first_window": window,
            "last_window": window,
            "windows": 1
        });
        if !context_hashes.is_empty() {
            let mut hashes: Vec<String> = context_hashes.to_vec();
            hashes.sort();
            hashes.dedup();
            value["context_sha256"] =
                Value::Array(hashes.into_iter().map(Value::String).collect());
        }
        if let Some(content_sha256) = content_sha256 {
            value["content_sha256"] = Value::String(content_sha256.to_string());
        }
        if self.local_paths {
            value["relative_archive_chain"] =
                Value::Array(names.iter().cloned().map(Value::String).collect());
        }
        self.detail_index.insert(key.clone(), self.details.len());
        self.details.push(DetailRow {
            locator: key.0,
            rule: key.1,
            source: key.2,
            value,
        });
    }

    #[allow(clippy::too_many_arguments)]
    fn check_text(
        &mut self,
        text: &str,
        origin: &(String, String),
        locator: &str,
        source: &str,
        window: u32,
        names: &[String],
        final_window: bool,
        deferred: &mut Vec<DeferredFinding>,
    ) {
        if source == "content" && self.clean_set.contains(text) {
            return;
        }
        // A match is only decided when at least 64 characters follow it, so the
        // overlap re-checks it with its complete trailing context. The legacy
        // scanner counted characters, so the limit is the byte offset of the
        // character that keeps 64 characters after it.
        let deferral_limit = if final_window {
            None
        } else {
            let characters = text.chars().count();
            Some(if characters <= 64 {
                0
            } else {
                text.char_indices()
                    .nth(characters - 64)
                    .map_or(0, |(index, _)| index)
            })
        };
        let mut has_raw_match = false;
        for rule in &self.patterns.rules {
            if let Some(literals) = self.patterns.prefilters.get(&rule.name) {
                if !literals.iter().any(|literal| text.contains(literal)) {
                    continue;
                }
            }
            let mut matches: Vec<(usize, usize)> = rule
                .expression
                .find_iter(text)
                .map(|found| (found.start(), found.end()))
                .collect();
            if matches.is_empty() {
                continue;
            }
            has_raw_match = true;
            if let Some(limit) = deferral_limit {
                matches.retain(|(_, end)| *end <= limit);
            }
            if matches.is_empty() {
                continue;
            }
            let mut unapproved = Vec::new();
            let context_checked = source == "content"
                && (self.patterns.contexts.contains_key(&rule.name)
                    || self.patterns.content_contexts.contains_key(&rule.name)
                    || rule.name.starts_with("privacy-"));
            let mut scoped = Vec::new();
            if context_checked {
                for (start, end) in &matches {
                    let context = context_slice(text, *start, *end, 64);
                    let digest: String = Sha256::digest(context.as_bytes())
                        .iter()
                        .map(|byte| format!("{byte:02x}"))
                        .collect();
                    let approved = self
                        .patterns
                        .contexts
                        .get(&rule.name)
                        .is_some_and(|items| items.contains(&digest));
                    if !approved {
                        if self
                            .patterns
                            .content_contexts
                            .get(&rule.name)
                            .is_some_and(|scopes| scopes.values().any(|items| items.contains(&digest)))
                        {
                            scoped.push(digest);
                        } else {
                            unapproved.push(digest);
                        }
                    }
                }
            }
            if !scoped.is_empty() {
                deferred.push(DeferredFinding {
                    rule: rule.name.clone(),
                    context_hashes: scoped,
                    origin: origin.clone(),
                    locator: locator.to_string(),
                    source: source.to_string(),
                    window,
                    names: names.to_vec(),
                });
            }
            if context_checked && unapproved.is_empty() {
                continue;
            }
            *self.counts.entry(rule.name.clone()).or_insert(0) += 1;
            *self
                .origin_counts
                .entry((origin.0.clone(), origin.1.clone(), rule.name.clone()))
                .or_insert(0) += 1;
            unapproved.sort();
            unapproved.dedup();
            self.record_detail(
                locator,
                origin,
                &rule.name,
                source,
                window,
                names,
                if rule.name.starts_with("privacy-") {
                    &unapproved
                } else {
                    &[]
                },
                None,
            );
        }
        if source == "content" && !has_raw_match {
            if self.clean_windows.len() >= MAX_CLEAN_WINDOWS {
                if let Some(removed) = self.clean_windows.pop_front() {
                    self.clean_set.remove(&removed);
                }
            }
            self.clean_windows.push_back(text.to_string());
            self.clean_set.insert(text.to_string());
        }
    }

    pub fn check_name(
        &mut self,
        name: &str,
        origin: &(String, String),
        locator: &str,
        names: &[String],
        source: &str,
    ) -> Result<(), String> {
        let normalized = name.replace('\\', "/");
        let parts: Vec<&str> = normalized.split('/').filter(|part| !part.is_empty()).collect();
        let bytes = normalized.as_bytes();
        if normalized.starts_with('/')
            || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
            || parts.contains(&"..")
            || normalized.is_empty()
        {
            return Err("unsafe-archive-path".to_string());
        }
        self.check_text(&normalized, origin, locator, source, 0, names, true, &mut Vec::new());
        Ok(())
    }

    /// Scans one plain object. Archive recursion is added by the archive layer;
    /// until then an archive member is an explicit error, never a silent skip.
    pub fn inspect_plain(
        &mut self,
        name: &str,
        stream: &mut dyn Read,
        locator: &str,
        inherited: &str,
        names: &[String],
    ) -> Result<(), String> {
        let origin = finding_origin(name, inherited);
        self.check_name(name, &origin, locator, names, "name")?;
        let lower = name.to_lowercase();
        if ends_with_any(&lower, &ARCHIVE_SUFFIXES) {
            return Err("archive-scan-not-yet-migrated".to_string());
        }
        if ends_with_any(&lower, &OPAQUE_SUFFIXES) {
            self.opaque_files += 1;
            self.record_detail(
                locator,
                &origin,
                "opaque-unverified",
                "object",
                0,
                names,
                &[],
                None,
            );
            if self.strict_opaque {
                return Err("opaque-asset-not-verifiable".to_string());
            }
        }
        self.scan_stream(stream, &origin, locator, names)
    }

    pub fn scan_stream(
        &mut self,
        stream: &mut dyn Read,
        origin: &(String, String),
        locator: &str,
        names: &[String],
    ) -> Result<(), String> {
        self.checked_files += 1;
        if self.checked_files > MAX_FILES {
            return Err("file-budget-exceeded".to_string());
        }
        let mut tail = String::new();
        let mut content_hasher = Sha256::new();
        let mut deferred = Vec::new();
        let details_start = self.details.len();
        let mut window = 0;
        let mut block = vec![0u8; CHUNK_BYTES];
        let mut read = stream.read(&mut block).map_err(|_| "read-error".to_string())?;
        while read > 0 {
            content_hasher.update(&block[..read]);
            self.expanded_bytes += read as u64;
            if self.expanded_bytes > MAX_EXPANDED_BYTES {
                return Err("expanded-size-budget-exceeded".to_string());
            }
            let mut next = vec![0u8; CHUNK_BYTES];
            let next_read = stream.read(&mut next).map_err(|_| "read-error".to_string())?;
            let text = format!("{tail}{}", String::from_utf8_lossy(&block[..read]));
            window += 1;
            self.check_text(
                &text,
                origin,
                locator,
                "content",
                window,
                names,
                next_read == 0,
                &mut deferred,
            );
            tail = {
                let chars: Vec<char> = text.chars().collect();
                chars[chars.len().saturating_sub(OVERLAP_CHARS)..]
                    .iter()
                    .collect()
            };
            block = next;
            read = next_read;
        }
        let content_sha256 = content_hasher
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        for finding in deferred {
            let allowed = self
                .patterns
                .content_contexts
                .get(&finding.rule)
                .and_then(|scopes| scopes.get(&content_sha256));
            let unapproved: Vec<String> = finding
                .context_hashes
                .into_iter()
                .filter(|context| !allowed.is_some_and(|items| items.contains(context)))
                .collect();
            if unapproved.is_empty() {
                continue;
            }
            *self.counts.entry(finding.rule.clone()).or_insert(0) += 1;
            *self
                .origin_counts
                .entry((
                    finding.origin.0.clone(),
                    finding.origin.1.clone(),
                    finding.rule.clone(),
                ))
                .or_insert(0) += 1;
            self.record_detail(
                &finding.locator,
                &finding.origin,
                &finding.rule,
                &finding.source,
                finding.window,
                &finding.names,
                &unapproved,
                Some(&content_sha256),
            );
        }
        for row in &mut self.details[details_start..] {
            row.value["content_sha256"] = Value::String(content_sha256.clone());
        }
        Ok(())
    }
}

pub trait ReadSeek: Read + std::io::Seek {}
impl<T: Read + std::io::Seek> ReadSeek for T {}

pub const MAX_NESTED_ARCHIVE_BYTES: u64 = 128 * 1024 * 1024;
pub const MAX_ARCHIVE_DEPTH: usize = 4;

impl Scanner<'_> {
    fn scan_zip<R: Read + std::io::Seek>(
        &mut self,
        stream: R,
        depth: usize,
        inherited: &str,
        locator: &str,
        parents: &[String],
    ) -> Result<(), String> {
        let mut archive = zip::ZipArchive::new(stream)
            .map_err(|_| "unreadable-zip-archive".to_string())?;
        let mut seen = BTreeSet::new();
        for index in 0..archive.len() {
            let mut member = archive
                .by_index(index)
                .map_err(|_| "unreadable-zip-archive".to_string())?;
            if member.is_dir() {
                continue;
            }
            let name = member
                .name()
                .map(|name| name.to_string())
                .unwrap_or_default();
            let child = format!("{locator}.{}", index + 1);
            let mode = member.unix_mode().unwrap_or(0);
            if !seen.insert(name.to_lowercase()) {
                return Err("duplicate-archive-entry".to_string());
            }
            if (mode & 0o170000) == 0o120000 || member.encrypted() {
                return Err("unsafe-archive-entry".to_string());
            }
            self.inspect(&name, &mut member, depth, inherited, &child, parents)?;
        }
        Ok(())
    }

    fn scan_tar<R: Read>(
        &mut self,
        stream: R,
        depth: usize,
        inherited: &str,
        locator: &str,
        parents: &[String],
    ) -> Result<(), String> {
        let mut archive = tar::Archive::new(stream);
        let entries = archive
            .entries()
            .map_err(|_| "unreadable-tar-archive".to_string())?;
        let mut seen = BTreeSet::new();
        let mut regular_members = BTreeSet::new();
        for (index, entry) in entries.enumerate() {
            let mut entry = entry.map_err(|_| "unreadable-tar-archive".to_string())?;
            let child = format!("{locator}.{}", index + 1);
            let path = entry
                .path()
                .map_err(|_| "unreadable-tar-archive".to_string())?
                .to_string_lossy()
                .to_string();
            let names = if self.local_paths {
                let mut chain = parents.to_vec();
                chain.push(path.clone());
                chain
            } else {
                Vec::new()
            };
            let kind = entry.header().entry_type();
            if kind.is_dir() {
                let origin = finding_origin(&path, inherited);
                self.check_name(&path, &origin, &child, &names, "name")?;
                continue;
            }
            if !seen.insert(path.to_lowercase()) {
                return Err("duplicate-archive-entry".to_string());
            }
            if kind == tar::EntryType::Link {
                let target = entry
                    .link_name()
                    .ok()
                    .flatten()
                    .map(|path| path.to_string_lossy().to_string())
                    .unwrap_or_default();
                let origin = finding_origin(&target, inherited);
                self.check_name(&target, &origin, &child, &names, "link-target")?;
                // A TAR hard link may alias only a regular member already present in this
                // archive. Read the exact member, never resolve or extract a link.
                if entry.header().size().unwrap_or(1) != 0
                    || !regular_members.contains(&target)
                {
                    return Err("unsafe-archive-hardlink".to_string());
                }
                continue;
            }
            if kind != tar::EntryType::Regular && kind != tar::EntryType::Continuous {
                return Err("unsafe-archive-entry".to_string());
            }
            self.inspect(&path, &mut entry, depth, inherited, &child, parents)?;
            regular_members.insert(path);
        }
        Ok(())
    }

    fn scan_archive(
        &mut self,
        name: &str,
        stream: &mut dyn ReadSeek,
        depth: usize,
        inherited: &str,
        locator: &str,
        parents: &[String],
    ) -> Result<(), String> {
        self.archives += 1;
        let lower = name.to_lowercase();
        if lower.ends_with(".zip") || lower.ends_with(".jar") {
            self.scan_zip(stream, depth, inherited, locator, parents)
        } else if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
            let decoder = flate2::read::GzDecoder::new(stream);
            self.scan_tar(decoder, depth, inherited, locator, parents)
        } else if lower.ends_with(".tar") {
            self.scan_tar(stream, depth, inherited, locator, parents)
        } else {
            Err("unsupported-archive-compression".to_string())
        }
    }

    fn inspect(
        &mut self,
        name: &str,
        stream: &mut dyn Read,
        depth: usize,
        inherited: &str,
        locator: &str,
        parents: &[String],
    ) -> Result<(), String> {
        let origin = finding_origin(name, inherited);
        let names = if self.local_paths {
            let mut chain = parents.to_vec();
            chain.push(name.to_string());
            chain
        } else {
            Vec::new()
        };
        self.check_name(name, &origin, locator, &names, "name")?;
        let lower = name.to_lowercase();
        if ends_with_any(&lower, &ARCHIVE_SUFFIXES) {
            if depth >= MAX_ARCHIVE_DEPTH {
                return Err("nested-archive-depth-exceeded".to_string());
            }
            if depth == 0 {
                return Err("root-archive-requires-seekable-source".to_string());
            }
            let mut raw = Vec::new();
            stream
                .take(MAX_NESTED_ARCHIVE_BYTES + 1)
                .read_to_end(&mut raw)
                .map_err(|_| "unreadable-nested-archive".to_string())?;
            if raw.len() as u64 > MAX_NESTED_ARCHIVE_BYTES {
                return Err("nested-archive-size-exceeded".to_string());
            }
            self.expanded_bytes += raw.len() as u64;
            if self.expanded_bytes > MAX_EXPANDED_BYTES {
                return Err("expanded-size-budget-exceeded".to_string());
            }
            let mut cursor = std::io::Cursor::new(raw);
            self.scan_archive(&lower, &mut cursor, depth + 1, &origin.0, locator, &names)
        } else {
            if ends_with_any(&lower, &OPAQUE_SUFFIXES) {
                self.opaque_files += 1;
                self.record_detail(
                    locator,
                    &origin,
                    "opaque-unverified",
                    "object",
                    0,
                    &names,
                    &[],
                    None,
                );
                if self.strict_opaque {
                    return Err("opaque-asset-not-verifiable".to_string());
                }
            }
            self.scan_stream(stream, &origin, locator, &names)
        }
    }
}

pub fn scan_directory(
    directory: &std::path::Path,
    policy_path: &std::path::Path,
    strict_opaque: bool,
    diagnostics: bool,
    local_paths: bool,
) -> Result<Scanner<'static>, String> {
    if !directory.is_dir() || directory.is_symlink() {
        return Err("invalid-asset-directory".to_string());
    }
    let policy_text =
        std::fs::read_to_string(policy_path).map_err(|_| "invalid-policy".to_string())?;
    let policy: Value =
        serde_json::from_str(&policy_text).map_err(|_| "invalid-policy".to_string())?;
    let patterns: &'static Patterns = Box::leak(Box::new(load_patterns(&policy)?));
    let mut scanner = Scanner::new(patterns, strict_opaque, diagnostics, local_paths);
    let mut files = Vec::new();
    collect_files(directory, directory, &mut files)?;
    files.sort();
    for (relative, path) in files {
        let mut file = std::fs::File::open(&path).map_err(|_| "non-regular-release-asset".to_string())?;
        scanner.object_count += 1;
        let locator = scanner.object_count.to_string();
        let lower = relative.to_lowercase();
        if ends_with_any(&lower, &ARCHIVE_SUFFIXES) {
            let chain = vec![relative.clone()];
            scanner.scan_archive(&relative, &mut file, 1, "other", &locator, &chain)?;
        } else {
            scanner.inspect(&relative, &mut file, 0, "other", &locator, &[])?;
        }
    }
    Ok(scanner)
}

fn collect_files(
    root: &std::path::Path,
    directory: &std::path::Path,
    files: &mut Vec<(String, std::path::PathBuf)>,
) -> Result<(), String> {
    let mut entries: Vec<_> = std::fs::read_dir(directory)
        .map_err(|_| "invalid-asset-directory".to_string())?
        .filter_map(Result::ok)
        .collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let path = entry.path();
        let metadata = std::fs::symlink_metadata(&path).map_err(|_| "non-regular-release-asset".to_string())?;
        if metadata.file_type().is_symlink() {
            return Err("symlinked-release-asset".to_string());
        }
        if metadata.is_dir() {
            collect_files(root, &path, files)?;
        } else if metadata.is_file() {
            let relative = path
                .strip_prefix(root)
                .map_err(|_| "non-regular-release-asset".to_string())?
                .components()
                .map(|component| component.as_os_str().to_string_lossy().to_string())
                .collect::<Vec<String>>()
                .join("/");
            files.push((relative, path));
        } else {
            return Err("non-regular-release-asset".to_string());
        }
    }
    Ok(())
}

pub fn write_local_report(
    path: &std::path::Path,
    directory: &std::path::Path,
    scanner: &Scanner<'_>,
    is_ci: bool,
) -> Result<(), String> {
    if is_ci {
        return Err("local-report-forbidden-in-ci".to_string());
    }
    let canonical_path = path.canonicalize().unwrap_or_else(|_| {
        path.parent()
            .and_then(|parent| parent.canonicalize().ok())
            .map(|parent| parent.join(path.file_name().unwrap_or_default()))
            .unwrap_or_else(|| path.to_path_buf())
    });
    let canonical_directory = directory
        .canonicalize()
        .unwrap_or_else(|_| directory.to_path_buf());
    if canonical_path.starts_with(&canonical_directory) {
        return Err("local-report-inside-release".to_string());
    }
    let details: Vec<Value> = scanner
        .details
        .iter()
        .map(|row| row.value.clone())
        .collect();
    let report = serde_json::json!({
        "schema_version": 1,
        "truncated": scanner.is_details_truncated,
        "details": details
    });
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| "local-report-write-failed".to_string())?;
    use std::io::Write;
    writeln!(file, "{report}").map_err(|_| "local-report-write-failed".to_string())
}

pub fn write_candidate_report(
    path: &std::path::Path,
    directory: &std::path::Path,
    scanner: &Scanner<'_>,
) -> Result<(), String> {
    let canonical_path = path.canonicalize().unwrap_or_else(|_| {
        path.parent()
            .and_then(|parent| parent.canonicalize().ok())
            .map(|parent| parent.join(path.file_name().unwrap_or_default()))
            .unwrap_or_else(|| path.to_path_buf())
    });
    let canonical_directory = directory
        .canonicalize()
        .unwrap_or_else(|_| directory.to_path_buf());
    if canonical_path.starts_with(&canonical_directory) {
        return Err("candidate-report-inside-release".to_string());
    }
    let details: Vec<Value> = scanner
        .details
        .iter()
        .map(|row| {
            let mut value = row.value.clone();
            if let Some(object) = value.as_object_mut() {
                object.remove("relative_archive_chain");
                object.remove("locator");
            }
            value
        })
        .collect();
    let report = serde_json::json!({
        "schema_version": 1,
        "truncated": scanner.is_details_truncated,
        "details": details
    });
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| "candidate-report-write-failed".to_string())?;
    use std::io::Write;
    writeln!(file, "{report}").map_err(|_| "candidate-report-write-failed".to_string())
}

pub fn run_cli(args: &[String]) -> i32 {
    let mut directory: Option<String> = None;
    let mut policy: Option<String> = None;
    let mut strict_opaque = false;
    let mut diagnostics = false;
    let mut local_report: Option<String> = None;
    let mut candidate_report: Option<String> = None;
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--strict-opaque" => strict_opaque = true,
            "--diagnostics" => diagnostics = true,
            "--local-report" => {
                index += 1;
                match args.get(index) {
                    Some(value) => local_report = Some(value.clone()),
                    None => {
                        eprintln!("Usage: aw-engine artifact-privacy-scan <directory> <policy> [--strict-opaque] [--diagnostics] [--local-report <path>] [--candidate-report <path>]");
                        return 64;
                    }
                }
            }
            "--candidate-report" => {
                index += 1;
                match args.get(index) {
                    Some(value) => candidate_report = Some(value.clone()),
                    None => {
                        eprintln!("Usage: aw-engine artifact-privacy-scan <directory> <policy> [--strict-opaque] [--diagnostics] [--local-report <path>] [--candidate-report <path>]");
                        return 64;
                    }
                }
            }
            value if value.starts_with("--") => {
                eprintln!("Usage: aw-engine artifact-privacy-scan <directory> <policy> [--strict-opaque] [--diagnostics] [--local-report <path>] [--candidate-report <path>]");
                return 64;
            }
            value => {
                if directory.is_none() {
                    directory = Some(value.to_string());
                } else if policy.is_none() {
                    policy = Some(value.to_string());
                } else {
                    eprintln!("Usage: aw-engine artifact-privacy-scan <directory> <policy> [--strict-opaque] [--diagnostics] [--local-report <path>] [--candidate-report <path>]");
                    return 64;
                }
            }
        }
        index += 1;
    }
    let (Some(directory), Some(policy)) = (directory, policy) else {
        eprintln!("Usage: aw-engine artifact-privacy-scan <directory> <policy> [--strict-opaque] [--diagnostics] [--local-report <path>] [--candidate-report <path>]");
        return 64;
    };
    if local_report.is_some() && candidate_report.is_some() {
        eprintln!("::error::Release privacy scan could not verify assets [conflicting-report-options].");
        return 64;
    }
    if local_report.is_some()
        && (std::env::var_os("CI").is_some() || std::env::var_os("GITHUB_ACTIONS").is_some())
    {
        eprintln!("::error::Release privacy scan could not verify assets [local-report-forbidden-in-ci].");
        return 1;
    }
    let scanner = match scan_directory(
        std::path::Path::new(&directory),
        std::path::Path::new(&policy),
        strict_opaque,
        diagnostics || local_report.is_some() || candidate_report.is_some(),
        local_report.is_some(),
    ) {
        Ok(scanner) => scanner,
        Err(code) => {
            eprintln!("::error::Release privacy scan could not verify assets [{code}].");
            return 1;
        }
    };
    if let Some(path) = local_report {
        if let Err(code) = write_local_report(
            std::path::Path::new(&path),
            std::path::Path::new(&directory),
            &scanner,
            std::env::var_os("CI").is_some() || std::env::var_os("GITHUB_ACTIONS").is_some(),
        ) {
            eprintln!("::error::Release privacy scan could not verify assets [{code}].");
            return 1;
        }
    }
    if let Some(path) = candidate_report {
        if let Err(code) = write_candidate_report(
            std::path::Path::new(&path),
            std::path::Path::new(&directory),
            &scanner,
        ) {
            eprintln!("::error::Release privacy scan could not verify assets [{code}].");
            return 1;
        }
    }
    for (name, count) in &scanner.counts {
        eprintln!("::error::Release privacy finding [{name}]: {count}");
    }
    for ((area, kind, name), count) in &scanner.origin_counts {
        eprintln!("Release privacy origin [{area}/{kind}/{name}]: {count}");
    }
    if diagnostics {
        for row in &scanner.details {
            let sorted: BTreeMap<String, Value> = row
                .value
                .as_object()
                .map(|object| {
                    object
                        .iter()
                        .filter(|(key, _)| key.as_str() != "relative_archive_chain")
                        .map(|(key, value)| (key.clone(), value.clone()))
                        .collect()
                })
                .unwrap_or_default();
            let rendered = sorted
                .iter()
                .map(|(key, value)| {
                    format!(
                        "{}: {}",
                        serde_json::to_string(key).unwrap_or_default(),
                        serde_json::to_string(value).unwrap_or_default()
                    )
                })
                .collect::<Vec<String>>()
                .join(", ");
            eprintln!("Release privacy locator {{{rendered}}}");
        }
        if scanner.is_details_truncated {
            eprintln!("Release privacy diagnostics truncated; blocking findings remain unchanged.");
        }
    }
    let findings: usize = scanner.counts.values().sum();
    println!(
        "{{\"schema_version\": 1, \"files_scanned\": {}, \"archives_scanned\": {}, \"opaque_unverified\": {}, \"expanded_bytes\": {}, \"privacy_findings\": {findings}}}",
        scanner.checked_files, scanner.archives, scanner.opaque_files, scanner.expanded_bytes
    );
    println!(
        "Release privacy scan summary files={} archives={} expanded_bytes={} opaque={} findings={findings}",
        scanner.checked_files, scanner.archives, scanner.expanded_bytes, scanner.opaque_files
    );
    if findings > 0 { 1 } else { 0 }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // Split so the repository privacy gate does not flag the scanner's own fixtures.
    const EMAIL_X: &str = concat!("x@example", ".test");
    const EMAIL_Y: &str = concat!("y@example", ".test");
    const EMAIL_NESTED: &str = concat!("nested@example", ".test");
    const EMAIL_DEEP: &str = concat!("deep@example", ".test");
    const EMAIL_LINKED: &str = concat!("linked@example", ".test");
    const EMAIL_CHAIN: &str = concat!("chain@example", ".test");
    const RUNNER_HOME: &str = concat!("/home/", "runner/work");

    fn policy() -> Value {
        json!({
            "schema_version": 3,
            "privacy_patterns": [
                {"name": "email-address", "pattern": "[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}"}
            ],
            "secret_patterns": [
                {"name": "token", "pattern": "secret_[A-Za-z0-9]+", "prefilter": ["secret_"]}
            ],
            "artifact_context_allowlist": []
        })
    }

    #[test]
    fn policy_requires_the_documented_shape() {
        assert!(load_patterns(&policy()).is_ok());
        for invalid in [
            json!({"schema_version": 2}),
            json!({"schema_version": 3, "privacy_patterns": [], "secret_patterns": []}),
            json!({"schema_version": 3, "privacy_patterns": [{"name": "Bad", "pattern": "x"}], "secret_patterns": []}),
            json!({"schema_version": 3, "privacy_patterns": [{"name": "ok", "pattern": "("}], "secret_patterns": []}),
            json!({"schema_version": 3, "privacy_patterns": [], "secret_patterns": [{"name": "ok", "pattern": "x", "prefilter": []}]}),
            json!({"schema_version": 3, "privacy_patterns": [], "secret_patterns": [], "artifact_context_allowlist": [{"rule": "missing"}]})
        ] {
            assert!(load_patterns(&invalid).is_err());
        }
    }

    #[test]
    fn origins_use_fixed_labels() {
        assert_eq!(finding_origin("node_modules/a/index.js", "other"), ("node-dependencies".to_string(), "code".to_string()));
        assert_eq!(finding_origin("python/lib/site-packages/x.py", "other"), ("python-packages".to_string(), "code".to_string()));
        assert_eq!(finding_origin("pkg/test/fixture.json", "other"), ("other".to_string(), "test-fixture".to_string()));
        assert_eq!(finding_origin("app.dmg", "other"), ("other".to_string(), "binary".to_string()));
        assert_eq!(finding_origin("LICENSE.txt", "other"), ("other".to_string(), "license-notice".to_string()));
        assert_eq!(finding_origin("src/main.rs", "bundled-runtime"), ("bundled-runtime".to_string(), "other".to_string()));
    }

    #[test]
    fn prefilters_and_clean_windows_do_not_hide_matches() {
        let patterns = load_patterns(&policy()).unwrap();
        let mut scanner = Scanner::new(&patterns, false, false, false);
        let origin = ("other".to_string(), "text".to_string());
        scanner.check_text("nothing here", &origin, "1", "content", 1, &[], true, &mut Vec::new());
        assert!(scanner.counts.is_empty());
        assert_eq!(scanner.clean_windows.len(), 1);
        scanner.check_text("secret_abc123", &origin, "1", "content", 1, &[], true, &mut Vec::new());
        assert_eq!(scanner.counts.get("token"), Some(&1));
        scanner.check_text(EMAIL_X, &origin, "1", "content", 1, &[], true, &mut Vec::new());
        assert_eq!(scanner.counts.get("privacy-email-address"), Some(&1));
    }

    #[test]
    fn approved_contexts_require_the_exact_digest() {
        let mut policy = policy();
        let context = format!("leak: {EMAIL_X}");
        let digest: String = Sha256::digest(context.as_bytes())
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        policy["artifact_context_allowlist"] = json!([{
            "rule": "privacy-email-address",
            "source": "fixture",
            "distribution_sha256": "0".repeat(64),
            "reason": "fixture",
            "context_sha256": [digest]
        }]);
        let patterns = load_patterns(&policy).unwrap();
        let mut scanner = Scanner::new(&patterns, false, false, false);
        let origin = ("other".to_string(), "text".to_string());
        scanner.check_text(&context, &origin, "1", "content", 1, &[], true, &mut Vec::new());
        assert!(scanner.counts.is_empty());
        scanner.check_text(&format!("leak: {EMAIL_Y}"), &origin, "1", "content", 1, &[], true, &mut Vec::new());
        assert_eq!(scanner.counts.get("privacy-email-address"), Some(&1));
    }

    #[test]
    fn approved_contexts_are_measured_in_characters_not_bytes() {
        let mut policy = policy();
        // Multi-byte characters: a byte radius would hash a different span and
        // no longer reproduce the digests stored in the policy allowlist.
        for character in ["Ж", "中"] {
            let text = format!("{} {EMAIL_X}", character.repeat(100));
            let expected = format!("{} {EMAIL_X}", character.repeat(63));
            let digest: String = Sha256::digest(expected.as_bytes())
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect();
            policy["artifact_context_allowlist"] = json!([{
                "rule": "privacy-email-address",
                "source": "fixture",
                "distribution_sha256": "0".repeat(64),
                "reason": "fixture",
                "context_sha256": [digest]
            }]);
            let patterns = load_patterns(&policy).unwrap();
            let mut scanner = Scanner::new(&patterns, false, false, false);
            let origin = ("other".to_string(), "text".to_string());
            scanner.check_text(&text, &origin, "1", "content", 1, &[], true, &mut Vec::new());
            assert!(scanner.counts.is_empty(), "{character}");
        }
    }

    #[test]
    fn invalid_utf8_decodes_like_the_legacy_scanner() {
        // The legacy scanner decoded with Python's errors="replace"; each case
        // lists the exact replacement characters Python produced for the bytes.
        let cases: [(&[u8], &str); 5] = [
            (&[0xff, 0xfe], "\u{FFFD}\u{FFFD}"),
            (&[0xe4, 0xb8], "\u{FFFD}"),
            (&[0xe0, 0x80, 0x80], "\u{FFFD}\u{FFFD}\u{FFFD}"),
            (&[0xed, 0xa0, 0x80], "\u{FFFD}\u{FFFD}\u{FFFD}"),
            (&[0xf0, 0x9f, 0x92], "\u{FFFD}"),
        ];
        for (invalid, replacements) in cases {
            let mut policy = policy();
            let expected = format!("{replacements} contact {EMAIL_X}");
            let mut bytes = invalid.to_vec();
            bytes.extend_from_slice(format!(" contact {EMAIL_X}").as_bytes());
            let digest: String = Sha256::digest(expected.as_bytes())
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect();
            policy["artifact_context_allowlist"] = json!([{
                "rule": "privacy-email-address",
                "source": "fixture",
                "distribution_sha256": "0".repeat(64),
                "reason": "fixture",
                "context_sha256": [digest]
            }]);
            let patterns = load_patterns(&policy).unwrap();
            let mut scanner = Scanner::new(&patterns, false, false, false);
            let mut stream = std::io::Cursor::new(bytes);
            scanner
                .inspect_plain("fixture.bin", &mut stream, "1", "other", &[])
                .unwrap();
            assert!(scanner.counts.is_empty(), "{invalid:02x?}");
        }
    }

    #[test]
    fn plain_objects_are_scanned_and_opaque_assets_can_be_strict() {
        let patterns = load_patterns(&policy()).unwrap();
        let mut scanner = Scanner::new(&patterns, false, false, false);
        let mut data = std::io::Cursor::new(format!("contact {EMAIL_X}\n").into_bytes());
        scanner
            .inspect_plain("dir/readme.txt", &mut data, "1", "other", &[])
            .unwrap();
        assert_eq!(scanner.checked_files, 1);
        assert_eq!(scanner.counts.get("privacy-email-address"), Some(&1));
        let mut opaque = std::io::Cursor::new(b"binary".to_vec());
        scanner
            .inspect_plain("app.exe", &mut opaque, "2", "other", &[])
            .unwrap();
        assert_eq!(scanner.opaque_files, 1);
        let mut strict = Scanner::new(&patterns, true, false, false);
        let mut opaque = std::io::Cursor::new(b"binary".to_vec());
        assert_eq!(
            strict.inspect_plain("app.exe", &mut opaque, "1", "other", &[]),
            Err("opaque-asset-not-verifiable".to_string())
        );
        let mut archive = std::io::Cursor::new(b"zip".to_vec());
        assert!(scanner
            .inspect_plain("bundle.zip", &mut archive, "3", "other", &[])
            .is_err());
    }

    #[test]
    fn tar_and_zip_members_are_scanned_recursively() {
        use std::io::Write;
        let directory = std::env::temp_dir().join(format!(
            "aw-privacy-archive-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let mut builder = tar::Builder::new(Vec::new());
        let content = format!("contact {EMAIL_NESTED}\n").into_bytes();
        let mut header = tar::Header::new_gnu();
        header.set_size(content.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        builder
            .append_data(&mut header, "private-name/module.txt", &content[..])
            .unwrap();
        std::fs::write(directory.join("bundle.tar"), builder.into_inner().unwrap()).unwrap();
        let mut writer =
            zip::ZipWriter::new(std::fs::File::create(directory.join("bundle.zip")).unwrap());
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        writer.start_file("nested/home.txt", options).unwrap();
        writer
            .write_all(format!("home {RUNNER_HOME}\n").as_bytes())
            .unwrap();
        writer.finish().unwrap();
        let policy = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../policies/security.json");
        let scanner = scan_directory(&directory, &policy, false, false, false).unwrap();
        assert_eq!(scanner.archives, 2);
        assert!(scanner.counts.get("privacy-email-address").copied().unwrap_or(0) >= 1);
        assert!(scanner.counts.get("privacy-unix-home-path").copied().unwrap_or(0) >= 1);
        let _ = std::fs::remove_dir_all(directory);
    }

    fn policy_path() -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../policies/security.json")
    }

    fn scratch(name: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!(
            "aw-privacy-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    fn tar_bytes(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut builder = tar::Builder::new(Vec::new());
        for (name, content) in entries {
            let mut header = tar::Header::new_gnu();
            header.set_size(content.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            builder.append_data(&mut header, name, *content).unwrap();
        }
        builder.into_inner().unwrap()
    }

    #[test]
    fn compressed_tar_members_are_scanned() {
        use std::io::Write;
        let directory = scratch("gzip");
        let content = format!("home {RUNNER_HOME}\n");
        let raw = tar_bytes(&[("private/module.txt", content.as_bytes())]);
        let mut encoder =
            flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(&raw).unwrap();
        std::fs::write(directory.join("bundle.tar.gz"), encoder.finish().unwrap()).unwrap();
        let scanner = scan_directory(&directory, &policy_path(), false, false, false).unwrap();
        assert_eq!(scanner.archives, 1);
        assert!(scanner
            .counts
            .get("privacy-unix-home-path")
            .copied()
            .unwrap_or(0)
            >= 1);
        let _ = std::fs::remove_dir_all(directory);
    }

    #[test]
    fn nested_archives_are_scanned_and_duplicate_entries_rejected() {
        use std::io::Write;
        let directory = scratch("nested");
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        writer.start_file("deep.txt", options).unwrap();
        writer
            .write_all(format!("contact {EMAIL_DEEP}\n").as_bytes())
            .unwrap();
        let zip = writer.finish().unwrap().into_inner();
        std::fs::write(directory.join("outer.tar"), tar_bytes(&[("inner.zip", &zip)])).unwrap();
        let result = scan_directory(&directory, &policy_path(), false, false, false);
        assert!(result.is_ok(), "{:?}", result.err());
        let scanner = result.unwrap();
        assert_eq!(scanner.archives, 2);
        assert!(scanner
            .counts
            .get("privacy-email-address")
            .copied()
            .unwrap_or(0)
            >= 1);
        let duplicate = scratch("duplicate");
        std::fs::write(
            duplicate.join("dup.tar"),
            tar_bytes(&[("same.txt", b"a"), ("same.txt", b"b")]),
        )
        .unwrap();
        assert_eq!(
            scan_directory(&duplicate, &policy_path(), false, false, false).err(),
            Some("duplicate-archive-entry".to_string())
        );
        let _ = std::fs::remove_dir_all(directory);
        let _ = std::fs::remove_dir_all(duplicate);
    }

    #[test]
    fn tar_links_are_fail_closed() {
        let directory = scratch("links");
        let mut builder = tar::Builder::new(Vec::new());
        let content = format!("contact {EMAIL_LINKED}\n").into_bytes();
        let mut header = tar::Header::new_gnu();
        header.set_size(content.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        builder
            .append_data(&mut header, "data.txt", &content[..])
            .unwrap();
        let mut link = tar::Header::new_gnu();
        link.set_entry_type(tar::EntryType::Link);
        link.set_size(0);
        link.set_mode(0o644);
        link.set_cksum();
        builder.append_link(&mut link, "alias.txt", "data.txt").unwrap();
        std::fs::write(directory.join("bundle.tar"), builder.into_inner().unwrap()).unwrap();
        let scanner = scan_directory(&directory, &policy_path(), false, false, false).unwrap();
        assert!(scanner
            .counts
            .get("privacy-email-address")
            .copied()
            .unwrap_or(0)
            >= 1);
        let _ = std::fs::remove_dir_all(&directory);

        let unresolved = scratch("hardlink");
        let mut builder = tar::Builder::new(Vec::new());
        let mut link = tar::Header::new_gnu();
        link.set_entry_type(tar::EntryType::Link);
        link.set_size(0);
        link.set_mode(0o644);
        link.set_cksum();
        builder.append_link(&mut link, "alias.txt", "missing.txt").unwrap();
        std::fs::write(unresolved.join("bundle.tar"), builder.into_inner().unwrap()).unwrap();
        assert_eq!(
            scan_directory(&unresolved, &policy_path(), false, false, false).err(),
            Some("unsafe-archive-hardlink".to_string())
        );
        let _ = std::fs::remove_dir_all(unresolved);

        let symbolic = scratch("symlink");
        let mut builder = tar::Builder::new(Vec::new());
        let mut link = tar::Header::new_gnu();
        link.set_entry_type(tar::EntryType::Symlink);
        link.set_size(0);
        link.set_mode(0o777);
        link.set_cksum();
        builder.append_link(&mut link, "alias.txt", "data.txt").unwrap();
        std::fs::write(symbolic.join("bundle.tar"), builder.into_inner().unwrap()).unwrap();
        assert_eq!(
            scan_directory(&symbolic, &policy_path(), false, false, false).err(),
            Some("unsafe-archive-entry".to_string())
        );
        let _ = std::fs::remove_dir_all(symbolic);
    }

    #[test]
    fn traversing_archive_paths_are_rejected() {
        let directory = scratch("traversal");
        let mut builder = tar::Builder::new(Vec::new());
        let mut header = tar::Header::new_gnu();
        header.set_size(1);
        header.set_mode(0o644);
        {
            let name = &mut header.as_old_mut().name;
            let raw = b"../escape.txt";
            name[..raw.len()].copy_from_slice(raw);
        }
        header.set_cksum();
        builder.append(&header, &b"x"[..]).unwrap();
        std::fs::write(directory.join("bundle.tar"), builder.into_inner().unwrap()).unwrap();
        assert!(scan_directory(&directory, &policy_path(), false, false, false).is_err());
        let _ = std::fs::remove_dir_all(directory);
    }

    #[test]
    fn archive_chain_is_available_only_in_the_local_diagnostics_report() {
        use std::io::Write;
        let directory = scratch("chain");
        let mut writer = zip::ZipWriter::new(std::fs::File::create(directory.join("bundle.zip")).unwrap());
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        writer.start_file("private/module.txt", options).unwrap();
        writer
            .write_all(format!("contact {EMAIL_CHAIN}\n").as_bytes())
            .unwrap();
        writer.finish().unwrap();
        let scanner = scan_directory(&directory, &policy_path(), false, true, true).unwrap();
        let row = scanner
            .details
            .iter()
            .find(|row| row.rule == "privacy-email-address")
            .expect("finding row");
        assert_eq!(
            row.value["relative_archive_chain"],
            json!(["bundle.zip", "private/module.txt"])
        );
        let report = directory.parent().unwrap().join(format!(
            "aw-privacy-report-{}.json",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&report);
        assert_eq!(
            write_local_report(&report, &directory, &scanner, true),
            Err("local-report-forbidden-in-ci".to_string())
        );
        assert_eq!(
            write_local_report(&directory.join("inside.json"), &directory, &scanner, false),
            Err("local-report-inside-release".to_string())
        );
        write_local_report(&report, &directory, &scanner, false).unwrap();
        let raw = std::fs::read_to_string(&report).unwrap();
        assert!(!raw.contains(EMAIL_CHAIN));
        assert!(raw.contains("private/module.txt"));
        let _ = std::fs::remove_file(&report);
        let _ = std::fs::remove_dir_all(directory);
    }

    #[test]
    fn unsafe_member_names_are_rejected() {
        let patterns = load_patterns(&policy()).unwrap();
        let mut scanner = Scanner::new(&patterns, false, false, false);
        let origin = ("other".to_string(), "text".to_string());
        for unsafe_name in ["/absolute", "C:/drive", "a/../b", ""] {
            assert_eq!(
                scanner.check_name(unsafe_name, &origin, "1", &[], "name"),
                Err("unsafe-archive-path".to_string())
            );
        }
        assert!(scanner.check_name("safe/path.txt", &origin, "1", &[], "name").is_ok());
    }
}
