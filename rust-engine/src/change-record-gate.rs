//! Orchestration for the central change-record gate.
//!
//! Pure validators live in `change_record_validator.rs`; this module ports the
//! TypeScript change-record CLI around them, recorded as a parity corpus, including attribution
//! checks, CHANGELOG policy, release PR promotion and downstream agent guides.

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::process::Command;

use serde_json::{json, Map, Value};

use crate::change_record_validator::{
    contains_han, parse_title, validate_commit_message, validate_pr_body,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChangelogEntry {
    pub category: String,
    pub attributes: Vec<String>,
    pub summary: String,
}

#[derive(Debug, Clone)]
pub struct ReleasePolicy {
    pub changelog_file: String,
    pub change_types: Vec<String>,
    pub change_attributes: Vec<String>,
    pub changelog_required_types: Vec<String>,
    pub changelog_categories: Vec<String>,
    pub changelog_category_types: Map<String, Value>,
    pub summary_max_characters: usize,
    pub changelog_heading: String,
    pub unreleased_heading: String,
}

#[derive(Debug, Clone)]
pub struct AttributionPolicy {
    pub blocked_terms: Vec<String>,
    pub identity_only_terms: Vec<String>,
    pub blocked_trailer_keys: Vec<String>,
    pub blocked_line_prefixes: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ChangeRecord {
    pub schema_version: String,
    #[serde(rename = "type")]
    pub change_type: String,
    pub scope: Option<String>,
    pub attributes: Vec<String>,
    pub summary: String,
    pub changelog_required: bool,
    pub changelog_changed: bool,
}

fn string_array(value: Option<&Value>, label: &str) -> Result<Vec<String>, String> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Err(format!("::error::Invalid {label} policy field."));
    };
    items
        .iter()
        .map(|item| {
            item.as_str()
                .map(str::to_string)
                .ok_or_else(|| format!("::error::Invalid {label} policy field."))
        })
        .collect()
}

pub fn load_release_policy(path: &Path) -> Result<ReleasePolicy, String> {
    let raw = fs::read_to_string(path).map_err(|_| "::error::Invalid release policy.".to_string())?;
    let value: Value = serde_json::from_str(&raw).map_err(|_| "::error::Invalid release policy.".to_string())?;
    let invalid = || "::error::Invalid release policy.".to_string();
    let fields = value.as_object().ok_or_else(invalid)?;
    let changelog_file = fields.get("changelog_file").and_then(Value::as_str).ok_or_else(invalid)?.to_string();
    let summary_max_characters = fields
        .get("changelog_summary_max_characters")
        .and_then(Value::as_u64)
        .ok_or_else(invalid)? as usize;
    let category_types = fields
        .get("changelog_category_types")
        .and_then(Value::as_object)
        .ok_or_else(invalid)?
        .clone();
    Ok(ReleasePolicy {
        changelog_file,
        change_types: string_array(fields.get("change_types"), "release")?,
        change_attributes: string_array(fields.get("change_attributes"), "release")?,
        changelog_required_types: string_array(fields.get("changelog_required_types"), "release")?,
        changelog_categories: string_array(fields.get("changelog_categories"), "release")?,
        changelog_category_types: category_types,
        summary_max_characters,
        changelog_heading: fields
            .get("changelog_heading")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?
            .to_string(),
        unreleased_heading: fields
            .get("unreleased_heading")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?
            .to_string(),
    })
}

pub fn load_attribution_policy(path: &Path) -> Result<AttributionPolicy, String> {
    let raw = fs::read_to_string(path).map_err(|_| "::error::Invalid attribution policy.".to_string())?;
    let value: Value = serde_json::from_str(&raw).map_err(|_| "::error::Invalid attribution policy.".to_string())?;
    if value.get("schema_version").and_then(Value::as_i64) != Some(1) {
        return Err("::error::Invalid attribution policy.".to_string());
    }
    let fields = value.as_object().ok_or("::error::Invalid attribution policy.".to_string())?;
    Ok(AttributionPolicy {
        blocked_terms: string_array(fields.get("blocked_terms"), "attribution")?,
        identity_only_terms: string_array(fields.get("identity_only_terms"), "attribution")?,
        blocked_trailer_keys: string_array(fields.get("blocked_trailer_keys"), "attribution")?,
        blocked_line_prefixes: string_array(fields.get("blocked_line_prefixes"), "attribution")?,
    })
}

