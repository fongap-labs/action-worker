//! Pure Rust implementation of the external-configuration naming rules.
//!
//! The TypeScript `scripts/validate-config-naming.ts` remains the authority
//! until the production call sites are switched to this engine. The corpus
//! test records the TypeScript outputs so parity is proven before the switch.

use std::collections::BTreeSet;

use serde_json::Value;

const PLATFORM_NAMES: &[&str] = &[
    "GH_TOKEN",
    "NODE_OPTIONS",
    "GITHUB_ACTION",
    "GITHUB_ACTIONS",
    "GITHUB_ACTOR",
    "GITHUB_ACTOR_ID",
    "GITHUB_API_URL",
    "GITHUB_BASE_REF",
    "GITHUB_ENV",
    "GITHUB_EVENT_NAME",
    "GITHUB_EVENT_PATH",
    "GITHUB_GRAPHQL_URL",
    "GITHUB_HEAD_REF",
    "GITHUB_JOB",
    "GITHUB_OUTPUT",
    "GITHUB_PATH",
    "GITHUB_REF",
    "GITHUB_REF_NAME",
    "GITHUB_REF_PROTECTED",
    "GITHUB_REF_TYPE",
    "GITHUB_REPOSITORY",
    "GITHUB_REPOSITORY_ID",
    "GITHUB_REPOSITORY_OWNER",
    "GITHUB_REPOSITORY_OWNER_ID",
    "GITHUB_RETENTION_DAYS",
    "GITHUB_RUN_ATTEMPT",
    "GITHUB_RUN_ID",
    "GITHUB_RUN_NUMBER",
    "GITHUB_SERVER_URL",
    "GITHUB_SHA",
    "GITHUB_STEP_SUMMARY",
    "GITHUB_TRIGGERING_ACTOR",
    "GITHUB_WORKFLOW",
    "GITHUB_WORKFLOW_REF",
    "GITHUB_WORKFLOW_SHA",
    "GITHUB_WORKSPACE",
];

const OWNER_SCOPES: &[&str] = &["projects", "apps", "services", "tools", "crates", "skills"];

#[derive(Debug, Clone)]
pub struct ExternalPolicy {
    pub system_prefixes: Vec<String>,
    pub platform_prefixes: Vec<String>,
    pub forbidden_credential_terms: Vec<String>,
    pub boolean_required_prefixes: Vec<String>,
    pub boolean_action_terms: Vec<String>,
    pub boolean_suffixes: Vec<String>,
    pub mode_suffixes: Vec<String>,
}

fn string_array(value: Option<&Value>, label: &str) -> Result<Vec<String>, String> {
    let Some(array) = value else {
        return Err(format!("Invalid naming policy field: external_configuration.{label}."));
    };
    let Some(items) = array.as_array() else {
        return Err(format!("Invalid naming policy field: external_configuration.{label}."));
    };
    items
        .iter()
        .map(|item| {
            item.as_str()
                .map(str::to_string)
                .ok_or_else(|| format!("Invalid naming policy field: external_configuration.{label}."))
        })
        .collect()
}

/// Parses `external_configuration` from a parsed `policies/naming.json`.
pub fn external_policy(value: &Value) -> Result<ExternalPolicy, String> {
    let external = value
        .get("external_configuration")
        .ok_or("Invalid external-configuration naming policy.")?;
    Ok(ExternalPolicy {
        system_prefixes: string_array(external.get("system_prefixes"), "system_prefixes")?,
        platform_prefixes: string_array(external.get("platform_prefixes"), "platform_prefixes")?,
        forbidden_credential_terms: string_array(
            external.get("forbidden_credential_terms"),
            "forbidden_credential_terms",
        )?,
        boolean_required_prefixes: string_array(
            external.get("boolean_required_prefixes"),
            "boolean_required_prefixes",
        )?,
        boolean_action_terms: string_array(
            external.get("boolean_action_terms"),
            "boolean_action_terms",
        )?,
        boolean_suffixes: string_array(external.get("boolean_suffixes"), "boolean_suffixes")?,
        mode_suffixes: string_array(external.get("mode_suffixes"), "mode_suffixes")?,
    })
}

fn is_upper_or_digit(byte: u8) -> bool {
    byte.is_ascii_uppercase() || byte.is_ascii_digit()
}

fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// Mirrors `/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g`.
fn token_names(text: &str) -> BTreeSet<String> {
    let bytes = text.as_bytes();
    let mut names = BTreeSet::new();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index].is_ascii_uppercase() && (index == 0 || !is_word(bytes[index - 1])) {
            let start = index;
            let mut cursor = index + 1;
            while cursor < bytes.len() && is_upper_or_digit(bytes[cursor]) {
                cursor += 1;
            }
            let mut groups = 0;
            loop {
                if cursor + 1 < bytes.len()
                    && bytes[cursor] == b'_'
                    && is_upper_or_digit(bytes[cursor + 1])
                {
                    cursor += 2;
                    while cursor < bytes.len() && is_upper_or_digit(bytes[cursor]) {
                        cursor += 1;
                    }
                    groups += 1;
                } else {
                    break;
                }
            }
            if groups > 0 && (cursor == bytes.len() || !is_word(bytes[cursor])) {
                names.insert(text[start..cursor].to_string());
                index = cursor;
                continue;
            }
        }
        index += 1;
    }
    names
}

