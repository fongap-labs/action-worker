//! Pure Rust implementation of the engineering-language gate.
//!
//! The TypeScript implementation uses `franc-min` for language detection. No
//! equivalent Rust crate is available, so this module uses an equivalent
//! character/heuristic detector for the engineering cases (English, Simplified
//! Chinese, and other scripts) and proves parity with a recorded TypeScript
//! corpus.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;
use std::process::Command;

use serde_json::Value;
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommentState {
    None,
    Html,
    Hugo,
}

use crate::change_record_validator::contains_han;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocaleRoute {
    pub canonical_path: String,
    pub extension: String,
    pub identity: String,
    pub locale: String,
}

fn clean_sample(value: &str) -> String {
    let mut result = String::new();
    let bytes = value.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if value[index..].starts_with("http://") || value[index..].starts_with("https://") {
            let mut end = index;
            while end < bytes.len() && !bytes[end].is_ascii_whitespace() {
                end += 1;
            }
            result.push(' ');
            index = end;
            continue;
        }
        let ch = value[index..].chars().next().expect("char");
        if ch.is_alphabetic() || ch.is_numeric() || ch.is_whitespace() {
            result.push(ch);
        } else {
            result.push(' ');
        }
        index += ch.len_utf8();
    }
    result.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn is_short_ascii_sample(value: &str) -> bool {
    if !value.bytes().all(|byte| (0x20..=0x7e).contains(&byte)) {
        return false;
    }
    let words: Vec<&str> = value
        .split(|ch: char| !ch.is_ascii_alphabetic())
        .filter(|word| word.len() >= 2)
        .collect();
    let letters = value.bytes().filter(|byte| byte.is_ascii_alphabetic()).count();
    words.len() < 8 || letters < 64
}

/// Simplified equivalent of `detectNaturalLanguage` for engineering text.
fn detect_language(value: &str) -> Option<&'static str> {
    let sample = clean_sample(value);
    let letters = sample.chars().filter(|ch| ch.is_alphabetic()).count();
    let words = sample
        .split_whitespace()
        .filter(|word| word.chars().count() >= 2 && word.chars().any(char::is_alphabetic))
        .count();
    let han = sample.chars().filter(|ch| contains_han(&ch.to_string())).count();
    if letters < 24 || (words < 4 && han < 4) {
        return None;
    }
    let kana_or_hangul = sample.chars().any(|ch| {
        matches!(ch as u32, 0x3040..=0x30ff | 0x31f0..=0x31ff | 0xac00..=0xd7af)
    });
    if han >= 4 && han * 100 >= letters * 8 && !kana_or_hangul {
        return Some("cmn");
    }
    if sample.chars().any(|ch| ch.is_alphabetic() && !ch.is_ascii()) {
        return Some("other");
    }
    Some("eng")
}

fn has_non_english_prose(value: &str) -> bool {
    if is_short_ascii_sample(value) {
        return false;
    }
    detect_language(value).map(|lang| lang != "eng").unwrap_or(false)
}

fn quoted_values(line: &str) -> Vec<String> {
    let mut values = Vec::new();
    let bytes = line.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        let quote = bytes[index];
        if matches!(quote, b'"' | b'\'' | b'`') {
            let mut end = index + 1;
            let mut is_escaped = false;
            while end < bytes.len() {
                if is_escaped {
                    is_escaped = false;
                } else if bytes[end] == b'\\' {
                    is_escaped = true;
                } else if bytes[end] == quote {
                    break;
                }
                end += 1;
            }
            if end < bytes.len() {
                values.push(line[index + 1..end].to_string());
                index = end + 1;
                continue;
            }
        }
        index += 1;
    }
    values
}

fn strip_quoted(line: &str) -> String {
    let mut output = String::new();
    let bytes = line.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        let quote = bytes[index];
        if matches!(quote, b'"' | b'\'' | b'`') {
            let mut end = index + 1;
            let mut is_escaped = false;
            while end < bytes.len() {
                if is_escaped {
                    is_escaped = false;
                } else if bytes[end] == b'\\' {
                    is_escaped = true;
                } else if bytes[end] == quote {
                    break;
                }
                end += 1;
            }
            if end < bytes.len() {
                output.push_str(if quote == b'"' { "\"\"" } else { "''" });
                index = end + 1;
                continue;
            }
        }
        let ch = line[index..].chars().next().expect("char");
        output.push(ch);
        index += ch.len_utf8();
    }
    output
}

fn extension(path: &str) -> String {
    path.rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default()
}

fn is_markdown(path: &str) -> bool {
    extension(path) == "md"
}

fn is_content_file(path: &str) -> bool {
    matches!(extension(path).as_str(), "txt" | "csv" | "tsv")
}

fn is_minified(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.contains(".min.js") || name.contains(".min.css")
}

fn is_html_template(path: &str) -> bool {
    matches!(extension(path).as_str(), "html" | "htm")
}

