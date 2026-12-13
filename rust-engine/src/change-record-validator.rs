//! Pure Rust implementation of the change-record validators.
//!
//! The TypeScript `scripts/validate-change-record.ts` remains the authority
//! until production call sites are switched to this engine. The recorded
//! corpus proves this module emits the same verdicts and messages.

pub fn contains_han(text: &str) -> bool {
    text.chars().any(|ch| {
        matches!(ch as u32, 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF)
    })
}

pub struct ParsedTitle {
    pub change_type: String,
    pub scope: String,
    pub is_breaking: bool,
    pub summary: String,
}

fn printable_ascii(text: &str) -> bool {
    !text.is_empty() && text.chars().all(|ch| ('\u{20}'..='\u{7e}').contains(&ch))
}

fn valid_scope(scope: &str) -> bool {
    !scope.is_empty()
        && scope
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '/' | '-'))
}

/// Mirrors the title rule in `validateCommitMessage`:
/// `^(feat|fix|chore)(?:\([A-Za-z0-9._/-]+\))?!?:\s+(.+)$` plus the printable
/// ASCII requirement on the whole title.
pub fn parse_title(title: &str) -> Result<ParsedTitle, String> {
    let invalid = "Commit title must use feat/fix/chore and an English summary.";
    let normalized = title.trim();
    if !printable_ascii(normalized) {
        return Err(invalid.to_string());
    }
    let change_type = ["feat", "fix", "chore"]
        .iter()
        .find(|kind| normalized.starts_with(**kind))
        .ok_or(invalid)?;
    let rest = &normalized[change_type.len()..];
    let (rest, scope) = if let Some(inner) = rest.strip_prefix('(') {
        let (scope, after) = inner.split_once(')').ok_or(invalid)?;
        if !valid_scope(scope) {
            return Err(invalid.to_string());
        }
        (after, scope)
    } else {
        (rest, "")
    };
    let is_breaking = rest.starts_with('!');
    let rest = if is_breaking { &rest[1..] } else { rest };
    let after_colon = rest.strip_prefix(':').ok_or(invalid)?;
    if !after_colon.starts_with(' ') {
        return Err(invalid.to_string());
    }
    let summary = after_colon.trim_start_matches(' ');
    if summary.is_empty() || !summary.chars().any(|ch| ch.is_ascii_alphabetic()) {
        return Err(invalid.to_string());
    }
    Ok(ParsedTitle {
        change_type: (*change_type).to_string(),
        scope: scope.to_string(),
        is_breaking,
        summary: summary.to_string(),
    })
}

/// A trailer line has the shape `Key: value` where the key is ASCII letters or
/// hyphens and a whitespace character follows the colon. These lines are
/// excluded from the Chinese-prose requirement.
fn is_trailer(line: &str) -> bool {
    let Some(colon) = line.find(':') else {
        return false;
    };
    let key = &line[..colon];
    if key.is_empty()
        || !key
            .chars()
            .all(|ch| ch.is_ascii_alphabetic() || ch == '-')
    {
        return false;
    }
    line[colon + 1..]
        .chars()
        .next()
        .map(char::is_whitespace)
        .unwrap_or(false)
}

pub fn validate_commit_message(message: &str) -> Result<(), String> {
    let normalized = message.replace("\r\n", "\n");
    let trimmed = normalized.trim_end();
    let mut lines = trimmed.split('\n');
    let title = lines.next().unwrap_or("");
    let separator = lines.next();
    let prose = lines
        .filter(|line| !is_trailer(line.trim()))
        .collect::<Vec<&str>>()
        .join("\n");
    parse_title(title)?;
    if separator != Some("") || !contains_han(&prose) {
        return Err("Commit requires a blank line and a Chinese explanatory body.".to_string());
    }
    Ok(())
}

fn find_byte(bytes: &[u8], needle: u8, from: usize) -> Option<usize> {
    bytes[from..].iter().position(|byte| *byte == needle).map(|at| from + at)
}

fn push_char(output: &mut String, text: &str, index: usize) -> usize {
    let ch = text[index..].chars().next().expect("char at index");
    output.push(ch);
    index + ch.len_utf8()
}