fn parse_entry(line: &str) -> Option<ChangelogEntry> {
    let rest = line.strip_prefix("- ")?;
    let (head, summary) = rest.split_once(": ")?;
    if head.is_empty() || summary.is_empty() {
        return None;
    }
    let (category, attributes) = if let Some((category, attrs)) = head.split_once(" [") {
        let attrs = attrs.strip_suffix(']')?;
        (
            category,
            attrs
                .split(',')
                .map(str::trim)
                .filter(|item| !item.is_empty())
                .map(str::to_string)
                .collect(),
        )
    } else {
        (head, Vec::new())
    };
    if category.is_empty() || category.chars().any(|ch| ch.is_whitespace() || matches!(ch, '[' | ']' | ':')) {
        return None;
    }
    Some(ChangelogEntry {
        category: category.to_string(),
        attributes,
        summary: summary.to_string(),
    })
}

fn assert_chinese_summary(summary: &str, max: usize) -> Result<(), String> {
    if summary.contains('\u{fffd}')
        || summary.contains("â€")
        || summary.contains("â–")
        || summary.chars().any(|ch| matches!(ch, '\u{a0}'..='\u{bf}'))
    {
        return Err(format!(
            "::error::CHANGELOG entry summary contains broken text: {summary}. Re-type the characters instead of pasting converted text."
        ));
    }
    if summary.trim().chars().count() > max {
        return Err(format!("::error::CHANGELOG summary must not exceed {max} characters."));
    }
    if !contains_han(summary) {
        return Err(format!(
            "::error::CHANGELOG entry summary must be Chinese text: {summary}. English identifiers may stay inside the sentence."
        ));
    }
    Ok(())
}

fn assert_fixed_headings(content: &str, policy: &ReleasePolicy) -> Result<(), String> {
    let lines: Vec<&str> = content.lines().collect();
    let heading_count = lines.iter().filter(|line| line.starts_with("# ")).count();
    let unreleased_count = lines
        .iter()
        .filter(|line| **line == policy.unreleased_heading)
        .count();
    if lines.first().copied() != Some(policy.changelog_heading.as_str())
        || heading_count != 1
        || unreleased_count != 1
    {
        return Err(format!(
            "::error::CHANGELOG fixed headings must remain '{}' and '{}'.",
            policy.changelog_heading, policy.unreleased_heading
        ));
    }
    Ok(())
}

fn normalize_lines(content: &str) -> Vec<String> {
    content.replace("\r\n", "\n").split('\n').map(str::to_string).collect()
}

fn unreleased_bounds(lines: &[String], heading: &str) -> Option<(usize, usize)> {
    let start = lines.iter().position(|line| line == heading)?;
    let end = lines
        .iter()
        .enumerate()
        .find(|(index, line)| *index > start && line.starts_with("## "))
        .map(|(index, _)| index)
        .unwrap_or(lines.len());
    Some((start, end))
}

fn published_section(content: &str, heading: &str) -> Result<String, String> {
    let lines = normalize_lines(content);
    let (_, end) = unreleased_bounds(&lines, heading)
        .ok_or("::error::CHANGELOG.md must contain ## [Unreleased].".to_string())?;
    Ok(lines[end..].join("\n").trim_end().to_string())
}

fn section_text(content: &str, heading: &str) -> Result<String, String> {
    let lines = normalize_lines(content);
    let (start, end) = unreleased_bounds(&lines, heading)
        .ok_or("::error::CHANGELOG.md must contain ## [Unreleased].".to_string())?;
    Ok(lines[start + 1..end].join("\n").trim().to_string())
}

