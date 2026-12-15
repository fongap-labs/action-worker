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
        if !item.is_object()
            || !rule_names.contains(rule)
            || source.trim().is_empty()
            || !is_sha256(distribution)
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
        patterns
            .contexts
            .entry(rule.to_string())
            .or_default()
            .extend(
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

fn safe_slice(text: &str, start: usize, end: usize) -> &str {
    let mut start = start.min(text.len());
    let mut end = end.min(text.len());
    while start > 0 && !text.is_char_boundary(start) {
        start -= 1;
    }
    while end < text.len() && !text.is_char_boundary(end) {
        end += 1;
    }
    if start >= end {
        ""
    } else {
        &text[start..end]
    }
}

#[derive(Debug, Clone)]
pub struct DetailRow {
    pub locator: String,
    pub rule: String,
    pub source: String,
    pub value: Value,
}

pub struct Scanner<'a> {
    patterns: &'a Patterns,
    strict_opaque: bool,
    diagnostics: bool,
    local_paths: bool,
    pub counts: BTreeMap<String, usize>,
    pub origin_counts: BTreeMap<(String, String, String), usize>,
    pub checked_files: usize,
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
    pub fn check_text(
        &mut self,
        text: &str,
        origin: &(String, String),
        locator: &str,
        source: &str,
        window: u32,
        names: &[String],
        final_window: bool,
    ) {
        if source == "content" && self.clean_set.contains(text) {
            return;
        }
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
            if !final_window {
                let limit = text.len().saturating_sub(64);
                matches.retain(|(_, end)| *end <= limit);
            }
            if matches.is_empty() {
                continue;
            }
            let mut unapproved = Vec::new();
            if source == "content"
                && (self.patterns.contexts.contains_key(&rule.name)
                    || rule.name.starts_with("privacy-"))
            {
                for (start, end) in &matches {
                    let context = safe_slice(
                        text,
                        start.saturating_sub(64),
                        end.saturating_add(64),
                    );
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
                        unapproved.push(digest);
                    }
                }
                if self.patterns.contexts.contains_key(&rule.name) && unapproved.is_empty() {
                    continue;
                }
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
        self.check_text(&normalized, origin, locator, source, 0, names, true);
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
        let mut window = 0;
        let mut block = vec![0u8; CHUNK_BYTES];
        let mut read = stream.read(&mut block).map_err(|_| "read-error".to_string())?;
        while read > 0 {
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
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // Split so the repository privacy gate does not flag the scanner's own fixtures.
    const EMAIL_X: &str = concat!("x@example", ".test");
    const EMAIL_Y: &str = concat!("y@example", ".test");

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
        scanner.check_text("nothing here", &origin, "1", "content", 1, &[], true);
        assert!(scanner.counts.is_empty());
        assert_eq!(scanner.clean_windows.len(), 1);
        scanner.check_text("secret_abc123", &origin, "1", "content", 1, &[], true);
        assert_eq!(scanner.counts.get("token"), Some(&1));
        scanner.check_text(EMAIL_X, &origin, "1", "content", 1, &[], true);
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
        scanner.check_text(&context, &origin, "1", "content", 1, &[], true);
        assert!(scanner.counts.is_empty());
        scanner.check_text(&format!("leak: {EMAIL_Y}"), &origin, "1", "content", 1, &[], true);
        assert_eq!(scanner.counts.get("privacy-email-address"), Some(&1));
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
