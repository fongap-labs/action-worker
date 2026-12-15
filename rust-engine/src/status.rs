//! Signed commit statuses.
//!
//! Statuses carry an HMAC-SHA256 attestation binding repository, commit,
//! context, state, description and target URL. A closed migration receipt is
//! accepted only for an individually verified pre-signing status.

use std::collections::{BTreeMap, BTreeSet};

use base64::Engine;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::policy::{PolicyError, PolicyResult};

const SIGNATURE: &str = r"(?:^| )\[(?:aw1:|aw2:([A-Za-z0-9_-]{1,12}):([1-9][0-9]{0,5}):)([A-Za-z0-9_-]{43})\]$";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Subject {
    pub repository: String,
    pub sha: String,
    pub context: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitStatus {
    pub repository: String,
    pub sha: String,
    pub state: String,
    pub context: String,
    pub description: String,
    pub target_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StatusSigningKeys {
    pub active: String,
    pub keys: BTreeMap<String, String>,
    pub legacy_tokens: Vec<String>,
}

fn contract(message: impl Into<String>) -> PolicyError {
    PolicyError::new(message, 65)
}

fn is_record(value: &Value) -> bool {
    value.is_object()
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn is_key_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 12
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn is_key(value: &str) -> bool {
    value.len() == 43
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn is_repository(value: &str) -> bool {
    crate::is_repository_name(value)
}

fn hex_digest(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn sha256(value: &[u8]) -> String {
    hex_digest(&Sha256::digest(value))
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut block = [0u8; 64];
    if key.len() > 64 {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(block.map(|byte| byte ^ 0x36));
    inner.update(data);
    let inner = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(block.map(|byte| byte ^ 0x5c));
    outer.update(inner);
    outer.finalize().into()
}

fn constant_time_equal(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter()
        .zip(right)
        .fold(0u8, |difference, (left, right)| difference | (left ^ right))
        == 0
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let month_prime = (month + 9) % 12;
    let day_of_year = (153 * month_prime + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

/// Parses an ISO-8601/RFC 3339 timestamp into milliseconds since the epoch.
/// GitHub timestamps and the migration policy both use this form.
pub fn parse_timestamp(value: &str) -> Option<i64> {
    let bytes = value.as_bytes();
    if bytes.len() < 20 || (bytes[10] != b'T' && bytes[10] != b't' && bytes[10] != b' ') {
        return None;
    }
    if bytes[4] != b'-' || bytes[7] != b'-' || bytes[13] != b':' || bytes[16] != b':' {
        return None;
    }
    let number = |range: std::ops::Range<usize>| -> Option<i64> {
        let part = value.get(range)?;
        if part.bytes().all(|byte| byte.is_ascii_digit()) {
            part.parse().ok()
        } else {
            None
        }
    };
    let year = number(0..4)?;
    let month = number(5..7)?;
    let day = number(8..10)?;
    let hour = number(11..13)?;
    let minute = number(14..16)?;
    let second = number(17..19)?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    let mut index = 19;
    let mut millis = 0i64;
    if bytes.get(index) == Some(&b'.') {
        index += 1;
        let start = index;
        while bytes.get(index).is_some_and(|byte| byte.is_ascii_digit()) {
            index += 1;
        }
        if index == start {
            return None;
        }
        let fraction = &value[start..index];
        let padded = format!("{fraction:0<3}");
        millis = padded[..3].parse().ok()?;
    }
    let offset_seconds = match bytes.get(index) {
        Some(b'Z' | b'z') => {
            index += 1;
            0
        }
        Some(sign @ (b'+' | b'-')) => {
            let sign = if *sign == b'-' { -1 } else { 1 };
            let offset_hour = number(index + 1..index + 3)?;
            let offset_minute = match bytes.get(index + 3) {
                Some(b':') => number(index + 4..index + 6)?,
                _ => number(index + 3..index + 5)?,
            };
            index += if bytes.get(index + 3) == Some(&b':') { 6 } else { 5 };
            sign * (offset_hour * 3600 + offset_minute * 60)
        }
        _ => return None,
    };
    if index != bytes.len() {
        return None;
    }
    let days = days_from_civil(year, month, day);
    Some(((days * 86_400 + hour * 3600 + minute * 60 + second) - offset_seconds) * 1000 + millis)
}

#[derive(Debug, Clone)]
pub struct Migration {
    pub cutoff: i64,
    pub fingerprints: BTreeSet<String>,
}

impl Migration {
    pub fn from_policy(value: &Value) -> PolicyResult<Self> {
        let cutoff = value
            .get("recorded_before")
            .and_then(Value::as_str)
            .and_then(parse_timestamp);
        let fingerprints = value.get("fingerprints").and_then(Value::as_array);
        if value.get("schema_version").and_then(Value::as_i64) != Some(1)
            || cutoff.is_none()
            || !fingerprints.is_some_and(|items| {
                items.iter().all(|item| {
                    item.as_str()
                        .is_some_and(|item| item.len() == 64 && item.bytes().all(|byte| byte.is_ascii_hexdigit()))
                })
            })
        {
            return Err(contract("::error::Invalid commit status migration receipts."));
        }
        Ok(Self {
            cutoff: cutoff.unwrap_or(0),
            fingerprints: fingerprints
                .unwrap_or(&Vec::new())
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect(),
        })
    }

    pub fn from_path(path: &str) -> PolicyResult<Self> {
        let raw = std::fs::read_to_string(path)
            .map_err(|_| contract("::error::Invalid commit status migration receipts."))?;
        let value: Value = serde_json::from_str(&raw)
            .map_err(|_| contract("::error::Invalid commit status migration receipts."))?;
        Self::from_policy(&value)
    }
}

pub fn parse_status_signing_keys(raw: &str) -> PolicyResult<Option<StatusSigningKeys>> {
    if raw.is_empty() {
        return Ok(None);
    }
    let value: Value =
        serde_json::from_str(raw).map_err(|_| contract("Invalid AW_STATUS_KEYRING JSON."))?;
    let keys = value.get("keys").and_then(Value::as_object);
    let legacy = value.get("legacy_tokens").and_then(Value::as_array);
    let active = text(&value, "active");
    let valid = is_record(&value)
        && value.get("schema_version").and_then(Value::as_i64) == Some(1)
        && is_key_id(active)
        && keys.is_some_and(|keys| {
            keys.get(active).and_then(Value::as_str).is_some()
                && keys.iter().all(|(id, key)| {
                    is_key_id(id) && key.as_str().is_some_and(|key| is_key(key))
                })
        })
        && legacy.is_some_and(|items| {
            items
                .iter()
                .all(|item| item.as_str().is_some_and(|item| !item.is_empty()))
        });
    if !valid {
        return Err(contract("Invalid AW_STATUS_KEYRING keyring."));
    }
    Ok(Some(StatusSigningKeys {
        active: active.to_string(),
        keys: keys
            .unwrap_or(&serde_json::Map::new())
            .iter()
            .filter_map(|(id, key)| key.as_str().map(|key| (id.clone(), key.to_string())))
            .collect(),
        legacy_tokens: legacy
            .unwrap_or(&Vec::new())
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect(),
    }))
}

#[allow(clippy::too_many_arguments)]
pub fn publish_signed_status(
    authority: &StatusAuthority,
    client: &crate::github::GithubClient,
    repository: &str,
    sha: &str,
    context: &str,
    state: &str,
    description: &str,
    target_url: &str,
    attempt: &str,
) -> PolicyResult<()> {
    let signed = authority.sign(
        &CommitStatus {
            repository: repository.to_string(),
            sha: sha.to_string(),
            state: state.to_string(),
            context: context.to_string(),
            description: description.to_string(),
            target_url: target_url.to_string(),
        },
        attempt,
    )?;
    let mut body = serde_json::json!({
        "state": state,
        "context": context,
        "description": signed
    });
    if !target_url.is_empty() {
        body["target_url"] = serde_json::json!(target_url);
    }
    client
        .request(
            "POST",
            &format!("repos/{repository}/statuses/{sha}"),
            Some(&body),
        )
        .map_err(|error| PolicyError::new(error.message, 65))?;
    Ok(())
}

pub fn generate_signing_key() -> PolicyResult<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes)
        .map_err(|_| PolicyError::new("Signing key generation failed.", 1))?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

fn validate_signing_keys(keys: &StatusSigningKeys) -> PolicyResult<()> {
    let value = serde_json::json!({
        "schema_version": 1,
        "active": keys.active,
        "keys": keys.keys,
        "legacy_tokens": keys.legacy_tokens
    });
    parse_status_signing_keys(&value.to_string()).map(|_| ())
}

pub fn prepare_status_signing_keys(
    raw: &str,
    desired_id: &str,
    legacy_token: &str,
    generate: &mut dyn FnMut() -> PolicyResult<String>,
) -> PolicyResult<(StatusSigningKeys, bool)> {
    if !is_key_id(desired_id) {
        return Err(PolicyError::new(
            "Signing bootstrap requires a valid key ID.",
            77,
        ));
    }
    let existing = parse_status_signing_keys(raw)?;
    let mut legacy_tokens = existing
        .as_ref()
        .map(|keys| keys.legacy_tokens.clone())
        .unwrap_or_default();
    if !legacy_token.is_empty() && !legacy_tokens.iter().any(|item| item == legacy_token) {
        legacy_tokens.push(legacy_token.to_string());
    }
    if let Some(existing) = &existing {
        if existing.active == desired_id && legacy_tokens.len() == existing.legacy_tokens.len() {
            return Ok((existing.clone(), false));
        }
        if existing.active == desired_id {
            let mut keys = existing.clone();
            keys.legacy_tokens = legacy_tokens;
            validate_signing_keys(&keys)?;
            return Ok((keys, true));
        }
        if existing.keys.contains_key(desired_id) {
            return Err(PolicyError::new(
                "Refusing to reactivate an old signing key ID.",
                65,
            ));
        }
    }
    let mut keys = existing.map(|keys| keys.keys).unwrap_or_default();
    keys.insert(desired_id.to_string(), generate()?);
    let keys = StatusSigningKeys {
        active: desired_id.to_string(),
        keys,
        legacy_tokens,
    };
    validate_signing_keys(&keys)?;
    Ok((keys, true))
}

pub fn signing_snapshot_is_fresh(
    raw: &str,
    metadata: Option<&Value>,
    run_created_at: &str,
) -> PolicyResult<bool> {
    let queued = parse_timestamp(run_created_at)
        .ok_or_else(|| PolicyError::new("Cannot establish signing bootstrap queue time.", 75))?;
    let Some(metadata) = metadata else {
        return Ok(raw.is_empty());
    };
    let updated = metadata
        .get("updated_at")
        .and_then(Value::as_str)
        .and_then(parse_timestamp);
    if metadata.get("name").and_then(Value::as_str) != Some("AW_STATUS_KEYRING") || updated.is_none() {
        return Err(PolicyError::new("Invalid signing secret metadata.", 75));
    }
    Ok(!raw.is_empty() && updated.unwrap_or(i64::MAX) < queued)
}

pub fn report_signing_secret_access_error(error: PolicyError, repository: &str) -> PolicyError {
    let is_forbidden = (error.message.contains("HTTP 403") || error.message.contains("status 403"))
        && !regex::Regex::new(r"(?i)rate limit exceeded|secondary rate limit|abuse detection")
            .expect("rate limit")
            .is_match(&error.message);
    if !is_forbidden {
        return error;
    }
    PolicyError::new(
        format!(
            "::error::Cannot manage Actions Secret AW_STATUS_KEYRING in {repository} (HTTP 403). The protected admin-ops credential must have repository Secrets: Read and write permission; any GitHub App installation must also approve this grant. Keep AW_STATUS_TOKEN legacy verification until bootstrap succeeds."
        ),
        77,
    )
}

fn status_message(status: &CommitStatus) -> String {
    serde_json::to_string(&Value::Array(vec![
        Value::String("action-worker-status-v1".to_string()),
        Value::String(status.repository.to_lowercase()),
        Value::String(status.sha.to_lowercase()),
        Value::String(status.context.clone()),
        Value::String(status.state.clone()),
        Value::String(status.description.clone()),
        Value::String(status.target_url.clone()),
    ]))
    .unwrap_or_default()
}

fn attestation_fingerprint(status: &Value, subject: &Subject) -> Option<String> {
    if text(status, "state") != "success"
        || !status.get("id").is_some_and(Value::is_number)
        || status.get("id").and_then(Value::as_f64).unwrap_or(0.0) <= 0.0
        || text(status, "context") != subject.context
        || status.get("description").and_then(Value::as_str).is_none()
        || status.get("target_url").and_then(Value::as_str).is_none()
        || !status
            .get("created_at")
            .and_then(Value::as_str)
            .and_then(parse_timestamp)
            .is_some()
    {
        return None;
    }
    let payload = serde_json::to_string(&Value::Array(vec![
        Value::String("action-worker-status-migration-v1".to_string()),
        Value::String(subject.repository.to_lowercase()),
        Value::String(subject.sha.to_lowercase()),
        Value::String(subject.context.clone()),
        Value::String(text(status, "state").to_string()),
        Value::String(text(status, "description").to_string()),
        Value::String(text(status, "target_url").to_string()),
        status.get("id").cloned().unwrap_or(Value::Null),
        Value::String(text(status, "created_at").to_string()),
    ]))
    .ok()?;
    Some(sha256(payload.as_bytes()))
}

pub struct StatusAuthority {
    pub migration: Migration,
    pub keyring: Option<StatusSigningKeys>,
}

impl StatusAuthority {
    pub fn new(migration: Migration, keyring: Option<StatusSigningKeys>) -> Self {
        Self { migration, keyring }
    }

    pub fn from_env() -> PolicyResult<Self> {
        let migration = Migration::from_path("policies/status-migration.json")?;
        let keyring = parse_status_signing_keys(
            &std::env::var("AW_STATUS_KEYRING").unwrap_or_default(),
        )?;
        Ok(Self::new(migration, keyring))
    }

    fn has_migration_receipt(&self, status: &Value, subject: &Subject) -> bool {
        let created = text(status, "created_at");
        let Some(created_at) = parse_timestamp(created) else {
            return false;
        };
        if text(status, "state") != "success"
            || !status.get("id").is_some_and(Value::is_number)
            || status.get("id").and_then(Value::as_f64).unwrap_or(0.0) <= 0.0
            || created_at >= self.migration.cutoff
        {
            return false;
        }
        let fingerprint = attestation_fingerprint(status, subject).unwrap_or_default();
        self.migration.fingerprints.contains(&fingerprint)
    }

    fn has_approved_fingerprint(
        &self,
        status: &Value,
        subject: &Subject,
        approved: Option<&str>,
    ) -> bool {
        approved.is_some_and(|approved| {
            approved.len() == 64
                && approved.bytes().all(|byte| byte.is_ascii_hexdigit())
                && attestation_fingerprint(status, subject).as_deref() == Some(approved)
        })
    }

    pub fn original_status_description(value: &Value) -> String {
        let description = text(value, "description");
        if description.is_empty() {
            return String::new();
        }
        let pattern = regex::Regex::new(SIGNATURE).expect("status signature");
        match pattern.find(description) {
            Some(found) => description[..found.start()].trim_end().to_string(),
            None => String::new(),
        }
    }

    pub fn sign(&self, status: &CommitStatus, attempt: &str) -> PolicyResult<String> {
        let keys = self.keyring.as_ref().ok_or_else(|| {
            PolicyError::new(
                "::error::AW_STATUS_KEYRING is required to sign commit statuses.",
                77,
            )
        })?;
        if !attempt.bytes().next().is_some_and(|byte| (b'1'..=b'9').contains(&byte))
            || attempt.len() > 6
            || !attempt.bytes().all(|byte| byte.is_ascii_digit())
        {
            return Err(contract("Invalid GitHub run attempt for status signing."));
        }
        let prefix = format!("aw2:{}:{attempt}:", keys.active);
        let suffix_length = format!(" [{prefix}]").len() + 43;
        let description = status
            .description
            .trim_end()
            .chars()
            .take(140usize.saturating_sub(suffix_length))
            .collect::<String>()
            .trim_end()
            .to_string();
        if description.is_empty() {
            return Err(PolicyError::new(
                "::error::Commit status description is empty after signing.",
                64,
            ));
        }
        let signed_status = CommitStatus {
            description: description.clone(),
            ..status.clone()
        };
        let payload = serde_json::to_string(&Value::Array(vec![
            Value::String("action-worker-status-v2".to_string()),
            Value::String(keys.active.clone()),
            Value::from(attempt.parse::<u64>().unwrap_or(0)),
            Value::String(status_message(&signed_status)),
        ]))
        .unwrap_or_default();
        let key = keys.keys.get(&keys.active).cloned().unwrap_or_default();
        let digest = hmac_sha256(key.as_bytes(), payload.as_bytes());
        Ok(format!(
            "{description} [{prefix}{}]",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)
        ))
    }

    pub fn validate(
        &self,
        value: &Value,
        subject: &Subject,
        approved: Option<&str>,
    ) -> bool {
        if !is_repository(&subject.repository) || !is_sha(&subject.sha) || !is_record(value) {
            return false;
        }
        let state = text(value, "state");
        if !matches!(state, "pending" | "success" | "failure" | "error")
            || text(value, "context") != subject.context
            || value.get("description").and_then(Value::as_str).is_none()
        {
            return false;
        }
        let description = text(value, "description");
        let pattern = regex::Regex::new(SIGNATURE).expect("status signature");
        let Some(found) = pattern.captures(description) else {
            return self.has_migration_receipt(value, subject)
                || self.has_approved_fingerprint(value, subject, approved);
        };
        let signed_description = description[..found.get(0).map(|item| item.start()).unwrap_or(0)]
            .trim_end()
            .to_string();
        let status = CommitStatus {
            repository: subject.repository.clone(),
            sha: subject.sha.clone(),
            context: subject.context.clone(),
            state: state.to_string(),
            description: signed_description,
            target_url: text(value, "target_url").to_string(),
        };
        let key_id = found.get(1).map(|item| item.as_str()).unwrap_or("");
        let actual = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(found.get(3).map(|item| item.as_str()).unwrap_or(""))
            .unwrap_or_default();
        let attempt = found.get(2).map(|item| item.as_str()).unwrap_or("0");
        let check = |key: &str, version: &str| {
            let payload = status_message(&status);
            let signed = if version == "aw2" {
                serde_json::to_string(&Value::Array(vec![
                    Value::String("action-worker-status-v2".to_string()),
                    Value::String(key_id.to_string()),
                    Value::from(attempt.parse::<u64>().unwrap_or(0)),
                    Value::String(payload),
                ]))
                .unwrap_or_default()
            } else {
                payload
            };
            let expected = hmac_sha256(key.as_bytes(), signed.as_bytes());
            constant_time_equal(&actual, &expected)
        };
        let keys = self.keyring.as_ref();
        if !key_id.is_empty() {
            let matched = keys
                .and_then(|keys| keys.keys.get(key_id))
                .is_some_and(|key| check(key, "aw2"));
            return matched || self.has_approved_fingerprint(value, subject, approved);
        }
        let legacy = keys
            .map(|keys| keys.legacy_tokens.iter().any(|key| check(key, "aw1")))
            .unwrap_or(false);
        legacy || self.has_approved_fingerprint(value, subject, approved)
    }

    pub fn run_attempt(value: &Value) -> Option<u64> {
        let pattern = regex::Regex::new(SIGNATURE).expect("status signature");
        let description = text(value, "description");
        let found = pattern.captures(description)?;
        let _key = found.get(1)?;
        let attempt = found.get(2)?;
        attempt.as_str().parse().ok()
    }

    pub fn latest_attested(
        &self,
        response: &Value,
        subject: &Subject,
        approved: Option<&str>,
    ) -> Option<Value> {
        let statuses = response.get("statuses").and_then(Value::as_array)?;
        let mut matching: Vec<&Value> = statuses
            .iter()
            .filter(|status| is_record(status) && text(status, "context") == subject.context)
            .collect();
        matching.sort_by(|left, right| {
            text(right, "created_at").cmp(text(left, "created_at"))
        });
        matching
            .into_iter()
            .next()
            .filter(|status| self.validate(status, subject, approved))
            .cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn hmac_matches_the_rfc_4231_vector() {
        let digest = hmac_sha256(
            b"key",
            b"The quick brown fox jumps over the lazy dog",
        );
        assert_eq!(
            hex_digest(&digest),
            "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8"
        );
    }

    #[test]
    fn timestamps_parse_and_reject_malformed_values() {
        assert_eq!(parse_timestamp("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_timestamp("2026-11-03T21:29:15Z"), Some(1793741355000));
        assert_eq!(parse_timestamp("2026-11-03T22:29:15+01:00"), Some(1793741355000));
        assert_eq!(parse_timestamp("2026-11-03T21:29:15.250Z"), Some(1793741355250));
        assert_eq!(parse_timestamp("not-a-date"), None);
        assert_eq!(parse_timestamp("2026-13-03T21:29:15Z"), None);
    }

    fn keys() -> Option<StatusSigningKeys> {
        parse_status_signing_keys(
            &json!({
                "schema_version": 1,
                "active": "k1",
                "keys": {"k1": "a".repeat(43)},
                "legacy_tokens": []
            })
            .to_string(),
        )
        .unwrap()
    }

    fn authority() -> StatusAuthority {
        let migration = Migration::from_policy(&json!({
            "schema_version": 1,
            "recorded_before": "2026-11-03T21:29:15Z",
            "fingerprints": []
        }))
        .unwrap();
        StatusAuthority::new(migration, keys())
    }

    fn signed_value() -> Value {
        let authority = authority();
        let status = CommitStatus {
            repository: "fongap-labs/example".to_string(),
            sha: "a".repeat(40),
            state: "success".to_string(),
            context: "PR Governance".to_string(),
            description: "gate passed".to_string(),
            target_url: "https://github.com/fongap-labs/action-worker/actions/runs/1".to_string(),
        };
        let description = authority.sign(&status, "2").unwrap();
        json!({
            "state": "success",
            "id": 7,
            "context": "PR Governance",
            "description": description,
            "target_url": status.target_url,
            "created_at": "2026-11-04T00:00:00Z"
        })
    }

    fn subject() -> Subject {
        Subject {
            repository: "fongap-labs/example".to_string(),
            sha: "a".repeat(40),
            context: "PR Governance".to_string(),
        }
    }

    #[test]
    fn signed_statuses_round_trip_and_tampering_is_rejected() {
        let authority = authority();
        let value = signed_value();
        assert!(authority.validate(&value, &subject(), None));
        assert_eq!(StatusAuthority::run_attempt(&value), Some(2));
        assert_eq!(
            StatusAuthority::original_status_description(&value),
            "gate passed"
        );
        let mut tampered = value.clone();
        tampered["description"] = json!(format!(
            "{} [aw2:k1:2:{}]",
            "gate passed",
            "b".repeat(43)
        ));
        assert!(!authority.validate(&tampered, &subject(), None));
        assert!(!authority.validate(&value, &Subject { context: "CI Evidence".to_string(), ..subject() }, None));
    }

    #[test]
    fn signing_keyring_is_prepared_without_reactivating_old_ids() {
        let key = "b".repeat(43);
        let (keys, changed) =
            prepare_status_signing_keys("", "k1", "legacy", &mut || Ok(key.clone())).unwrap();
        assert!(changed);
        assert_eq!(keys.active, "k1");
        assert_eq!(keys.legacy_tokens, ["legacy"]);
        let raw = json!({
            "schema_version": 1,
            "active": "k1",
            "keys": {"k1": "a".repeat(43), "old": "c".repeat(43)},
            "legacy_tokens": []
        })
        .to_string();
        assert!(!prepare_status_signing_keys(&raw, "k1", "", &mut || Ok(key.clone()))
            .unwrap()
            .1);
        let (keys, changed) =
            prepare_status_signing_keys(&raw, "k1", "legacy", &mut || Ok(key.clone())).unwrap();
        assert!(changed);
        assert_eq!(keys.legacy_tokens, ["legacy"]);
        assert!(prepare_status_signing_keys(&raw, "old", "", &mut || Ok(key.clone())).is_err());
    }

    #[test]
    fn signing_snapshot_freshness_follows_the_queued_run() {
        assert!(signing_snapshot_is_fresh("", None, "2026-01-01T00:00:00Z").unwrap());
        assert!(!signing_snapshot_is_fresh("key", None, "2026-01-01T00:00:00Z").unwrap());
        let before = json!({"name": "AW_STATUS_KEYRING", "updated_at": "2025-12-31T00:00:00Z"});
        let after = json!({"name": "AW_STATUS_KEYRING", "updated_at": "2026-01-02T00:00:00Z"});
        assert!(signing_snapshot_is_fresh("key", Some(&before), "2026-01-01T00:00:00Z").unwrap());
        assert!(!signing_snapshot_is_fresh("key", Some(&after), "2026-01-01T00:00:00Z").unwrap());
        assert_eq!(
            signing_snapshot_is_fresh("key", Some(&json!({"name": "other"})), "2026-01-01T00:00:00Z")
                .unwrap_err()
                .code,
            75
        );
        assert_eq!(
            signing_snapshot_is_fresh("key", None, "not-a-date").unwrap_err().code,
            75
        );
    }

    #[test]
    fn signing_secret_permission_errors_map_to_the_admin_scope() {
        let mapped = report_signing_secret_access_error(
            PolicyError::new("gh: Resource not accessible (HTTP 403)", 1),
            "fongap-labs/action-worker",
        );
        assert_eq!(mapped.code, 77);
        assert!(mapped.message.contains("AW_STATUS_TOKEN legacy verification"));
        for original in [
            PolicyError::new("gh: API rate limit exceeded (HTTP 403)", 1),
            PolicyError::new("gh: secondary rate limit (HTTP 403)", 1),
            PolicyError::new("gh: Not Found (HTTP 404)", 1),
            PolicyError::new("connection refused", 1),
        ] {
            assert_eq!(
                report_signing_secret_access_error(original.clone(), "r"),
                original
            );
        }
    }

    #[test]
    fn malformed_keyrings_are_rejected() {
        assert!(parse_status_signing_keys("").unwrap().is_none());
        for invalid in [
            "not-json",
            &json!({"schema_version": 2}).to_string(),
            &json!({"schema_version": 1, "active": "k1", "keys": {"k1": "short"}, "legacy_tokens": []}).to_string(),
            &json!({"schema_version": 1, "active": "missing", "keys": {}, "legacy_tokens": []}).to_string(),
        ] {
            assert!(parse_status_signing_keys(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn latest_attested_status_ignores_older_and_untrusted_entries() {
        let authority = authority();
        let value = signed_value();
        let response = json!({"statuses": [
            value.clone(),
            {"state": "success", "context": "PR Governance", "description": "unsigned", "created_at": "2026-11-05T00:00:00Z"}
        ]});
        assert!(authority.latest_attested(&response, &subject(), None).is_none());
        let response = json!({"statuses": [value.clone()]});
        assert_eq!(authority.latest_attested(&response, &subject(), None), Some(value));
    }
}