fn added_entries(base: &str, head: &str, heading: &str) -> Result<Vec<String>, String> {
    if published_section(base, heading)? != published_section(head, heading)? {
        return Err("::error::A normal PR must not modify released CHANGELOG sections.".to_string());
    }
    let previous: Vec<String> = section_text(base, heading)?
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect();
    let current: Vec<String> = section_text(head, heading)?
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect();
    let mut additions = Vec::new();
    let mut next_previous = 0usize;
    for line in current {
        if next_previous < previous.len() && line == previous[next_previous] {
            next_previous += 1;
        } else if previous.contains(&line) {
            return Err("::error::A CHANGELOG entry was moved or duplicated.".to_string());
        } else {
            additions.push(line);
        }
    }
    if next_previous != previous.len() {
        return Err("::error::Existing [Unreleased] entries must not be removed or edited.".to_string());
    }
    if additions.iter().collect::<BTreeSet<_>>().len() != additions.len() {
        return Err("::error::Duplicate new CHANGELOG entries are not allowed.".to_string());
    }
    if additions.is_empty() {
        return Err("::error::CHANGELOG.md must add an entry matching PR type.".to_string());
    }
    Ok(additions)
}

fn git(root: &Path, args: &[&str]) -> Result<String, String> {
    let output = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .map_err(|_| "git command failed.".to_string())?;
    if !output.status.success() {
        return Err("git command failed.".to_string());
    }
    String::from_utf8(output.stdout).map_err(|_| "git output is not UTF-8.".to_string())
}

fn term_match(text: &str, terms: &[String]) -> Option<String> {
    text.split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '_')
        .find(|word| {
            let lowered = word.to_ascii_lowercase();
            terms.iter().any(|term| lowered == term.to_ascii_lowercase())
        })
        .map(str::to_string)
}

fn attribution_line(text: &str, prefixes: &[String]) -> Option<String> {
    text.lines()
        .map(str::trim)
        .find(|line| {
            let lowered = line.to_ascii_lowercase();
            prefixes.iter().any(|prefix| lowered.starts_with(&prefix.to_ascii_lowercase()))
        })
        .map(str::to_string)
}

fn trailer_violations(message: &str, keys: &[String], terms: &[String]) -> Vec<String> {
    let mut found = Vec::new();
    for line in message.lines() {
        let trimmed = line.trim();
        let Some((key, value)) = trimmed.split_once(':') else {
            continue;
        };
        if !keys.iter().any(|item| item.eq_ignore_ascii_case(key)) {
            continue;
        }
        if let Some(name) = term_match(value.trim(), terms) {
            found.push(format!("trailer {key} names an AI agent or model: {name}"));
        }
    }
    found
}

