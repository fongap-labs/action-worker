//! Follow pin manifests and in-place pin edits.
//!
//! A pin names a file, a key inside it, and the kind of value. JSON keys are
//! JSON Pointers; TOML keys are dotted paths. Files are edited one occurrence
//! at a time and every edit is checked against a re-parse of the whole file.

use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

pub const MAX_PINS: usize = 32;
pub const MAX_KEY_LENGTH: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FollowPin {
    pub path: String,
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FollowManifest {
    pub upstream_repository: String,
    pub upstream_release_key: String,
    pub pins: Vec<FollowPin>,
    pub lockfile: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PinEdit {
    pub key: String,
    pub kind: String,
    pub to: String,
}

fn error(message: impl Into<String>) -> PolicyError {
    PolicyError::new(message, 65)
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn exact_keys(object: &serde_json::Map<String, Value>, expected: &[&str], label: &str) -> PolicyResult<()> {
    let mut actual: Vec<&str> = object.keys().map(String::as_str).collect();
    actual.sort_unstable();
    let mut wanted = expected.to_vec();
    wanted.sort_unstable();
    if actual != wanted {
        return Err(error(format!("{label} keys are invalid.")));
    }
    Ok(())
}

pub fn parse_follow_manifest(value: &Value) -> PolicyResult<FollowManifest> {
    let object = value
        .as_object()
        .ok_or_else(|| error("Follow manifest must be a JSON object."))?;
    for key in object.keys() {
        if !["lockfile", "pins", "upstream"].contains(&key.as_str()) {
            return Err(error(format!("Follow manifest has an unknown key: {key}.")));
        }
    }
    let upstream = object
        .get("upstream")
        .filter(|upstream| upstream.is_object())
        .ok_or_else(|| error("Follow manifest upstream must be an object."))?;
    exact_keys(
        upstream.as_object().unwrap_or(&serde_json::Map::new()),
        &["release_key", "repository"],
        "Follow manifest upstream",
    )?;
    let repository = text(upstream, "repository");
    let release_key = text(upstream, "release_key");
    let key_ok = !release_key.is_empty()
        && release_key.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        });
    if !crate::is_repository_name(repository) || !key_ok {
        return Err(error("Follow manifest upstream is invalid."));
    }
    let raw_pins = object
        .get("pins")
        .and_then(Value::as_array)
        .filter(|pins| !pins.is_empty() && pins.len() <= MAX_PINS)
        .ok_or_else(|| error(format!("Follow manifest must declare between 1 and {MAX_PINS} pins.")))?;
    let mut seen = std::collections::BTreeSet::new();
    let mut pins = Vec::new();
    for raw in raw_pins {
        let pin = raw
            .as_object()
            .ok_or_else(|| error("Follow pin must be an object."))?;
        exact_keys(pin, &["key", "path", "value"], "Follow pin")?;
        let path = text(raw, "path");
        let key = text(raw, "key");
        let kind = text(raw, "value");
        if !crate::product::is_repository_relative_path(path)
            || key.is_empty()
            || key.len() > MAX_KEY_LENGTH
            || (kind != "commit" && kind != "version")
        {
            return Err(error("Follow pin is invalid."));
        }
        pin_format(path)?;
        let identity = format!("{path}\n{key}");
        if !seen.insert(identity.clone()) {
            return Err(error(format!("Follow pin is declared twice: {path} {key}.")));
        }
        pins.push(FollowPin {
            path: path.to_string(),
            key: key.to_string(),
            value: kind.to_string(),
        });
    }
    if object.get("lockfile").is_some_and(|lockfile| lockfile.as_str() != Some("uv")) {
        return Err(error("Follow manifest lockfile must be \"uv\" when declared."));
    }
    Ok(FollowManifest {
        upstream_repository: repository.to_string(),
        upstream_release_key: release_key.to_string(),
        pins,
        lockfile: object
            .get("lockfile")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

pub fn pin_format(path: &str) -> PolicyResult<&'static str> {
    if path.ends_with(".json") {
        Ok("json")
    } else if path.ends_with(".toml") {
        Ok("toml")
    } else {
        Err(error(format!(
            "Follow pin file must be a .json or .toml file: {path}."
        )))
    }
}

pub fn is_pin_value_of(kind: &str, value: &Value) -> bool {
    let Some(text) = value.as_str() else {
        return false;
    };
    if kind == "commit" {
        return text.len() == 40
            && text
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
    }
    regex::Regex::new(
        r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$",
    )
    .expect("semver")
    .is_match(text)
}

pub fn parse_document(format: &str, text: &str, path: &str) -> PolicyResult<Value> {
    if format == "json" {
        serde_json::from_str(text)
            .map_err(|_| error(format!("Follow pin file is not valid JSON: {path}.")))
    } else {
        let parsed: toml::Value = toml::from_str(text)
            .map_err(|_| error(format!("Follow pin file is not valid TOML: {path}.")))?;
        serde_json::to_value(parsed)
            .map_err(|_| error(format!("Follow pin file is not valid TOML: {path}.")))
    }
}

pub fn segments_of(format: &str, key: &str, path: &str) -> PolicyResult<Vec<String>> {
    if format == "json" {
        if !key.starts_with('/') || key == "/" {
            return Err(error(format!(
                "Follow pin key must be a JSON Pointer in {path}: {key}."
            )));
        }
        return Ok(key[1..]
            .split('/')
            .map(|segment| segment.replace("~1", "/").replace("~0", "~"))
            .collect());
    }
    let segments: Vec<String> = key.split('.').map(str::to_string).collect();
    if segments.iter().any(|segment| {
        segment.is_empty()
            || !segment
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    }) {
        return Err(error(format!(
            "Follow pin key must be a dotted TOML path in {path}: {key}."
        )));
    }
    Ok(segments)
}

fn get_at(document: &Value, segments: &[String]) -> Value {
    let mut current = document;
    for segment in segments {
        let Some(next) = current.as_object().and_then(|object| object.get(segment)) else {
            return Value::Null;
        };
        current = next;
    }
    current.clone()
}

fn set_at(document: &Value, segments: &[String], value: &str) -> Value {
    let mut copy = document.clone();
    let mut current = &mut copy;
    for segment in &segments[..segments.len().saturating_sub(1)] {
        if !current.is_object() {
            *current = Value::Object(serde_json::Map::new());
        }
        current = current
            .as_object_mut()
            .unwrap()
            .entry(segment.clone())
            .or_insert(Value::Null);
    }
    if let (Some(last), Some(object)) = (segments.last(), current.as_object_mut()) {
        object.insert(last.clone(), Value::String(value.to_string()));
    }
    copy
}

pub fn same_value(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| same_value(left, right))
        }
        (Value::Object(left), Value::Object(right)) => {
            let mut keys: Vec<&String> = left.keys().collect();
            let mut other: Vec<&String> = right.keys().collect();
            keys.sort();
            other.sort();
            keys == other
                && keys
                    .iter()
                    .all(|key| same_value(&left[*key], &right[*key]))
        }
        (Value::Number(left), Value::Number(right)) => left.as_f64() == right.as_f64(),
        _ => left == right,
    }
}