fn is_ui_code(path: &str) -> bool {
    let ext = extension(path);
    let direct = matches!(ext.as_str(), "html" | "htm" | "jsx" | "tsx" | "vue" | "svelte");
    let script = matches!(ext.as_str(), "js" | "ts" | "mjs" | "cjs" | "mts" | "cts");
    let lower = path.to_ascii_lowercase();
    let ui = ["/ui/", "/views/", "/view/", "/components/", "/component/", "/screens/", "/screen/", "/pages/", "/page/", "/frontend/", "/web/", "/desktop/", "/mobile/"]
        .iter()
        .any(|segment| lower.contains(segment));
    let localization_dir = ["/i18n/", "/locale/", "/locales/", "/translation/", "/translations/", "/messages/"]
        .iter()
        .any(|segment| lower.contains(segment));
    if !direct && !(script && (ui || (localization_dir && locale_route(path).is_none()))) {
        return false;
    }
    let blocked = ["/tests/", "/test/", "/__tests__/", "/fixtures/", "/expected/"]
        .iter()
        .any(|segment| lower.contains(segment))
        || lower.contains(".test.")
        || lower.contains(".spec.");
    !blocked
}

fn is_workflow(path: &str) -> bool {
    path.starts_with(".github/workflows/") && (path.ends_with(".yml") || path.ends_with(".yaml"))
}

pub fn locale_route(path: &str) -> Option<LocaleRoute> {
    let parts: Vec<&str> = path.split('/').collect();
    let dir_index = parts.iter().position(|part| {
        let lower = part.to_ascii_lowercase();
        matches!(lower.as_str(), "i18n" | "locale" | "locales" | "translation" | "translations" | "messages")
    })?;
    if dir_index + 1 >= parts.len() {
        return None;
    }
    let file = *parts.last()?;
    if let Some((stem, locale, marker, ext)) = parse_locale_file(file) {
        let locale = locale.replace('_', "-");
        let normalized = match locale.to_ascii_lowercase().as_str() {
            "en" => "en-US",
            "zh" => "zh-CN",
            _ => &locale,
        };
        let prefix = parts[..parts.len() - 1].join("/");
        let identity = format!(
            "{}/{}{{locale}}{marker}.{ext}",
            prefix,
            if stem.is_empty() { String::new() } else { format!("{stem}.") }
        );
        return Some(LocaleRoute {
            canonical_path: path.to_string(),
            extension: ext.to_ascii_lowercase(),
            identity,
            locale: normalized.to_string(),
        });
    }

    let excluded = ["src", "lib", "bin", "test", "tests", "fixtures", "expected"];
    for index in dir_index + 1..parts.len() - 1 {
        let raw = parts[index];
        if !is_locale_tag(raw) || excluded.contains(&raw.to_ascii_lowercase().as_str()) {
            continue;
        }
        let normalized = raw.replace('_', "-");
        let locale = match normalized.to_ascii_lowercase().as_str() {
            "en" => "en-US",
            "zh" => "zh-CN",
            _ => &normalized,
        };
        let mut identity_parts = parts.clone();
        identity_parts[index] = "{locale}";
        return Some(LocaleRoute {
            canonical_path: path.to_string(),
            extension: extension(path),
            identity: identity_parts.join("/"),
            locale: locale.to_string(),
        });
    }
    None
}

fn parse_locale_file(file: &str) -> Option<(String, String, String, String)> {
    let (base, ext) = file.rsplit_once('.')?;
    let ext = ext.to_ascii_lowercase();
    if !matches!(ext.as_str(), "json" | "yaml" | "yml" | "toml" | "js" | "jsx" | "ts" | "tsx" | "mjs" | "cjs" | "po" | "pot" | "properties" | "arb" | "xml" | "strings" | "xcstrings" | "ftl" | "resx" | "ini" | "xlf" | "xliff") {
        return None;
    }
    let mut base = base;
    let mut marker = String::new();
    if let Some(rest) = base.strip_suffix(".i18n") {
        base = rest;
        marker = ".i18n".to_string();
    }
    let parts: Vec<&str> = base.split('.').collect();
    let (stem, locale) = if parts.len() >= 2 {
        let last = parts[parts.len() - 1];
        if is_locale_tag(last) {
            (parts[..parts.len() - 1].join("."), last.to_string())
        } else {
            (String::new(), String::new())
        }
    } else if is_locale_tag(base) {
        (String::new(), base.to_string())
    } else {
        (String::new(), String::new())
    };
    if locale.is_empty() {
        return None;
    }
    Some((stem, locale, marker, ext))
}

fn is_locale_tag(value: &str) -> bool {
    if value.is_empty() || value.len() > 15 {
        return false;
    }
    let main = value.split(['-', '_']).next().unwrap_or("");
    !main.is_empty()
        && main.len() >= 2
        && main.len() <= 3
        && main.bytes().all(|byte| byte.is_ascii_lowercase())
}

fn static_ui_copy(line: &str) -> bool {
    let mut result = String::new();
    let mut rest = line;
    while let Some(start) = rest.find("<!--") {
        result.push_str(&rest[..start]);
        rest = &rest[start + 4..];
        if let Some(end) = rest.find("-->") {
            rest = &rest[end + 3..];
        } else {
            rest = "";
            break;
        }
    }
    result.push_str(rest);
    let stripped = result;
    let mut copy = String::new();
    let mut index = 0;
    let mut is_in_tag = false;
    while index < stripped.len() {
        let ch = stripped[index..].chars().next().expect("char");
        if ch == '<' {
            is_in_tag = true;
        } else if ch == '>' {
            is_in_tag = false;
        } else if !is_in_tag {
            copy.push(ch);
        }
        index += ch.len_utf8();
    }
    copy.chars().any(|ch| ch.is_alphabetic())
}

