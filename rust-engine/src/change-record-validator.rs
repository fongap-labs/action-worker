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