fn changed_segments(left: &Value, right: &Value, prefix: &[String]) -> Vec<Vec<String>> {
    if let (Value::Object(left), Value::Object(right)) = (left, right) {
        let mut keys: Vec<&String> = left.keys().chain(right.keys()).collect();
        keys.sort();
        keys.dedup();
        let mut changed = Vec::new();
        for key in keys {
            let mut next = prefix.to_vec();
            next.push(key.clone());
            match (left.get(key), right.get(key)) {
                (Some(left), Some(right)) => changed.extend(changed_segments(left, right, &next)),
                _ => changed.push(next),
            }
        }
        return changed;
    }
    if same_value(left, right) {
        Vec::new()
    } else {
        vec![prefix.to_vec()]
    }
}

fn signature(segments: &[String]) -> String {
    serde_json::to_string(segments).unwrap_or_default()
}

fn quoted_occurrences(text: &str, value: &str, format: &str) -> Vec<(usize, char)> {
    let quotes: &[char] = if format == "json" { &['"'] } else { &['"', '\''] };
    let mut found = Vec::new();
    for quote in quotes {
        let needle = format!("{quote}{value}{quote}");
        let mut start = 0;
        while let Some(index) = text[start..].find(&needle) {
            let absolute = start + index;
            found.push((absolute, *quote));
            start = absolute + needle.len();
        }
    }
    found
}

