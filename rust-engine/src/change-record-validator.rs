//! Parse the PR title fields used by release classification.

pub struct ParsedTitle {
    pub change_type: String,
    pub scope: String,
    pub is_breaking: bool,
    pub summary: String,
}

pub fn parse_title(title: &str) -> Result<ParsedTitle, String> {
    let invalid = "PR title must include a supported change type and summary.";
    let normalized = title.trim();
    let (prefix, summary) = normalized.split_once(": ").ok_or(invalid)?;
    let (prefix, is_breaking) = prefix
        .strip_suffix('!')
        .map_or((prefix, false), |prefix| (prefix, true));
    let (change_type, scope) = if let Some(open) = prefix.find('(') {
        let kind = &prefix[..open];
        let rest = &prefix[open + 1..];
        let scope = rest.strip_suffix(')').ok_or(invalid)?;
        if scope.is_empty() || scope.contains(['(', ')']) {
            return Err(invalid.to_string());
        }
        (kind, scope)
    } else {
        (prefix, "")
    };
    if change_type.is_empty()
        || !change_type
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch == '-')
        || summary.trim().is_empty()
    {
        return Err(invalid.to_string());
    }
    Ok(ParsedTitle {
        change_type: change_type.to_string(),
        scope: scope.to_string(),
        is_breaking,
        summary: summary.trim().to_string(),
    })
}

/// New PR titles must be English. This is a Han-character check, not semantic
/// English validation; historical release classification keeps using parse_title.
pub fn assert_english_title(title: &str) -> Result<(), String> {
    let has_han = title.chars().any(|ch| {
        matches!(
            ch as u32,
            0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x20000..=0x2FA1F
        )
    });
    if has_han {
        return Err(
            "::error::PR title must be English; put the Chinese explanation in the body."
                .to_string(),
        );
    }
    Ok(())
}

pub fn validate_change_title(title: &str, allowed_types: &[String]) -> Result<(), String> {
    let parsed = parse_title(title)?;
    assert_english_title(title)?;
    if !allowed_types.contains(&parsed.change_type) {
        return Err(format!(
            "::error::Change title type must be one of: {}.",
            allowed_types.join(", ")
        ));
    }
    Ok(())
}

/// GitHub-managed Dependabot generates English PR and commit bodies that maintainers
/// cannot configure in the dependency update config; only its verified Bot identity is exempt.
pub fn is_github_dependabot(login: &str, user_type: &str) -> bool {
    login == "dependabot[bot]" && user_type == "Bot"
}

pub fn assert_chinese_body(body: &str, label: &str) -> Result<(), String> {
    let has_han = body.chars().any(|ch| {
        matches!(
            ch as u32,
            0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x20000..=0x2FA1F
        )
    });
    if body.trim().is_empty() || !has_han {
        return Err(format!(
            "::error::{label} must contain concise Chinese text."
        ));
    }
    Ok(())
}