fn has_config_key_violation(line: &str) -> bool {
    let stripped = strip_quoted(line);
    for (offset, _) in stripped.match_indices(':') {
        let key = stripped[..offset]
            .trim_end_matches(|ch: char| ch.is_whitespace() || ch == '"' || ch == '\'')
            .rsplit(|ch: char| ch.is_whitespace() || ch == '{' || ch == ',')
            .next()
            .unwrap_or("");
        if !key.is_empty() && key.chars().any(|ch| contains_han(&ch.to_string())) {
            return true;
        }
    }
    false
}

fn engineering_comment_text(path: &str, line: &str) -> String {
    let source = strip_quoted(line);
    let ext = extension(path);
    if matches!(ext.as_str(), "js" | "jsx" | "ts" | "tsx" | "mjs" | "cjs" | "mts" | "cts" | "css" | "scss") {
        let mut result = String::new();
        if let Some(at) = source.find("//") {
            result.push_str(&source[at + 2..]);
        }
        if let Some(at) = source.find("/*") {
            let rest = &source[at + 2..];
            let end = rest.find("*/").unwrap_or(rest.len());
            result.push_str(&rest[..end]);
        }
        return result;
    }
    if matches!(ext.as_str(), "py" | "rb" | "sh" | "bash" | "yml" | "yaml" | "toml" | "ini" | "ps1") {
        let trimmed = source.trim_start();
        if let Some(rest) = trimmed.strip_prefix('#') {
            return rest.to_string();
        }
    }
    if matches!(ext.as_str(), "sql" | "lua") {
        if let Some(rest) = source.strip_prefix("--") {
            return rest.to_string();
        }
    }
    String::new()
}

fn machine_text_violation(line: &str) -> bool {
    let values = quoted_values(line);
    let is_output = line.contains("console.log")
        || line.contains("console.error")
        || line.contains("logger")
        || line.contains("throw new")
        || line.contains("Error(")
        || line.contains("print(")
        || line.contains("logging.");
    let is_test = line.contains("describe(") || line.contains("it(") || line.contains("test(");
    if !is_output && !is_test {
        return false;
    }
    values
        .iter()
        .any(|value| contains_han(value) || has_non_english_prose(value))
}

/// Mirrors `engineeringLineViolation`.
fn strip_test_regex(line: &str) -> String {
    let bytes = line.as_bytes();
    let mut output = String::new();
    let mut index = 0;
    while index < bytes.len() {
        if line[index..].starts_with(".toMatch(") {
            output.push_str(".toMatch(");
            index += 9;
            while index < bytes.len() && bytes[index].is_ascii_whitespace() {
                output.push(bytes[index] as char);
                index += 1;
            }
            if index < bytes.len() && bytes[index] == b'/' {
                let mut cursor = index + 1;
                let mut is_escaped = false;
                while cursor < bytes.len() {
                    if is_escaped {
                        is_escaped = false;
                    } else if bytes[cursor] == b'\\' {
                        is_escaped = true;
                    } else if bytes[cursor] == b'/' {
                        cursor += 1;
                        while cursor < bytes.len() && bytes[cursor].is_ascii_lowercase() {
                            cursor += 1;
                        }
                        output.push_str("\"\"");
                        index = cursor;
                        break;
                    }
                    cursor += 1;
                }
                continue;
            }
            continue;
        }
        let ch = line[index..].chars().next().expect("char");
        output.push(ch);
        index += ch.len_utf8();
    }
    output
}

pub fn engineering_line_violation(
    path: &str,
    line: &str,
    template_comments: &str,
) -> Option<&'static str> {
    let normalized;
    let line = if path.ends_with(".test.ts") || path.ends_with(".spec.ts")
        || path.ends_with(".test.js") || path.ends_with(".spec.js")
    {
        normalized = strip_test_regex(line);
        normalized.as_str()
    } else {
        line
    };
    if is_markdown(path) || locale_route(path).is_some() || is_content_file(path) || is_minified(path) {
        return None;
    }
    if is_html_template(path) {
        if machine_text_violation(line) {
            return Some("Logs, errors, and test descriptions must use English.");
        }
        if is_ui_code(path) && static_ui_copy(line) {
            return Some("User-facing copy must come from the zh-CN or en-US localization resources.");
        }
        if contains_han(template_comments) || has_non_english_prose(template_comments) {
            return Some("Engineering identifiers and comments must use English.");
        }
        return None;
    }
    if is_ui_code(path) && static_ui_copy(line) {
        return Some("User-facing copy must come from the zh-CN or en-US localization resources.");
    }
    if is_workflow(path) {
        if path == ".github/workflows/apply-repository-settings.yml"
            && line.trim() == "workflows: [\"自动 · 总控调度\"]"
        {
            return None;
        }
        if path == ".github/workflows/intake.yml" && line.trim() == "workflows: [\"自动 · PR 分发\"]" {
            return None;
        }
        let trimmed = line.trim_start();
        for prefix in ["name:", "description:", "- name:", "- description:"] {
            if let Some(value) = trimmed.strip_prefix(prefix) {
                let value = value.trim().trim_matches(|ch| ch == '"' || ch == '\'');
                if let Some(lang) = detect_language(value) {
                    if lang != "eng" && lang != "cmn" {
                        return Some("Workflow names and descriptions must use English or Simplified Chinese.");
                    }
                }
                return None;
            }
        }
        if trimmed.starts_with("workflows:") || trimmed.starts_with("run:")
            || trimmed.starts_with("echo ") || trimmed.starts_with("printf ")
        {
            let values = quoted_values(line);
            let has_han = contains_han(line);
            let has_other = values.iter().any(|value| contains_han(value) || has_non_english_prose(value));
            if has_han || has_other {
                return Some("Workflow engineering text must use English.");
            }
            return None;
        }
        if has_config_key_violation(line) {
            return Some("Configuration keys must use English.");
        }
        let comment = engineering_comment_text(path, line);
        if contains_han(&comment) || has_non_english_prose(&comment) {
            return Some("Workflow engineering comments must use English.");
        }
        return None;
    }
    if has_config_key_violation(line) {
        return Some("Configuration keys must use English.");
    }
    if machine_text_violation(line) {
        return Some("Logs, errors, and test descriptions must use English.");
    }
    let mut engineering_text = String::new();
    let mut index = 0;
    let bytes = line.as_bytes();
    while index < bytes.len() {
        let quote = bytes[index];
        if matches!(quote, b'"' | b'\'' | b'`') {
            let mut end = index + 1;
            while end < bytes.len() && bytes[end] != quote {
                end += 1;
            }
            engineering_text.push(' ');
            index = (end + 1).min(bytes.len());
            continue;
        }
        let ch = line[index..].chars().next().expect("char");
        engineering_text.push(ch);
        index += ch.len_utf8();
    }
    let comment = engineering_comment_text(path, line);
    if contains_han(&engineering_text) || (!comment.is_empty() && has_non_english_prose(&comment)) {
        return Some("Engineering identifiers and comments must use English.");
    }
    None
}