/// Mirrors `/\$\{\{\s*(?:vars|secrets)\.([A-Z][A-Z0-9_]*)/g`.
fn workflow_names(text: &str) -> BTreeSet<String> {
    let bytes = text.as_bytes();
    let mut names = BTreeSet::new();
    let mut index = 0;
    while index + 2 < bytes.len() {
        if !bytes[index..].starts_with(b"${{") {
            index += 1;
            continue;
        }
        let mut cursor = index + 3;
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        let after = if bytes[cursor..].starts_with(b"vars.") {
            cursor + 5
        } else if bytes[cursor..].starts_with(b"secrets.") {
            cursor + 8
        } else {
            index += 1;
            continue;
        };
        if after >= bytes.len() || !bytes[after].is_ascii_uppercase() {
            index += 1;
            continue;
        }
        let start = after;
        let mut end = after + 1;
        while end < bytes.len()
            && (bytes[end].is_ascii_uppercase() || bytes[end].is_ascii_digit() || bytes[end] == b'_')
        {
            end += 1;
        }
        names.insert(text[start..end].to_string());
        index = end;
    }
    names
}

fn is_workflow_yaml(path: &str) -> bool {
    if !path.starts_with(".github/workflows/") {
        return false;
    }
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".yml") || lower.ends_with(".yaml")
}

/// Returns the configuration file paths a change set should scan.
pub fn should_scan(path: &str) -> bool {
    if is_workflow_yaml(path) {
        return true;
    }
    let name = path.rsplit('/').next().unwrap_or(path);
    if [
        ".env",
        ".env.example",
        ".env.variables",
        ".secrets.required",
        ".dev.vars.example",
    ]
    .contains(&name)
    {
        return true;
    }
    if name == "wrangler.jsonc" {
        return true;
    }
    let lower = name.to_ascii_lowercase();
    path.split('/').any(|segment| segment == "config")
        && [".json", ".jsonc", ".toml", ".yml", ".yaml"]
            .iter()
            .any(|extension| lower.ends_with(extension))
}

fn external_names(path: &str, text: &str) -> BTreeSet<String> {
    if is_workflow_yaml(path) {
        workflow_names(text)
    } else {
        token_names(text)
    }
}

fn owner_prefixed_token(owner: &str) -> Option<String> {
    let mut token = String::new();
    for ch in owner.chars() {
        if ch.is_ascii_alphanumeric() {
            token.push(ch);
        } else if !token.is_empty() && !token.ends_with('_') {
            token.push('_');
        }
    }
    while token.ends_with('_') {
        token.pop();
    }
    if token.is_empty() {
        None
    } else {
        Some(format!("{}_", token.to_ascii_uppercase()))
    }
}

fn scoped_owner_prefix(path: &str) -> Option<String> {
    let segments: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    for (index, segment) in segments.iter().enumerate().take(segments.len().saturating_sub(1)) {
        if OWNER_SCOPES.contains(segment) {
            return owner_prefixed_token(segments[index + 1]);
        }
    }
    None
}

fn is_platform_name(name: &str, policy: &ExternalPolicy) -> bool {
    PLATFORM_NAMES.contains(&name)
        || policy
            .platform_prefixes
            .iter()
            .any(|prefix| name.starts_with(prefix))
}

fn is_self_identifying(name: &str, path: &str, policy: &ExternalPolicy) -> bool {
    policy
        .system_prefixes
        .iter()
        .any(|prefix| name.starts_with(prefix))
        || scoped_owner_prefix(path)
            .map(|prefix| name.starts_with(&prefix))
            .unwrap_or(false)
}

fn has_segment(name: &str, term: &str) -> bool {
    name.split('_').any(|segment| segment == term)
}

fn has_prefixed_term(name: &str, terms: &[String]) -> bool {
    terms.iter().any(|term| {
        let starts = format!("{term}_");
        let underscore = format!("_{term}_");
        name.starts_with(&starts) || name.contains(&underscore)
    })
}

fn looks_boolean(name: &str, policy: &ExternalPolicy) -> bool {
    let is_mode = policy
        .mode_suffixes
        .iter()
        .any(|suffix| name.ends_with(suffix));
    !is_mode
        && (has_prefixed_term(name, &policy.boolean_action_terms)
            || policy
                .boolean_suffixes
                .iter()
                .any(|suffix| name.ends_with(suffix)))
}

fn uses_boolean_prefix(name: &str, policy: &ExternalPolicy) -> bool {
    has_prefixed_term(name, &policy.boolean_required_prefixes)
}

/// Validates one configuration file's text. The returned strings are the
/// exact `::error::` payloads emitted by the TypeScript implementation.
pub fn validate_config_text(policy: &ExternalPolicy, path: &str, text: &str) -> Vec<String> {
    let mut errors = Vec::new();
    for name in external_names(path, text) {
        if is_platform_name(&name, policy) {
            continue;
        }
        if !is_self_identifying(&name, path, policy) {
            errors.push(format!(
                "{path}: external configuration '{name}' must identify its owning system without repository context"
            ));
        }
        if policy
            .forbidden_credential_terms
            .iter()
            .any(|term| has_segment(&name, term))
        {
            errors.push(format!(
                "{path}: credential '{name}' must use TOKEN or KEY instead of a forbidden credential term"
            ));
        }
        if looks_boolean(&name, policy) && !uses_boolean_prefix(&name, policy) {
            errors.push(format!(
                "{path}: Boolean configuration '{name}' must include an IS_, HAS_, CAN_, or SHOULD_ semantic segment"
            ));
        }
    }
    errors
}
