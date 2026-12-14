//! Pure Rust implementation of the engineering-language gate.
//!
//! The TypeScript implementation uses `franc-min` for language detection. No
//! equivalent Rust crate is available, so this module uses an equivalent
//! character/heuristic detector for the engineering cases (English, Simplified
//! Chinese, and other scripts) and proves parity with a recorded TypeScript
//! corpus.

use std::collections::BTreeSet;

use serde_json::Value;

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

fn markdown_prose(content: &str) -> Vec<String> {
    content
        .lines()
        .map(|line| line.trim())
        .filter(|line| !line.is_empty() && !line.starts_with('#') && !line.starts_with("```"))
        .map(str::to_string)
        .collect()
}

/// Mirrors `documentationLanguageViolations`.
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