fn human_document(path: &str) -> bool {
    matches!(extension(path).as_str(), "md" | "mdx" | "markdown")
}

fn document_translation_suffix(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let base = name.strip_suffix(".md").unwrap_or(name);
    let parts: Vec<&str> = base.split('.').collect();
    if parts.len() < 2 {
        return false;
    }
    is_locale_tag(parts[parts.len() - 1])
}

fn markdown_fence_marker(line: &str) -> Option<(char, usize)> {
    let trimmed = line.trim_start();
    let marker = trimmed.chars().next()?;
    if marker != '~' && marker != char::from(96) {
        return None;
    }
    let length = trimmed.chars().take_while(|ch| *ch == marker).count();
    (length >= 3).then_some((marker, length))
}

fn markdown_fence_closes(line: &str, fence: (char, usize)) -> bool {
    let trimmed = line.trim();
    let length = trimmed.chars().take_while(|ch| *ch == fence.0).count();
    length >= fence.1 && trimmed.chars().all(|ch| ch == fence.0)
}

fn markdown_table_cells(line: &str) -> Option<Vec<String>> {
    let trimmed = line.trim();
    if !trimmed.starts_with('|') || !trimmed.ends_with('|') {
        return None;
    }

    let chars: Vec<char> = trimmed.chars().collect();
    let mut cells = Vec::new();
    let mut current = String::new();
    let mut code_delimiter_length = 0;
    let mut index = 0;
    while index < chars.len() {
        let ch = chars[index];
        if ch == '\\' && index + 1 < chars.len() {
            current.push(ch);
            current.push(chars[index + 1]);
            index += 2;
            continue;
        }
        if ch == char::from(96) {
            let mut delimiter_length = 1;
            while chars.get(index + delimiter_length) == Some(&char::from(96)) {
                delimiter_length += 1;
            }
            if code_delimiter_length == 0 {
                code_delimiter_length = delimiter_length;
            } else if delimiter_length == code_delimiter_length {
                code_delimiter_length = 0;
            }
            for _ in 0..delimiter_length {
                current.push(char::from(96));
            }
            index += delimiter_length;
            continue;
        }
        if ch == '|' && code_delimiter_length == 0 {
            cells.push(std::mem::take(&mut current));
        } else {
            current.push(ch);
        }
        index += 1;
    }
    cells.push(current);

    if cells.len() < 4 || !cells.first()?.trim().is_empty() || !cells.last()?.trim().is_empty() {
        return None;
    }
    Some(cells[1..cells.len() - 1].to_vec())
}