/// Removes `![label](target)` expressions.
fn remove_images(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut output = String::new();
    let mut index = 0;
    while index < bytes.len() {
        if index + 1 < bytes.len() && bytes[index] == b'!' && bytes[index + 1] == b'[' {
            if let Some(close_label) = find_byte(bytes, b']', index + 2) {
                if close_label + 1 < bytes.len() && bytes[close_label + 1] == b'(' {
                    if let Some(close_target) = find_byte(bytes, b')', close_label + 2) {
                        output.push(' ');
                        index = close_target + 1;
                        continue;
                    }
                }
            }
        }
        index = push_char(&mut output, text, index);
    }
    output
}

/// Replaces `[label](target)` with `label`.
fn unwrap_links(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut output = String::new();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'[' {
            if let Some(close_label) = find_byte(bytes, b']', index + 1) {
                if close_label > index + 1
                    && close_label + 1 < bytes.len()
                    && bytes[close_label + 1] == b'('
                {
                    if let Some(close_target) = find_byte(bytes, b')', close_label + 2) {
                        output.push_str(&text[index + 1..close_label]);
                        index = close_target + 1;
                        continue;
                    }
                }
            }
        }
        index = push_char(&mut output, text, index);
    }
    output
}

/// Replaces `` `code` `` with a space.
fn remove_backticks(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut output = String::new();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'`' {
            if let Some(close) = find_byte(bytes, b'`', index + 1) {
                output.push(' ');
                index = close + 1;
                continue;
            }
        }
        index = push_char(&mut output, text, index);
    }
    output
}

/// Replaces `http://...` / `https://...` (up to whitespace) with a space.
fn remove_urls(text: &str) -> String {
    let mut output = String::new();
    let mut index = 0;
    while index < text.len() {
        let rest = &text[index..];
        let scheme = if rest.starts_with("https://") {
            Some(8)
        } else if rest.starts_with("http://") {
            Some(7)
        } else {
            None
        };
        if let Some(offset) = scheme {
            let bytes = text.as_bytes();
            let mut end = index + offset;
            while end < bytes.len() && !bytes[end].is_ascii_whitespace() {
                end += 1;
            }
            output.push(' ');
            index = end;
            continue;
        }
        index = push_char(&mut output, text, index);
    }
    output
}

/// Replaces `<tag>` (with at least one inner character) with a space.
fn remove_html(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut output = String::new();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'<' {
            if let Some(close) = find_byte(bytes, b'>', index + 1) {
                if close > index + 1 {
                    output.push(' ');
                    index = close + 1;
                    continue;
                }
            }
        }
        index = push_char(&mut output, text, index);
    }
    output
}

fn strip_prefix_chars(value: &str, count: usize, predicate: impl Fn(u8) -> bool) -> Option<String> {
    let bytes = value.as_bytes();
    if bytes.len() <= count || !bytes[..count].iter().all(|byte| predicate(*byte)) {
        return None;
    }
    let mut cursor = count;
    while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
        cursor += 1;
    }
    if cursor == count {
        return None;
    }
    Some(value[cursor..].to_string())
}

fn strip_markup(line: &str) -> String {
    let value = remove_images(line);
    let value = unwrap_links(&value);
    let value = remove_backticks(&value);
    let value = remove_urls(&value);
    let value = remove_html(&value);

    let mut value = value;
    // ^#{1,6}\s+
    for count in (1..=6).rev() {
        if let Some(next) = strip_prefix_chars(&value, count, |byte| byte == b'#') {
            value = next;
            break;
        }
    }
    // ^[-*+]\s+
    if let Some(next) = strip_prefix_chars(&value, 1, |byte| matches!(byte, b'-' | b'*' | b'+')) {
        value = next;
    }
    // ^\d+[.)]\s+
    {
        let bytes = value.as_bytes();
        let mut digits = 0;
        while digits < bytes.len() && bytes[digits].is_ascii_digit() {
            digits += 1;
        }
        if digits > 0
            && digits + 1 < bytes.len()
            && matches!(bytes[digits], b'.' | b')')
            && bytes[digits + 1].is_ascii_whitespace()
        {
            let mut cursor = digits + 1;
            while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                cursor += 1;
            }
            value = value[cursor..].to_string();
        }
    }
    // ^>\s* (zero whitespace allowed)
    if let Some(rest) = value.strip_prefix('>') {
        value = rest.trim_start().to_string();
    }
    value.trim().to_string()
}