/// Applies pin edits to one file's text. Each edit must find exactly one quoted
/// occurrence whose replacement changes only the declared key; the final file
/// must change only the declared keys. The text is never re-serialized.
pub fn edit_pin_file(path: &str, text: &str, edits: &[PinEdit]) -> PolicyResult<String> {
    let format = pin_format(path)?;
    let original = parse_document(format, text, path)?;
    let mut expected = original.clone();
    let mut current = text.to_string();
    let mut declared: Vec<String> = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    for edit in edits {
        let segments = segments_of(format, &edit.key, path)?;
        let identity = signature(&segments);
        if !seen.insert(identity.clone()) {
            return Err(error(format!(
                "Follow pin is declared twice in {path}: {}.",
                edit.key
            )));
        }
        let from = get_at(&original, &segments);
        if !is_pin_value_of(&edit.kind, &from) {
            return Err(error(format!(
                "Follow pin {} in {path} must hold a single {} string.",
                edit.key, edit.kind
            )));
        }
        if !is_pin_value_of(&edit.kind, &Value::String(edit.to.clone())) {
            return Err(error(format!(
                "New {} value for {} in {path} is invalid.",
                edit.kind, edit.key
            )));
        }
        let from_text = from.as_str().unwrap_or("");
        if from_text == edit.to {
            continue;
        }
        let next = set_at(&expected, &segments, &edit.to);
        let matches: Vec<(usize, char)> = quoted_occurrences(&current, from_text, format)
            .into_iter()
            .filter(|(index, quote)| {
                let replaced = format!(
                    "{}{}{}{}{}",
                    &current[..*index],
                    quote,
                    edit.to,
                    quote,
                    &current[index + from_text.len() + 2..]
                );
                parse_document(format, &replaced, path)
                    .map(|document| same_value(&document, &next))
                    .unwrap_or(false)
            })
            .collect();
        if matches.is_empty() {
            return Err(error(format!(
                "No occurrence of the current value of {} in {path} changes only that key.",
                edit.key
            )));
        }
        if matches.len() > 1 {
            return Err(error(format!(
                "{} occurrences of the current value of {} in {path} change only that key; the edit is ambiguous.",
                matches.len(),
                edit.key
            )));
        }
        let (index, quote) = matches[0];
        current = format!(
            "{}{}{}{}{}",
            &current[..index],
            quote,
            edit.to,
            quote,
            &current[index + from_text.len() + 2..]
        );
        expected = next;
        declared.push(identity);
    }
    let final_document = parse_document(format, &current, path)?;
    if !same_value(&final_document, &expected) {
        return Err(error(format!(
            "Follow pin file {path} does not match the expected edits."
        )));
    }
    let mut changed: Vec<String> = changed_segments(&original, &final_document, &[])
        .iter()
        .map(|segments| signature(segments))
        .collect();
    changed.sort();
    declared.sort();
    if changed != declared {
        return Err(error(format!(
            "Follow pin edit in {path} changed keys that were not declared: {}.",
            changed.join(", ")
        )));
    }
    Ok(current)
}

pub fn pin_value_at(path: &str, text: &str, key: &str) -> PolicyResult<Value> {
    let format = pin_format(path)?;
    let document = parse_document(format, text, path)?;
    Ok(get_at(&document, &segments_of(format, key, path)?))
}

pub fn group_pin_edits(pins: &[FollowPin], value_for: &dyn Fn(&FollowPin) -> String) -> std::collections::BTreeMap<String, Vec<PinEdit>> {
    let mut groups: std::collections::BTreeMap<String, Vec<PinEdit>> = std::collections::BTreeMap::new();
    for pin in pins {
        groups.entry(pin.path.clone()).or_default().push(PinEdit {
            key: pin.key.clone(),
            kind: pin.value.clone(),
            to: value_for(pin),
        });
    }
    groups
}

fn semver_tag(value: &str) -> bool {
    regex::Regex::new(
        r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$",
    )
    .expect("semver")
    .is_match(value)
}