fn markdown_prose_line(line: &str) -> String {
    let chars: Vec<char> = line.chars().collect();
    let mut output = String::new();
    let mut index = 0;
    while index < chars.len() {
        let ch = chars[index];
        if ch == char::from(96) {
            let mut delimiter_length = 1;
            while chars.get(index + delimiter_length) == Some(&char::from(96)) {
                delimiter_length += 1;
            }
            let mut search = index + delimiter_length;
            let mut closing = None;
            while search < chars.len() {
                if chars[search] == char::from(96) {
                    let mut run_length = 1;
                    while chars.get(search + run_length) == Some(&char::from(96)) {
                        run_length += 1;
                    }
                    if run_length == delimiter_length {
                        closing = Some(search + run_length);
                        break;
                    }
                    search += run_length;
                } else {
                    search += 1;
                }
            }
            if let Some(end) = closing {
                index = end;
                continue;
            }
            for _ in 0..delimiter_length {
                output.push(char::from(96));
            }
            index += delimiter_length;
            continue;
        }

        let is_image = ch == '!' && chars.get(index + 1) == Some(&'[');
        let bracket_index = if is_image { index + 1 } else { index };
        if chars.get(bracket_index) == Some(&'[') {
            if let Some(label_end_offset) = chars[bracket_index + 1..].iter().position(|item| *item == ']') {
                let label_end = bracket_index + 1 + label_end_offset;
                if chars.get(label_end + 1) == Some(&'(') {
                    if let Some(destination_end_offset) = chars[label_end + 2..].iter().position(|item| *item == ')') {
                        let destination_end = label_end + 2 + destination_end_offset;
                        let label: String = chars[bracket_index + 1..label_end].iter().collect();
                        output.push_str(&markdown_prose_line(&label));
                        index = destination_end + 1;
                        continue;
                    }
                }
            }
        }

        if ch == '<' {
            if let Some(tag_end_offset) = chars[index + 1..].iter().position(|item| *item == '>') {
                index += 2 + tag_end_offset;
                continue;
            }
        }

        output.push(ch);
        index += 1;
    }

    output
        .chars()
        .map(|ch| if matches!(ch, '|' | '*' | '_' | '~') { ' ' } else { ch })
        .collect::<String>()
        .trim()
        .to_string()
}

fn strip_html_comments(line: &str, in_comment: &mut bool) -> String {
    let mut visible = String::new();
    let mut remaining = line;
    loop {
        if *in_comment {
            if let Some(end) = remaining.find("-->") {
                remaining = &remaining[end + 3..];
                *in_comment = false;
            } else {
                return visible;
            }
        } else if let Some(start) = remaining.find("<!--") {
            visible.push_str(&remaining[..start]);
            remaining = &remaining[start + 4..];
            *in_comment = true;
        } else {
            visible.push_str(remaining);
            break;
        }
    }
    visible
}

fn markdown_table_separator(cell: &str) -> bool {
    let trimmed = cell.trim();
    let core = trimmed.trim_matches(':');
    core.chars().count() >= 3 && core.chars().all(|ch| ch == '-')
}

fn flush_markdown_block(blocks: &mut Vec<String>, current: &mut Vec<String>) {
    if !current.is_empty() {
        blocks.push(current.join(" "));
        current.clear();
    }
}

fn markdown_prose(content: &str) -> Vec<String> {
    let mut blocks = Vec::new();
    let mut current = Vec::new();
    let mut fence: Option<(char, usize)> = None;
    let mut is_in_html_comment = false;

    for raw_line in content.lines() {
        if let Some(active_fence) = fence {
            if markdown_fence_closes(raw_line, active_fence) {
                fence = None;
            }
            continue;
        }
        if let Some(opening_fence) = markdown_fence_marker(raw_line) {
            flush_markdown_block(&mut blocks, &mut current);
            fence = Some(opening_fence);
            continue;
        }

        let line = strip_html_comments(raw_line, &mut is_in_html_comment);
        let trimmed = line.trim();
        if trimmed.is_empty() || (trimmed.starts_with('[') && trimmed.contains("]: ")) {
            flush_markdown_block(&mut blocks, &mut current);
            continue;
        }

        if let Some(cells) = markdown_table_cells(trimmed) {
            flush_markdown_block(&mut blocks, &mut current);
            if !cells.iter().all(|cell| markdown_table_separator(cell)) {
                for cell in cells {
                    let prose = markdown_prose_line(&cell);
                    if !prose.is_empty() {
                        blocks.push(prose);
                    }
                }
            }
            continue;
        }

        let prose = markdown_prose_line(trimmed);
        if prose.is_empty() {
            flush_markdown_block(&mut blocks, &mut current);
        } else {
            current.push(prose);
        }
    }
    flush_markdown_block(&mut blocks, &mut current);
    blocks
}

pub fn documentation_language_violations(path: &str, content: &str) -> Vec<String> {
    let mut failures = BTreeSet::new();
    if !human_document(path) {
        return Vec::new();
    }
    if document_translation_suffix(path) {
        failures.insert(format!(
            "{path}: Maintained documentation must not be duplicated as per-language Markdown files."
        ));
    }
    for block in markdown_prose(content) {
        if let Some(lang) = detect_language(&block) {
            if lang != "cmn" {
                failures.insert(format!(
                    "{path}: Human-facing documentation must use Simplified Chinese; detected {lang}."
                ));
            }
        }
    }
    failures.into_iter().collect()
}