fn remove_comments(text: &str) -> String {
    let mut output = String::new();
    let mut rest = text;
    while let Some(start) = rest.find("<!--") {
        output.push_str(&rest[..start]);
        rest = &rest[start + 4..];
        let Some(end) = rest.find("-->") else {
            output.push_str("<!--");
            output.push_str(rest);
            return output;
        };
        output.push(' ');
        rest = &rest[end + 3..];
    }
    output.push_str(rest);
    output
}

pub fn validate_pr_body(body: &str) -> Result<(), String> {
    let normalized = body.replace("\r\n", "\n");
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return Err(
            "::error::PR description must not be empty; write the explanation in Chinese."
                .to_string(),
        );
    }
    let visible = remove_comments(trimmed);
    let mut is_in_fence = false;
    let mut has_chinese = false;
    let mut violations = Vec::new();
    for (index, line) in visible.split('\n').enumerate() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            is_in_fence = !is_in_fence;
            continue;
        }
        if is_in_fence || trimmed.is_empty() {
            continue;
        }
        let prose = strip_markup(trimmed);
        if prose.is_empty() {
            continue;
        }
        if contains_han(&prose) {
            has_chinese = true;
        } else if prose.chars().any(char::is_alphabetic) {
            violations.push(index + 1);
        }
    }
    if is_in_fence {
        return Err("::error::PR description contains an unclosed code fence.".to_string());
    }
    if !has_chinese || !violations.is_empty() {
        let locations = if violations.is_empty() {
            String::new()
        } else {
            format!(
                " non-Chinese explanatory lines: {}.",
                violations
                    .iter()
                    .map(usize::to_string)
                    .collect::<Vec<String>>()
                    .join(", ")
            )
        };
        return Err(format!(
            "::error::PR description must be written in Chinese.{locations}"
        ));
    }
    Ok(())
}

fn changelog_lines(content: &str) -> Vec<String> {
    content.replace("\r\n", "\n").split('\n').map(str::to_string).collect()
}

fn unreleased_bounds(content: &str) -> Result<(Vec<String>, usize, usize), String> {
    let lines = changelog_lines(content);
    let start = lines
        .iter()
        .position(|line| line == "## [Unreleased]")
        .ok_or("::error::CHANGELOG.md must contain ## [Unreleased].")?;
    let end = lines
        .iter()
        .enumerate()
        .find(|(index, line)| *index > start && line.starts_with("## "))
        .map(|(index, _)| index)
        .unwrap_or(lines.len());
    Ok((lines, start, end))
}

fn published_sections(content: &str) -> Result<String, String> {
    let (lines, _, end) = unreleased_bounds(content)?;
    Ok(lines[end..].join("\n").trim_end().to_string())
}

fn section_entries(content: &str) -> Result<Vec<String>, String> {
    let (lines, start, end) = unreleased_bounds(content)?;
    Ok(lines[start + 1..end]
        .iter()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .collect())
}

pub fn added_unreleased_entries(base: &str, head: &str) -> Result<Vec<String>, String> {
    if published_sections(base)? != published_sections(head)? {
        return Err(
            "::error::A normal PR must not modify released CHANGELOG sections.".to_string(),
        );
    }
    let previous = section_entries(base)?;
    let current = section_entries(head)?;
    let mut additions = Vec::new();
    let mut next_previous = 0usize;
    for entry in current {
        if next_previous < previous.len() && entry == previous[next_previous] {
            next_previous += 1;
        } else if previous.contains(&entry) {
            return Err("::error::A CHANGELOG entry was moved or duplicated.".to_string());
        } else {
            additions.push(entry);
        }
    }
    if next_previous != previous.len() {
        return Err("::error::Existing [Unreleased] entries must not be removed or edited.".to_string());
    }
    if additions.iter().collect::<std::collections::BTreeSet<_>>().len() != additions.len() {
        return Err("::error::Duplicate new CHANGELOG entries are not allowed.".to_string());
    }
    if additions.is_empty() {
        return Err("::error::CHANGELOG.md must add an entry matching PR type.".to_string());
    }
    Ok(additions)
}
