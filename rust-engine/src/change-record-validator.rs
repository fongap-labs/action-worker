pub fn contains_han(text: &str) -> bool {
    text.chars().any(|ch| {
        matches!(ch as u32,
            0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0x20000..=0x2A6DF |
            0x2A700..=0x2B73F | 0x2B740..=0x2B81F | 0x2B820..=0x2CEAF |
            0xF900..=0xFAFF | 0x2F800..=0x2FA1F)
    })
}

pub struct ParsedTitle {
    pub change_type: String,
    pub scope: String,
    pub is_breaking: bool,
    pub summary: String,
}

pub fn parse_title(title: &str) -> Result<ParsedTitle, String> {
    let invalid = "Commit title must use feat/fix/chore and an English summary.";
    let normalized = title.trim();
    if !normalized.is_ascii() {
        return Err(invalid.to_string());
    }
    let change_type = ["feat", "fix", "chore"]
        .iter()
        .find(|kind| normalized.starts_with(**kind))
        .ok_or(invalid)?;
    let rest = &normalized[change_type.len()..];
    let rest = rest.strip_prefix('(').ok_or(invalid)?;
    let (scope, rest) = rest.split_once(')').ok_or(invalid)?;
    if scope.is_empty()
        || !scope
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '/' | '-'))
    {
        return Err(invalid.to_string());
    }
    let is_breaking = rest.starts_with('!');
    let rest = if is_breaking { &rest[1..] } else { rest };
    let summary = rest
        .strip_prefix(": ")
        .filter(|value| !value.is_empty() && value.chars().any(|ch| ch.is_ascii_alphabetic()))
        .ok_or(invalid)?;
    Ok(ParsedTitle {
        change_type: (*change_type).to_string(),
        scope: scope.to_string(),
        is_breaking,
        summary: summary.to_string(),
    })
}

pub fn validate_commit_message(message: &str) -> Result<(), String> {
    let normalized = message.replace("\r\n", "\n");
    let trimmed = normalized.trim_end();
    let mut lines = trimmed.split('\n');
    let title = lines.next().unwrap_or("");
    let separator = lines.next();
    let body = lines.collect::<Vec<&str>>().join("\n");
    parse_title(title)?;
    if separator != Some("") || !contains_han(&body) {
        return Err("Commit requires a blank line and a Chinese explanatory body.".to_string());
    }
    Ok(())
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
        } else if prose.chars().any(|ch| ch.is_alphabetic()) {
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

fn remove_comments(text: &str) -> String {
    let mut output = String::new();
    let mut rest = text;
    while let Some(start) = rest.find("<!--") {
        output.push_str(&rest[..start]);
        rest = &rest[start + 4..];
        let Some(end) = rest.find("-->") else {
            output.push_str(rest);
            return output;
        };
        rest = &rest[end + 3..];
    }
    output.push_str(rest);
    output
}

fn strip_markup(line: &str) -> String {
    let mut value = line.to_string();
    for prefix in [
        "# ", "## ", "### ", "#### ", "##### ", "###### ", "- ", "* ", "+ ", "> ",
    ] {
        if let Some(rest) = value.strip_prefix(prefix) {
            value = rest.to_string();
            break;
        }
    }
    value = value
        .chars()
        .filter(|ch| !matches!(ch, '`' | '<' | '>'))
        .collect();
    value.trim().to_string()
}

fn unreleased_bounds(content: &str) -> Result<(Vec<String>, usize, usize), String> {
    let lines: Vec<String> = content.split('\n').map(str::to_string).collect();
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

pub fn added_unreleased_entries(base: &str, head: &str) -> Result<Vec<String>, String> {
    if published_sections(base)? != published_sections(head)? {
        return Err(
            "::error::A normal PR must not modify released CHANGELOG sections.".to_string(),
        );
    }
    let (lines, start, end) = unreleased_bounds(head)?;
    let previous = {
        let (lines, start, end) = unreleased_bounds(base)?;
        lines[start + 1..end]
            .iter()
            .map(|line| line.trim().to_string())
            .filter(|line| !line.is_empty())
            .collect::<Vec<String>>()
    };
    let current = lines[start + 1..end]
        .iter()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .collect::<Vec<String>>();
    let mut additions = Vec::new();
    for entry in current {
        if !previous.contains(&entry) {
            additions.push(entry);
        }
    }
    if additions.is_empty() {
        return Err("::error::CHANGELOG.md must add an entry matching PR type.".to_string());
    }
    Ok(additions)
}