/// Mirrors `diffHeaderPath`.
/// Mirrors `markdownLinkViolations`.
/// Mirrors `validateEngineeringDiff`. Returns (files, additions, failures, messages).
pub fn validate_engineering_diff(
    base: &str,
    head: &str,
    root: &Path,
    policy_path: &Path,
    shared_paths: Option<&[String]>,
) -> Result<(usize, usize, usize, Vec<String>), String> {
    let approved = approved_workflow_paths(head, root, policy_path);
    let diff = git(
        root,
        &["diff", "--unified=0", "--diff-filter=ACMR", base, head],
    )?;
    let mut path = String::new();
    let mut comment_state = CommentState::None;
    let mut files = 0usize;
    let mut additions = 0usize;
    let mut failures = 0usize;
    let mut messages = Vec::new();
    let mut seen = BTreeSet::new();

    for raw in diff.lines() {
        if raw.starts_with("diff --git ") {
            path.clear();
            continue;
        }
        if raw.starts_with("+++ ") {
            path = diff_header_path(raw).unwrap_or_default();
            comment_state = CommentState::None;
            if !path.is_empty() && seen.insert(path.clone()) {
                files += 1;
                if !path.is_ascii()
                    && !path.contains("tests/packs/")
                    && !path.contains("tests/fixtures/")
                    && !path.contains("vendor/")
                    && !path.contains("output/")
                {
                    messages.push(format!(
                        "::error file={path}::Maintained filenames and directories must use English."
                    ));
                    failures += 1;
                }
            }
            continue;
        }
        if path.is_empty() || !raw.starts_with('+') || raw.starts_with("+++") {
            continue;
        }
        additions += 1;
        if approved.contains(&path) {
            continue;
        }
        let line = &raw[1..];
        let mut comments = String::new();
        if is_html_template(&path) {
            let (state, text) = scan_html_comments(comment_state, line);
            comment_state = state;
            comments = text;
        }
        if let Some(violation) = engineering_line_violation(&path, line, &comments) {
            messages.push(format!("::error file={path}::{path}: {violation}"));
            failures += 1;
        }
    }

    let mut content_paths: BTreeSet<String> = seen.clone();
    if let Some(paths) = shared_paths {
        for path in paths {
            content_paths.insert(path.clone());
        }
    } else {
        let names = git(
            root,
            &["diff", "--name-only", "-z", "--no-renames", "--diff-filter=ACDMR", base, head],
        )?;
        for path in names.split('\0').filter(|value| !value.is_empty()) {
            content_paths.insert(path.to_string());
        }
    }
    let content_paths: Vec<String> = content_paths
        .into_iter()
        .filter(|path| human_document(path) || locale_route(path).is_some())
        .collect();
    if !content_paths.is_empty() {
        let tree = git(root, &["ls-tree", "-r", "--name-only", head])?;
        let tracked: BTreeSet<String> = tree.lines().map(str::to_string).collect();
        for path in &content_paths {
            if human_document(path) && tracked.contains(path) {
                let Ok(content) = git(root, &["show", &format!("{head}:{path}")]) else {
                    messages.push(format!(
                        "::error file={path}::Changed documentation must be readable from the checked commit."
                    ));
                    failures += 1;
                    continue;
                };
                for violation in documentation_language_violations(path, &content) {
                    messages.push(format!("::error file={path}::{violation}"));
                    failures += 1;
                }
                for violation in markdown_link_violations(path, &content, &tracked) {
                    messages.push(format!("::error file={path}::{violation}"));
                    failures += 1;
                }
            }
        }
        for violation in validate_localization_resource_changes(&content_paths, head, root, Some(base)) {
            messages.push(format!("::error::{violation}"));
            failures += 1;
        }
    }
    Ok((files, additions, failures, messages))
}

pub fn markdown_link_violations(
    source_path: &str,
    content: &str,
    tracked: &BTreeSet<String>,
) -> Vec<String> {
    let mut text = String::new();
    let mut is_in_fence = false;
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            is_in_fence = !is_in_fence;
            continue;
        }
        if !is_in_fence {
            text.push_str(line);
            text.push('\n');
        }
    }
    let mut clean = String::new();
    let mut rest = text.as_str();
    while let Some(start) = rest.find("<!--") {
        clean.push_str(&rest[..start]);
        rest = &rest[start + 4..];
        if let Some(end) = rest.find("-->") {
            rest = &rest[end + 3..];
        } else {
            break;
        }
    }
    clean.push_str(rest);
    let clean = clean;

    let mut targets = Vec::new();
    let bytes = clean.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'[' {
            if let Some(close) = clean[index..].find(']') {
                let label_end = index + close;
                if label_end + 1 < bytes.len() && bytes[label_end + 1] == b'(' {
                    if let Some(open_paren_end) = clean[label_end + 2..].find(')') {
                        let target = clean[label_end + 2..label_end + 2 + open_paren_end].trim();
                        let target = target
                            .strip_prefix('<')
                            .and_then(|value| value.strip_suffix('>'))
                            .unwrap_or(target.split_whitespace().next().unwrap_or(target));
                        if !target.is_empty() {
                            targets.push(target.to_string());
                        }
                        index = label_end + 2 + open_paren_end + 1;
                        continue;
                    }
                }
            }
        }
        if bytes[index] == b'`' {
            if let Some(end) = clean[index + 1..].find('`') {
                index = index + 1 + end + 1;
                continue;
            }
        }
        index += 1;
    }

    let base = source_path.rsplit_once('/').map(|(prefix, _)| prefix).unwrap_or("");
    let mut failures = Vec::new();
    for target in targets {
        if target.starts_with("http://")
            || target.starts_with("https://")
            || target.starts_with("mailto:")
            || target.starts_with('#')
        {
            continue;
        }
        let relative = if target.starts_with('/') {
            target.trim_start_matches('/').to_string()
        } else if base.is_empty() {
            target.clone()
        } else {
            format!("{base}/{target}")
        };
        let mut normalized: Vec<&str> = Vec::new();
        for part in relative.split('/') {
            if part == ".." {
                normalized.pop();
            } else if !part.is_empty() && part != "." {
                normalized.push(part);
            }
        }
        let resolved = normalized.join("/");
        if !tracked.contains(&resolved) {
            failures.push(format!(
                "{source_path}: broken relative Markdown link: {target}."
            ));
        }
    }
    failures
}