fn get_or_null(reader: &dyn crate::github::GithubRead, path: &str) -> PolicyResult<Option<Value>> {
    match reader.get(path) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.is_missing() => Ok(None),
        Err(error) => Err(PolicyError::new(error.message, 65)),
    }
}

pub fn resolve_tag_commit(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    tag: &str,
) -> PolicyResult<Option<String>> {
    let Some(reference) = get_or_null(reader, &format!("repos/{repository}/git/ref/tags/{tag}"))?
    else {
        return Ok(None);
    };
    let object = reference.get("object").unwrap_or(&Value::Null);
    let kind = text(object, "type");
    let sha = text(object, "sha");
    if !crate::is_full_sha(sha) {
        return Err(error(format!("Tag object is invalid in {repository}: {tag}.")));
    }
    if kind == "commit" {
        return Ok(Some(sha.to_string()));
    }
    if kind != "tag" {
        return Err(error(format!(
            "Tag {tag} in {repository} points to an unexpected object type."
        )));
    }
    let annotated = reader
        .get(&format!("repos/{repository}/git/tags/{sha}"))
        .map_err(|e| PolicyError::new(e.message, 65))?;
    let target = annotated.get("object").unwrap_or(&Value::Null);
    if text(target, "type") != "commit" || !crate::is_full_sha(text(target, "sha")) {
        return Err(error(format!(
            "Annotated tag {tag} in {repository} must point to a commit."
        )));
    }
    Ok(Some(text(target, "sha").to_string()))
}

/// A release exists for the tag and is not a draft. The tag alone is not a
/// published release.
pub fn is_published_release(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    tag: &str,
    release_key: &str,
) -> PolicyResult<bool> {
    let release = get_or_null(reader, &format!("repos/{repository}/releases/tags/{tag}"))?;
    Ok(release.is_some_and(|release| {
        let legacy = tag.starts_with(&format!("{release_key}-v"));
        let product = text(&release, "body").lines().any(|line| line == format!("Product: {release_key}"));
        release.get("draft").and_then(Value::as_bool) == Some(false) && (legacy || product)
    }))
}

pub fn is_pin_published(
    reader: &dyn crate::github::GithubRead,
    upstream: &str,
    release_key: &str,
    kind: &str,
    value: &str,
) -> PolicyResult<bool> {
    if kind == "version" {
        for tag in [format!("v{value}"), format!("{release_key}-v{value}")] {
            if resolve_tag_commit(reader, upstream, &tag)?.is_some()
                && is_published_release(reader, upstream, &tag, release_key)? {
                return Ok(true);
            }
        }
        return Ok(false);
    }
    for prefix in ["v".to_string(), format!("{release_key}-v")] {
    let refs = get_or_null(reader, &format!("repos/{upstream}/git/matching-refs/tags/{prefix}"))?;
    for reference in refs.as_ref().and_then(Value::as_array).cloned().unwrap_or_default() {
        let name = text(&reference, "ref")
            .strip_prefix("refs/tags/")
            .unwrap_or("")
            .to_string();
        if !name.starts_with(&prefix) {
            continue;
        }
        if !semver_tag(&name[prefix.len()..]) {
            continue;
        }
        let commit = resolve_tag_commit(reader, upstream, &name)?;
        if commit.as_deref() == Some(value) && is_published_release(reader, upstream, &name, release_key)? {
            return Ok(true);
        }
    }
    }
    Ok(false)
}