pub fn assert_attribution_free(
    title: &str,
    base: &str,
    head: &str,
    root: &Path,
    policy: &AttributionPolicy,
    is_authorized_transfer: bool,
) -> Result<(), String> {
    let mut problems = Vec::new();
    if let Some(line) = attribution_line(title, &policy.blocked_line_prefixes) {
        problems.push(format!("PR title is an attribution line: {line}"));
    }
    let log = git(
        root,
        &[
            "log",
            "--no-merges",
            "--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e",
            &format!("{base}..{head}"),
        ],
    )?;
    let identity_terms: Vec<String> = policy
        .blocked_terms
        .iter()
        .chain(policy.identity_only_terms.iter())
        .cloned()
        .collect();
    for record in log.split('\u{1e}') {
        let fields: Vec<&str> = record.split('\u{1f}').collect();
        let sha = fields.first().copied().unwrap_or("").trim();
        if sha.is_empty() {
            continue;
        }
        let short = &sha[..sha.len().min(7)];
        let message = fields.get(5).copied().unwrap_or("");
        if is_authorized_transfer {
            let body = message.split_once('\n').map(|(_, value)| value.trim()).unwrap_or("");
            if !body.is_empty() && !contains_han(body) {
                problems.push(format!("commit {short} body must contain Chinese text"));
            }
        } else if let Err(error) = validate_commit_message(message) {
            problems.push(format!("commit {short}: {error}"));
        }
        let identity = fields[1..5].join("\n");
        if let Some(name) = term_match(&identity, &identity_terms) {
            problems.push(format!(
                "commit {short} author or committer names an AI agent or model: {name}"
            ));
        }
        for problem in trailer_violations(message, &policy.blocked_trailer_keys, &policy.blocked_terms) {
            problems.push(format!("commit {short} {problem}"));
        }
        if let Some(line) = attribution_line(message, &policy.blocked_line_prefixes) {
            problems.push(format!("commit {short} has an attribution line: {line}"));
        }
    }
    if !problems.is_empty() {
        let preview = problems.iter().take(10).cloned().collect::<Vec<_>>().join("; ");
        return Err(format!(
            "::error::Commit hygiene check failed: {preview}. Correct the listed commit messages or identities on the task branch through the authorized workflow; do not rewrite protected history."
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ReleaseHeading {
    version: String,
    url: String,
    date: String,
}

fn release_heading_of(line: &str) -> Option<ReleaseHeading> {
    let rest = line.strip_prefix("## [")?;
    let (version, rest) = rest.split_once("](")?;
    let (url, rest) = rest.split_once(") - ")?;
    if version.is_empty() || !url.starts_with("https://") || url.contains(' ') || rest.len() != 10 {
        return None;
    }
    Some(ReleaseHeading {
        version: version.to_string(),
        url: url.to_string(),
        date: rest.to_string(),
    })
}

fn render_release(entries: &[ChangelogEntry], heading: &ReleaseHeading, categories: &[String]) -> Vec<String> {
    let mut lines = vec![format!("## [{}]({}) - {}", heading.version, heading.url, heading.date)];
    for category in categories {
        let items: Vec<&ChangelogEntry> = entries.iter().filter(|entry| entry.category == *category).collect();
        if items.is_empty() {
            continue;
        }
        lines.extend(["".to_string(), format!("### {category}"), "".to_string()]);
        for item in items {
            let attributes = if item.attributes.is_empty() {
                String::new()
            } else {
                format!(" [{}]", item.attributes.join(", "))
            };
            lines.push(format!("-{attributes} {}", item.summary));
        }
    }
    lines
}

fn parse_entries_text(text: &str, categories: &[String], source: &str) -> Result<Vec<ChangelogEntry>, String> {
    let mut entries = Vec::new();
    for line in text.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let entry = parse_entry(line)
            .ok_or_else(|| format!("::error::{source} holds a line that is not an entry: {line}"))?;
        if !categories.contains(&entry.category) {
            return Err(format!("::error::{source} uses unknown category: {}.", entry.category));
        }
        entries.push(entry);
    }
    Ok(entries)
}

fn beta_entries(content: &str, version: &str, categories: &[String]) -> Vec<ChangelogEntry> {
    if version.contains('-') {
        return Vec::new();
    }
    let mut sections: Vec<Vec<String>> = Vec::new();
    let mut current: Option<Vec<String>> = None;
    for line in content.lines() {
        if let Some(heading) = release_heading_of(line) {
            current = if heading.version.starts_with(&format!("{version}-beta.")) {
                Some(Vec::new())
            } else {
                None
            };
            if let Some(section) = &current {
                sections.push(section.clone());
            }
        } else if line.starts_with("## ") {
            current = None;
        } else if let Some(section) = &mut current {
            section.push(line.to_string());
        }
    }
    let mut entries = Vec::new();
    for section in sections.iter().rev() {
        let mut category = String::new();
        for line in section {
            if let Some(group) = line.strip_prefix("### ") {
                category = group.to_string();
                continue;
            }
            let Some(item) = line.strip_prefix('-') else {
                continue;
            };
            let (attributes, summary) = if let Some(rest) = item.strip_prefix(" [") {
                let (attrs, summary) = rest.split_once("] ").unwrap_or(("", ""));
                (
                    attrs
                        .split(',')
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .map(str::to_string)
                        .collect(),
                    summary.to_string(),
                )
            } else {
                (Vec::new(), item.trim_start().to_string())
            };
            if categories.contains(&category) && !summary.is_empty() {
                entries.push(ChangelogEntry {
                    category: category.clone(),
                    attributes,
                    summary,
                });
            }
        }
    }
    entries
}

fn promote_unreleased(content: &str, heading: &ReleaseHeading, categories: &[String]) -> Result<String, String> {
    let lines = normalize_lines(content);
    let start = lines
        .iter()
        .position(|line| line == "## [Unreleased]")
        .ok_or("::error::CHANGELOG must contain ## [Unreleased].".to_string())?;
    let end = lines
        .iter()
        .enumerate()
        .find(|(index, line)| *index > start && line.starts_with("## "))
        .map(|(index, _)| index)
        .unwrap_or(lines.len());
    let mut entries = beta_entries(content, &heading.version, categories);
    entries.extend(parse_entries_text(
        &lines[start + 1..end].join("\n"),
        categories,
        "[Unreleased]",
    )?);
    if entries.is_empty() {
        return Err("::error::No CHANGELOG entries to release.".to_string());
    }
    let mut result: Vec<String> = lines[..start + 1].to_vec();
    result.push(String::new());
    result.extend(render_release(&entries, heading, categories));
    result.push(String::new());
    result.extend_from_slice(&lines[end..]);
    Ok(result.join("\n"))
}

fn entries_of_section(body: &str, categories: &[String]) -> Result<Vec<ChangelogEntry>, String> {
    let mut entries = Vec::new();
    let mut category = String::new();
    for line in body.lines() {
        if line.trim().is_empty() {
            continue;
        }
        if let Some(group) = line.strip_prefix("### ") {
            category = group.to_string();
            if !categories.contains(&category) {
                return Err(format!("::error::Release section uses unknown category: {category}."));
            }
            continue;
        }
        let Some(item) = line.strip_prefix('-') else {
            return Err(format!("::error::Release section holds a line that is not an entry: {line}"));
        };
        if category.is_empty() || !categories.contains(&category) {
            return Err(format!("::error::Release section holds a line that is not an entry: {line}"));
        }
        let (attributes, summary) = if let Some(rest) = item.strip_prefix(" [") {
            let (attrs, summary) = rest.split_once("] ").unwrap_or(("", ""));
            (
                attrs
                    .split(',')
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string)
                    .collect(),
                summary.to_string(),
            )
        } else {
            (Vec::new(), item.trim_start().to_string())
        };
        entries.push(ChangelogEntry {
            category: category.clone(),
            attributes,
            summary,
        });
    }
    Ok(entries)
}

fn release_section_body(content: &str, url: &str) -> Result<String, String> {
    let lines = normalize_lines(content);
    let start = lines
        .iter()
        .position(|line| release_heading_of(line).map(|heading| heading.url == url).unwrap_or(false))
        .ok_or_else(|| format!("::error::CHANGELOG has no section for {url}."))?;
    let end = lines
        .iter()
        .enumerate()
        .find(|(index, line)| *index > start && line.starts_with("## "))
        .map(|(index, _)| index)
        .unwrap_or(lines.len());
    Ok(lines[start + 1..end].join("\n").trim().to_string())
}

fn promote_entries(
    content: &str,
    heading: &ReleaseHeading,
    entries: &[ChangelogEntry],
    categories: &[String],
) -> Result<String, String> {
    let lines = normalize_lines(content);
    let start = lines
        .iter()
        .position(|line| line == "## [Unreleased]")
        .ok_or("::error::CHANGELOG must contain ## [Unreleased].".to_string())?;
    let end = lines
        .iter()
        .enumerate()
        .find(|(index, line)| *index > start && line.starts_with("## "))
        .map(|(index, _)| index)
        .unwrap_or(lines.len());
    if entries.is_empty() {
        return Err("::error::No CHANGELOG entries to release.".to_string());
    }
    let mut before = lines[..end].to_vec();
    while before.len() > start + 1 && before.last() == Some(&String::new()) {
        before.pop();
    }
    let mut result = before;
    result.push(String::new());
    result.extend(render_release(entries, heading, categories));
    result.push(String::new());
    result.extend_from_slice(&lines[end..]);
    Ok(result.join("\n"))
}

fn added_release_heading(base: &str, head: &str) -> Result<ReleaseHeading, String> {
    let base_lines: BTreeSet<String> = normalize_lines(base).into_iter().collect();
    let added: Vec<ReleaseHeading> = normalize_lines(head)
        .into_iter()
        .filter(|line| !base_lines.contains(line))
        .filter_map(|line| release_heading_of(&line))
        .collect();
    if added.len() != 1 {
        return Err(format!(
            "::error::A release pull request must add exactly one version section; found {}.",
            added.len()
        ));
    }
    Ok(added[0].clone())
}

fn assert_release_change(base: &str, head: &str, categories: &[String]) -> Result<ReleaseHeading, String> {
    let heading = added_release_heading(base, head)?;
    let expected = promote_unreleased(base, &heading, categories)?;
    if head.trim_end() != expected.trim_end() {
        return Err("::error::The release change does not match the base [Unreleased] entries.".to_string());
    }
    Ok(heading)
}

fn assert_scoped_release_change(base: &str, head: &str, categories: &[String]) -> Result<ReleaseHeading, String> {
    let heading = added_release_heading(base, head)?;
    let entries = entries_of_section(&release_section_body(head, &heading.url)?, categories)?;
    for entry in &entries {
        assert_chinese_summary(&entry.summary, 140)?;
    }
    let expected = promote_entries(base, &heading, &entries, categories)?;
    if head.trim_end() != expected.trim_end() {
        return Err("::error::The scoped release change does not match the entries of its own section.".to_string());
    }
    Ok(heading)
}

fn assert_release_pull_request(
    release: &ReleasePolicy,
    root: &Path,
    base: &str,
    _head: &str,
    changed_paths: &[String],
) -> Result<(), String> {
    if changed_paths.iter().any(|path| path != &release.changelog_file) {
        return Err("::error::A release PR may modify only CHANGELOG.md.".to_string());
    }
    let base_changelog = git(root, &["show", &format!("{base}:{}", release.changelog_file)])?;
    let head_changelog = fs::read_to_string(root.join(&release.changelog_file))
        .map_err(|_| "::error::CHANGELOG.md is unavailable.".to_string())?;
    assert_fixed_headings(&base_changelog, release)?;
    assert_fixed_headings(&head_changelog, release)?;
    if section_text(&base_changelog, &release.unreleased_heading)?
        == section_text(&head_changelog, &release.unreleased_heading)?
    {
        assert_scoped_release_change(&base_changelog, &head_changelog, &release.changelog_categories)?;
    } else {
        assert_release_change(&base_changelog, &head_changelog, &release.changelog_categories)?;
    }
    Ok(())
}

fn is_single_workflow_transfer(
    is_authorized_transfer: bool,
    change_type: &str,
    is_breaking: bool,
    paths: &[String],
) -> bool {
    is_authorized_transfer
        && change_type == "chore"
        && !is_breaking
        && paths.len() == 1
        && paths[0] == ".github/workflows/notify-action-worker.yml"
}

fn assert_english_summary(summary: &str) -> Result<(), String> {
    if !summary.bytes().all(|byte| (0x20..=0x7e).contains(&byte))
        || !summary.bytes().any(|byte| byte.is_ascii_alphabetic())
    {
        return Err(
            "::error::PR title summary must use English ASCII text without emoji or other scripts."
                .to_string(),
        );
    }
    Ok(())
}

fn allowed_categories(policy: &ReleasePolicy, change_type: &str) -> Vec<String> {
    policy
        .changelog_category_types
        .get(change_type)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// Mirrors the recorded TypeScript `validateChange` implementation.
pub fn validate_change(
    title: &str,
    base: &str,
    head: &str,
    root: &Path,
    policy_dir: &Path,
    is_authorized_transfer: bool,
    shared_paths: Option<&[String]>,
) -> Result<ChangeRecord, String> {
    let release = load_release_policy(&policy_dir.join("release.json"))?;
    let attribution = load_attribution_policy(&policy_dir.join("attribution.json"))?;
    assert_attribution_free(title, base, head, root, &attribution, is_authorized_transfer)?;

    let parsed = parse_title(title).map_err(|_| {
        let types = release.change_types.join(", ");
        format!(
            "::error::PR title must use type(scope)!: summary format, for example 'fix(deploy): retry the health check'. Allowed types: {types}. Edit the pull request title."
        )
    })?;
    assert_english_summary(&parsed.summary)?;
    let change_type = parsed.change_type;
    if !release.change_types.contains(&change_type) {
        return Err(format!("::error::Unsupported change type: {change_type}."));
    }

    let changed_paths: Vec<String> = match shared_paths {
        Some(paths) => paths.to_vec(),
        None => git(
            root,
            &["diff", "--name-only", "--diff-filter=ACMRD", base, head],
        )?
        .lines()
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect(),
    };

    if change_type == "chore" && parsed.scope == "release" {
        assert_release_pull_request(&release, root, base, head, &changed_paths)?;
        return Ok(ChangeRecord {
            schema_version: "1".to_string(),
            change_type,
            scope: Some("release".to_string()),
            attributes: Vec::new(),
            summary: parsed.summary,
            changelog_required: false,
            changelog_changed: true,
        });
    }

    let legacy_changed = git(
        root,
        &["diff", "--name-only", "--diff-filter=ACMR", base, head, "--", "changelog.d/"],
    )?;
    if !legacy_changed.trim().is_empty() {
        return Err("::error::changelog.d is retired. Write Chinese entries in CHANGELOG.md.".to_string());
    }

    let changelog_required = (parsed.is_breaking || release.changelog_required_types.contains(&change_type))
        && !is_single_workflow_transfer(
            is_authorized_transfer,
            &change_type,
            parsed.is_breaking,
            &changed_paths,
        );
    if changelog_required && !changed_paths.iter().any(|path| path == &release.changelog_file) {
        return Err(format!(
            "::error::Change type {change_type} must update CHANGELOG.md [Unreleased]."
        ));
    }

    let mut entries = Vec::new();
    if changed_paths.iter().any(|path| path == &release.changelog_file) {
        let base_changelog = {
            let existing = git(root, &["ls-tree", "--name-only", base, "--", &release.changelog_file])?;
            if existing.trim() == release.changelog_file {
                git(root, &["show", &format!("{base}:{}", release.changelog_file)])?
            } else {
                let added = git(
                    root,
                    &[
                        "diff",
                        "--name-only",
                        "--diff-filter=A",
                        base,
                        head,
                        "--",
                        &release.changelog_file,
                    ],
                )?;
                if added.trim() != release.changelog_file {
                    return Err(
                        "::error::CHANGELOG.md must be an added file or exist on the base branch.".to_string(),
                    );
                }
                "# 更新日志\n\n## [Unreleased]\n".to_string()
            }
        };
        let head_changelog = fs::read_to_string(root.join(&release.changelog_file))
            .map_err(|_| "::error::CHANGELOG.md is unavailable.".to_string())?;
        assert_fixed_headings(&base_changelog, &release)?;
        assert_fixed_headings(&head_changelog, &release)?;
        entries = added_entries(&base_changelog, &head_changelog, &release.unreleased_heading)?;
    }

    let category_types = allowed_categories(&release, &change_type);
    let mut has_matching = false;
    for line in &entries {
        let entry = parse_entry(line).ok_or_else(|| {
            format!("::error::Invalid CHANGELOG entry: {line}. Expected '- 修复: 中文摘要'.")
        })?;
        assert_chinese_summary(&entry.summary, release.summary_max_characters)?;
        if !release.changelog_categories.contains(&entry.category) {
            return Err(format!("::error::Unknown CHANGELOG category: {}.", entry.category));
        }
        if entry
            .attributes
            .iter()
            .any(|attribute| !release.change_attributes.contains(attribute))
        {
            return Err(format!(
                "::error::Unsupported CHANGELOG attributes: {}.",
                entry.attributes.join(", ")
            ));
        }
        if category_types.contains(&entry.category) {
            has_matching = true;
            if parsed.is_breaking && !entry.attributes.iter().any(|attribute| attribute == "breaking") {
                return Err("::error::A breaking CHANGELOG entry must carry breaking.".to_string());
            }
        }
    }
    if changelog_required && !has_matching {
        return Err(format!(
            "::error::CHANGELOG.md must add an entry matching PR type '{change_type}'."
        ));
    }

    Ok(ChangeRecord {
        schema_version: "1".to_string(),
        change_type,
        scope: if parsed.scope.is_empty() {
            None
        } else {
            Some(parsed.scope)
        },
        attributes: if parsed.is_breaking {
            vec!["breaking".to_string()]
        } else {
            Vec::new()
        },
        summary: parsed.summary,
        changelog_required,
        changelog_changed: !entries.is_empty(),
    })
}

const DOWNSTREAM_AGENT_GUIDE: &str = "# 智能体指南\n请先阅读中央规范：https://github.com/fongap-labs/action-worker/blob/main/docs/AGENT_POLICY.md\n再阅读本仓库 AGENT_CONTEXT.md；冲突以中央规范为准。保护分支走 PR；接口、注释及日志用英文，维护文档用简体中文；验证后如实报告，禁止泄露凭据。\n";

fn common_agent_rules(guide: &str) -> Result<String, String> {
    let normalized = guide.replace("\r\n", "\n");
    let common = normalized.find("## 通用规则\n");
    let branch = normalized.find("## 分支规则\n");
    let repository = normalized.find("## 仓库规则\n");
    let (Some(common), Some(branch), Some(repository)) = (common, branch, repository) else {
        return Err("Central agent guide sections are invalid.".to_string());
    };
    if branch <= common
        || repository <= branch
        || normalized[common + 11..].contains("## 通用规则\n")
        || normalized[branch + 11..].contains("## 分支规则\n")
    {
        return Err("Central agent guide sections are invalid.".to_string());
    }
    let rules = normalized[common + 11..branch].trim();
    if rules.is_empty() {
        return Err("Central common agent rules are empty.".to_string());
    }
    Ok(rules.to_string())
}

fn validate_central_rules(guide: &str) -> Result<(), String> {
    let normalized = guide.replace("\r\n", "\n");
    let branch = normalized.find("## 分支规则\n");
    let repository = normalized.find("## 仓库规则\n");
    let (Some(branch), Some(repository)) = (branch, repository) else {
        return Err("Central branch rules are invalid.".to_string());
    };
    if repository <= branch || normalized[branch + 11..repository].trim().is_empty() {
        return Err("Central branch rules are empty.".to_string());
    }
    common_agent_rules(guide)?;
    Ok(())
}

/// Mirrors `validateAgentGuideChange` for the downstream CLI path.
pub fn validate_agent_guide_change(
    repository: &str,
    base: &str,
    head: &str,
    root: &Path,
    central_guide: &str,
) -> Result<(), String> {
    if repository == "fongap-labs/action-worker" {
        return Ok(());
    }
    if !repository.starts_with("fongap-labs/")
        || repository.len() <= 12
        || !repository[12..]
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
    {
        return Err("Invalid agent guide change identity.".to_string());
    }
    let changed = git(
        root,
        &[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--name-only",
            base,
            head,
            "--",
            "AGENTS.md",
        ],
    )?;
    if changed.is_empty() {
        return Ok(());
    }
    let entry = git(root, &["ls-tree", head, "--", "AGENTS.md"])?;
    if !entry.starts_with("100644 blob ") || !entry.trim_end().ends_with("\tAGENTS.md") {
        return Err("AGENTS.md must remain a regular tracked file.".to_string());
    }
    let guide = git(root, &["show", &format!("{head}:AGENTS.md")])?;
    validate_central_rules(central_guide)?;
    if guide.chars().count() > 300 || guide != DOWNSTREAM_AGENT_GUIDE {
        return Err("AGENTS.md must be the compact centrally generated entrypoint.".to_string());
    }
    let context_entry = git(root, &["ls-tree", head, "--", "AGENT_CONTEXT.md"])?;
    if !context_entry.starts_with("100644 blob ") || !context_entry.trim_end().ends_with("\tAGENT_CONTEXT.md") {
        return Err("AGENT_CONTEXT.md must preserve repository-specific rules.".to_string());
    }
    let context = git(root, &["show", &format!("{head}:AGENT_CONTEXT.md")])?;
    if context.trim().is_empty() {
        return Err("AGENT_CONTEXT.md cannot be empty.".to_string());
    }
    Ok(())
}

pub fn validate_pr_body_gate(body: &str) -> Result<(), String> {
    validate_pr_body(body)
}

pub fn validate_commit_gate(message: &str) -> Result<(), String> {
    validate_commit_message(message)
}

pub fn change_record_json(record: &ChangeRecord) -> String {
    serde_json::to_string(record).unwrap_or_else(|_| json!({}).to_string())
}