/// Mirrors `validateLocalizationValues`.
pub fn validate_localization_values(
    path: &str,
    content: &str,
    route: &LocaleRoute,
) -> Vec<String> {
    let values: Vec<String> = match serde_json::from_str::<Value>(content) {
        Ok(Value::Object(fields)) => fields
            .values()
            .filter_map(|value| value.as_str().map(str::to_string))
            .collect(),
        _ => {
            return vec![format!(
                "Localization resource is invalid or uses an unsupported format: {path}."
            )]
        }
    };
    let expected = if route.locale == "zh-CN" { "cmn" } else { "eng" };
    let mut failures = Vec::new();
    for (index, value) in values.iter().enumerate() {
        if let Some(lang) = detect_language(value) {
            if lang != expected {
                failures.push(format!(
                    "Localization string {} must use {}; detected {lang}.",
                    index + 1,
                    route.locale
                ));
            }
        }
    }
    failures
}

/// Mirrors `scanHtmlComments`.
pub fn scan_html_comments(state: CommentState, line: &str) -> (CommentState, String) {
    let mut current = state;
    let mut pieces = String::new();
    let mut index = 0;
    while index < line.len() {
        if current == CommentState::None {
            let html_open = line[index..].find("<!--").map(|at| index + at);
            let hugo_open = line[index..].find("{{/*").map(|at| index + at);
            match (html_open, hugo_open) {
                (None, None) => break,
                (Some(html), Some(hugo)) if html < hugo => {
                    pieces.push_str(&line[index..html]);
                    current = CommentState::Html;
                    index = html + 4;
                }
                (Some(html), Some(hugo)) if hugo < html => {
                    pieces.push_str(&line[index..hugo]);
                    current = CommentState::Hugo;
                    index = hugo + 4;
                }
                (Some(html), None) => {
                    pieces.push_str(&line[index..html]);
                    current = CommentState::Html;
                    index = html + 4;
                }
                (None, Some(hugo)) => {
                    pieces.push_str(&line[index..hugo]);
                    current = CommentState::Hugo;
                    index = hugo + 4;
                }
                _ => unreachable!(),
            }
            continue;
        }
        let close = if current == CommentState::Hugo {
            line[index..].find("*/}}").map(|at| (index + at, 4))
        } else {
            line[index..].find("-->").map(|at| (index + at, 3))
        };
        match close {
            Some((at, length)) => {
                pieces.push_str(&line[index..at]);
                index = at + length;
                current = CommentState::None;
            }
            None => {
                pieces.push_str(&line[index..]);
                break;
            }
        }
    }
    (current, pieces)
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

fn workflow_content_hash(content: &str) -> String {
    format!("{:x}", Sha256::digest(content.replace("\r\n", "\n").as_bytes()))
}

fn approved_workflow_paths(head: &str, root: &Path, policy_path: &Path) -> BTreeSet<String> {
    let mut approved = BTreeSet::new();
    let Ok(raw) = fs::read_to_string(policy_path) else {
        return approved;
    };
    let Ok(policy) = serde_json::from_str::<Value>(&raw) else {
        return approved;
    };
    let Some(entries) = policy.get("approved_workflows").and_then(Value::as_array) else {
        return approved;
    };
    for entry in entries {
        let Some(path) = entry.get("path").and_then(Value::as_str) else { continue };
        let Some(sha) = entry.get("sha256").and_then(Value::as_str) else { continue };
        if let Ok(content) = git(root, &["show", &format!("{head}:{path}")]) {
            if workflow_content_hash(&content) == sha {
                approved.insert(path.to_string());
            }
        }
    }
    approved
}

fn parse_flat_values(content: &str) -> Result<Vec<String>, String> {
    let value: Value = serde_json::from_str(content).map_err(|_| "invalid".to_string())?;
    fn collect(value: &Value, out: &mut Vec<String>) {
        match value {
            Value::Object(fields) => {
                for item in fields.values() {
                    collect(item, out);
                }
            }
            Value::Array(items) => {
                for item in items {
                    collect(item, out);
                }
            }
            Value::String(text) => out.push(text.clone()),
            _ => {}
        }
    }
    let mut values = Vec::new();
    collect(&value, &mut values);
    Ok(values)
}

fn resource_keys(content: &str) -> Result<Vec<String>, String> {
    let value: Value = serde_json::from_str(content).map_err(|_| "invalid".to_string())?;
    let object = value.as_object().ok_or("invalid")?;
    let mut keys: Vec<String> = object.keys().cloned().collect();
    keys.sort();
    Ok(keys)
}

/// Mirrors `validateLocalizationResourceChanges`.
pub fn validate_localization_resource_changes(
    changed_paths: &[String],
    head: &str,
    root: &Path,
    base: Option<&str>,
) -> Vec<String> {
    let routes: Vec<(String, LocaleRoute)> = changed_paths
        .iter()
        .filter_map(|path| locale_route(path).map(|route| (path.clone(), route)))
        .collect();
    if routes.is_empty() {
        return Vec::new();
    }
    let Ok(tree) = git(root, &["ls-tree", "-r", "--name-only", head]) else {
        return Vec::new();
    };
    let tracked: BTreeSet<String> = tree.lines().map(str::to_string).collect();
    let mut by_identity: BTreeMap<String, Vec<(String, LocaleRoute)>> = BTreeMap::new();
    for path in &tracked {
        if let Some(route) = locale_route(path) {
            by_identity.entry(route.identity.clone()).or_default().push((path.clone(), route));
        }
    }
    let supported = ["en-US", "zh-CN"];
    let mut failures = Vec::new();
    let mut inspected = BTreeSet::new();
    for (path, route) in &routes {
        if !inspected.insert(route.identity.clone()) {
            continue;
        }
        let peers = by_identity.get(&route.identity).cloned().unwrap_or_default();
        let languages: BTreeSet<&str> = peers.iter().map(|(_, r)| r.locale.as_str()).collect();
        if tracked.contains(path)
            && (!supported.contains(&route.locale.as_str()) || route.canonical_path != *path)
        {
            failures.push(format!("{path}: localization resources must use the en-US or zh-CN locale ID."));
            continue;
        }
        if peers.is_empty() {
            continue;
        }
        let unexpected: Vec<&str> = languages.iter().copied().filter(|l| !supported.contains(l)).collect();
        if !unexpected.is_empty() {
            failures.push(format!("{path}: unsupported locale resources remain for {}.", unexpected.join(", ")));
            continue;
        }
        if languages.len() != supported.len() {
            failures.push(format!("{path}: both en-US and zh-CN resources must be present."));
            continue;
        }
        let en = peers.iter().find(|(_, r)| r.locale == "en-US");
        let zh = peers.iter().find(|(_, r)| r.locale == "zh-CN");
        let (Some((en_path, en_route)), Some((zh_path, zh_route))) = (en, zh) else {
            failures.push(format!("{path}: both en-US and zh-CN resources must be present."));
            continue;
        };
        let (Ok(en_text), Ok(zh_text)) = (
            git(root, &["show", &format!("{head}:{en_path}")]),
            git(root, &["show", &format!("{head}:{zh_path}")]),
        ) else {
            failures.push(format!("{path}: localization resources must be readable from the checked commit."));
            continue;
        };
        let (Ok(en_keys), Ok(zh_keys)) = (resource_keys(&en_text), resource_keys(&zh_text)) else {
            failures.push(format!("{path}: localization resource syntax or format is invalid."));
            continue;
        };
        if en_keys != zh_keys {
            failures.push(format!("{path}: en-US and zh-CN resources must have matching keys."));
        }
        let previous = |path: &str| -> Option<BTreeSet<String>> {
            let b = base?;
            let text = git(root, &["show", &format!("{b}:{path}")]).ok()?;
            parse_flat_values(&text).ok().map(|values| values.into_iter().collect())
        };
        let en_prev = previous(en_path);
        let zh_prev = previous(zh_path);
        for (text, route, prev) in [(&en_text, en_route, en_prev), (&zh_text, zh_route, zh_prev)] {
            let expected = if route.locale == "zh-CN" { "cmn" } else { "eng" };
            if let Ok(values) = parse_flat_values(text) {
                for (index, value) in values.iter().enumerate() {
                    if prev.as_ref().map(|p| p.contains(value)).unwrap_or(false) {
                        continue;
                    }
                    if let Some(lang) = detect_language(value) {
                        if lang != expected {
                            failures.push(format!(
                                "Localization string {} must use {}; detected {lang}.",
                                index + 1,
                                route.locale
                            ));
                        }
                    }
                }
            }
        }
    }
    failures
}

fn unquote_git_path(quoted: &str) -> String {
    let inner = &quoted[1..quoted.len() - 1];
    let mut bytes: Vec<u8> = Vec::new();
    let chars: Vec<char> = inner.chars().collect();
    let mut index = 0;
    while index < chars.len() {
        if chars[index] == '\\' && index + 3 < chars.len() {
            let octal: String = chars[index + 1..index + 4].iter().collect();
            if let Ok(byte) = u8::from_str_radix(&octal, 8) {
                bytes.push(byte);
                index += 4;
                continue;
            }
        }
        if chars[index] == '\\' && index + 1 < chars.len() {
            let is_escaped = chars[index + 1];
            let value = match is_escaped {
                'a' => 0x07,
                'b' => 0x08,
                'f' => 0x0c,
                'n' => 0x0a,
                'r' => 0x0d,
                't' => 0x09,
                'v' => 0x0b,
                '"' => 0x22,
                '\\' => 0x5c,
                _ => is_escaped as u32,
            };
            if let Some(ch) = char::from_u32(value) {
                let mut buffer = [0u8; 4];
                bytes.extend_from_slice(ch.encode_utf8(&mut buffer).as_bytes());
            }
            index += 2;
            continue;
        }
        let mut buffer = [0u8; 4];
        bytes.extend_from_slice(chars[index].encode_utf8(&mut buffer).as_bytes());
        index += 1;
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

pub fn diff_header_path(header: &str) -> Option<String> {
    if !header.starts_with("+++ ") {
        return None;
    }
    let target = header[4..].split('\t').next()?;
    let unquoted = if target.starts_with('"') && target.ends_with('"') {
        unquote_git_path(target)
    } else {
        target.to_string()
    };
    unquoted.strip_prefix("b/").map(str::to_string)
}