/// Repository files are read at one commit; the path is repository-relative and
/// never executed.
pub fn read_file_at(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    path: &str,
    sha: &str,
    max_bytes: usize,
) -> PolicyResult<Option<String>> {
    use base64::Engine;
    if !crate::product::is_repository_relative_path(path) {
        return Err(error(format!("Repository path is invalid: {path}.")));
    }
    let encoded = path
        .split('/')
        .map(|segment| {
            let mut output = String::new();
            for byte in segment.bytes() {
                if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
                    output.push(byte as char);
                } else {
                    output.push_str(&format!("%{byte:02X}"));
                }
            }
            output
        })
        .collect::<Vec<String>>()
        .join("/");
    let Some(response) =
        get_or_null(reader, &format!("repos/{repository}/contents/{encoded}?ref={sha}"))?
    else {
        return Ok(None);
    };
    let content = response.get("content").and_then(Value::as_str);
    if response.get("encoding").and_then(Value::as_str) != Some("base64") || content.is_none() {
        return Err(error(format!(
            "GitHub contents response is invalid: {repository}/{path}."
        )));
    }
    let compact: String = content
        .unwrap_or("")
        .chars()
        .filter(|character| !character.is_whitespace())
        .collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .map_err(|_| {
            error(format!(
                "GitHub contents response is invalid: {repository}/{path}."
            ))
        })?;
    let text = String::from_utf8_lossy(&bytes).to_string();
    if text.len() > max_bytes {
        return Err(error(format!(
            "Repository file is larger than {max_bytes} bytes: {path}."
        )));
    }
    Ok(Some(text))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn follow_manifests_are_validated() {
        let manifest = json!({
            "upstream": {"repository": "fongap-labs/delta", "release_key": "delta"},
            "pins": [{"path": "package.json", "key": "/version", "value": "version"}]
        });
        assert_eq!(parse_follow_manifest(&manifest).unwrap().pins.len(), 1);
        for invalid in [
            json!({}),
            json!({"upstream": {"repository": "invalid", "release_key": "delta"}, "pins": [{"path": "a.json", "key": "/x", "value": "version"}]}),
            json!({"upstream": {"repository": "a/b", "release_key": "Delta"}, "pins": [{"path": "a.json", "key": "/x", "value": "version"}]}),
            json!({"upstream": {"repository": "a/b", "release_key": "delta"}, "pins": []}),
            json!({"upstream": {"repository": "a/b", "release_key": "delta"}, "pins": [{"path": "a.yaml", "key": "/x", "value": "version"}]}),
            json!({"upstream": {"repository": "a/b", "release_key": "delta"}, "pins": [{"path": "a.json", "key": "/x", "value": "version"}, {"path": "a.json", "key": "/x", "value": "commit"}]}),
            json!({"upstream": {"repository": "a/b", "release_key": "delta"}, "pins": [{"path": "a.json", "key": "/x", "value": "version"}], "extra": true}),
        ] {
            assert!(parse_follow_manifest(&invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn pin_edits_are_single_occurrence_and_declared_only() {
        let text = "{\"version\": \"1.2.3\"}";
        let edited = edit_pin_file(
            "package.json",
            text,
            &[PinEdit {
                key: "/version".to_string(),
                kind: "version".to_string(),
                to: "1.2.4".to_string(),
            }],
        )
        .unwrap();
        assert!(edited.contains("1.2.4"));
        assert_eq!(
            pin_value_at("package.json", &edited, "/version").unwrap(),
            json!("1.2.4")
        );
        let repeated = "{\"a\": \"1.2.3\", \"b\": \"1.2.3\"}";
        let edited = edit_pin_file(
            "package.json",
            repeated,
            &[PinEdit {
                key: "/a".to_string(),
                kind: "version".to_string(),
                to: "1.2.4".to_string(),
            }],
        )
        .unwrap();
        assert_eq!(pin_value_at("package.json", &edited, "/a").unwrap(), json!("1.2.4"));
        assert_eq!(pin_value_at("package.json", &edited, "/b").unwrap(), json!("1.2.3"));
        assert!(edit_pin_file(
            "package.json",
            text,
            &[PinEdit {
                key: "/missing".to_string(),
                kind: "version".to_string(),
                to: "1.2.4".to_string()
            }]
        )
        .is_err());
        let unchanged = edit_pin_file(
            "package.json",
            text,
            &[PinEdit {
                key: "/version".to_string(),
                kind: "version".to_string(),
                to: "1.2.3".to_string(),
            }],
        )
        .unwrap();
        assert_eq!(unchanged, text);
        let toml = "version = \"1.2.3\"\n";
        let edited_toml = edit_pin_file(
            "Cargo.toml",
            toml,
            &[PinEdit {
                key: "version".to_string(),
                kind: "version".to_string(),
                to: "1.2.4".to_string(),
            }],
        )
        .unwrap();
        assert!(edited_toml.contains("1.2.4"));
    }
}
