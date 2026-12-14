//! Pure Rust implementation of the central dependency version gate.
//!
//! The TypeScript scripts remain the authority until the production call
//! sites are switched. A recorded corpus proves this module's declarations,
//! evaluations and tree comparison match the TypeScript implementation.

use std::collections::{BTreeMap, HashMap};

use serde_json::{Map, Value};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Declaration {
    pub key: String,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestInspection {
    pub declarations: Vec<Declaration>,
    pub unsupported: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogEntry {
    pub class: String,
    pub version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Exception {
    pub repository: String,
    pub branch: String,
    pub dependency: String,
    pub declaration: String,
    pub expires_on: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DependencyPolicy {
    pub mode: String,
    pub catalog: BTreeMap<String, CatalogEntry>,
    pub exceptions: Vec<Exception>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeclarationStatus {
    Matching,
    Different,
    RangeReview,
    Excepted,
    Observe,
}

impl DeclarationStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Matching => "matching",
            Self::Different => "different",
            Self::RangeReview => "range-review",
            Self::Excepted => "excepted",
            Self::Observe => "observe",
        }
    }
}

fn obj(value: &Value) -> Option<&Map<String, Value>> {
    value.as_object()
}

fn string(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str)
}

fn is_record(value: &Value) -> bool {
    value.is_object()
}

fn char_class(byte: u8, is_name: bool) -> bool {
    byte.is_ascii_alphanumeric()
        || byte == b'_'
        || byte == b'-'
        || byte == b'.'
        || if is_name {
            byte == b'@' || byte == b'/'
        } else {
            matches!(byte, b'*' | b'^' | b'~' | b'<' | b'>' | b'=' | b'!' | b'|' | b',' | b'+' | b' ' | b'-')
        }
}

fn valid_name(value: &str) -> bool {
    if value.is_empty() || value.len() > 120 {
        return false;
    }
    let rest = if let Some(stripped) = value.strip_prefix('@') {
        let Some(slash) = stripped.find('/') else {
            return false;
        };
        if slash == 0 || slash + 1 >= stripped.len() {
            return false;
        }
        if !stripped[..slash].bytes().all(|b| char_class(b, true)) {
            return false;
        }
        &stripped[slash + 1..]
    } else {
        value
    };
    !rest.is_empty() && rest.bytes().all(|b| char_class(b, false))
}

fn valid_version(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 120
        && value.bytes().any(|byte| byte.is_ascii_digit())
        && value
            .bytes()
            .all(|byte| char_class(byte, false) || byte.is_ascii_alphanumeric())
}

fn parsed_version_pattern(value: &str) -> bool {
    let mut parts = value.split('.');
    let first = parts.next().unwrap_or("");
    let second = parts.next().unwrap_or("");
    let third = parts.next();
    let valid_part = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    valid_part(first) && valid_part(second) && third.is_none_or(valid_part)
}

fn npm_alias(specifier: &str) -> Option<(String, String)> {
    if specifier.len() > 120 || !specifier.starts_with("npm:") {
        return None;
    }
    let rest = &specifier[4..];
    let at = rest.rfind('@')?;
    if at == 0 || at + 1 >= rest.len() {
        return None;
    }
    let name = &rest[..at];
    let version = &rest[at + 1..];
    if !valid_name(name) || !valid_version(version) {
        return None;
    }
    Some((format!("npm:{name}"), version.to_string()))
}

fn declare(declarations: &mut Vec<Declaration>, ecosystem: &str, name: &str, value: &Value) -> bool {
    let Some(version) = value.as_str() else {
        return false;
    };
    if ecosystem == "npm" {
        if let Some((key, _)) = npm_alias(version) {
            if valid_name(name) {
                declarations.push(Declaration {
                    key,
                    version: version.to_string(),
                });
                return true;
            }
        }
    }
    if !valid_name(name) || !valid_version(version) {
        return false;
    }
    declarations.push(Declaration {
        key: format!("{ecosystem}:{name}"),
        version: version.to_string(),
    });
    true
}

fn add(declarations: &mut Vec<Declaration>, unsupported: &mut usize, ecosystem: &str, name: &str, value: &Value) {
    if declare(declarations, ecosystem, name, value) {
        return;
    }
    *unsupported += 1;
    if ecosystem == "tool"
        && !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
    {
        declarations.push(Declaration {
            key: format!("tool:{name}"),
            version: "unresolved".to_string(),
        });
    }
}

fn table(declarations: &mut Vec<Declaration>, unsupported: &mut usize, ecosystem: &str, value: Option<&Value>) {
    let Some(value) = value else {
        return;
    };
    let Some(entries) = obj(value) else {
        *unsupported += 1;
        return;
    };
    for (name, spec) in entries {
        let version = if let Some(fields) = obj(spec) {
            fields.get("version").cloned().unwrap_or(Value::Null)
        } else {
            spec.clone()
        };
        add(declarations, unsupported, ecosystem, name, &version);
    }
}

fn python_spec(declarations: &mut Vec<Declaration>, unsupported: &mut usize, spec: &Value) {
    let Some(spec) = spec.as_str() else {
        *unsupported += 1;
        return;
    };
    let trimmed = spec.trim();
    let mut name_end = 0;
    for (index, ch) in trimmed.char_indices() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | '-') {
            name_end = index + ch.len_utf8();
        } else {
            break;
        }
    }
    if name_end == 0 {
        *unsupported += 1;
        return;
    }
    let name = &trimmed[..name_end];
    let rest = &trimmed[name_end..];
    let rest = rest.strip_prefix('[').and_then(|value| value.find(']').map(|end| &value[end + 1..])).unwrap_or(rest);
    let rest = rest.trim_start();
    let Some(version) = rest.chars().next().filter(|ch| matches!(ch, '<' | '>' | '=' | '!' | '~')) else {
        *unsupported += 1;
        return;
    };
    let _ = version;
    let end = rest.find([';', '#']).unwrap_or(rest.len());
    let version = rest[..end].trim();
    let normalized: String = name
        .to_ascii_lowercase()
        .split(['-', '_', '.'])
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    add(declarations, unsupported, "python", &normalized, &Value::String(version.to_string()));
}

fn parse_json(content: &str) -> Result<Value, String> {
    serde_json::from_str(content).map_err(|_| "Invalid manifest.".to_string())
}

fn parse_yaml(content: &str) -> Result<Value, String> {
    serde_yaml::from_str(content).map_err(|_| "Invalid workspace.".to_string())
}

fn parse_toml(content: &str) -> Result<Value, String> {
    let value: toml::Value = toml::from_str(content).map_err(|_| "Invalid manifest.".to_string())?;
    serde_json::to_value(value).map_err(|_| "Invalid manifest.".to_string())
}

/// Mirrors `inspectManifest` from `audit-dependency-inventory.ts`.
pub fn inspect_manifest(path: &str, content: &str) -> Result<ManifestInspection, String> {
    let file = path.rsplit('/').next().unwrap_or(path);
    let mut declarations = Vec::new();
    let mut unsupported = 0usize;

    if file == "package.json" {
        let value = parse_json(content)?;
        if !is_record(&value) {
            return Err("Invalid manifest.".to_string());
        }
        let fields = obj(&value).expect("record");
        for section in ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] {
            table(&mut declarations, &mut unsupported, "npm", fields.get(section));
        }
        if let Some(engines) = fields.get("engines").and_then(Value::as_object) {
            let is_published_package = path != "package.json"
                && fields.get("private") != Some(&Value::Bool(true))
                && (fields.get("private") == Some(&Value::Bool(false))
                    || fields
                        .get("publishConfig")
                        .and_then(Value::as_object)
                        .and_then(|config| config.get("access"))
                        .and_then(Value::as_str)
                        == Some("public"));
            for (name, spec) in engines {
                let ecosystem = if is_published_package && name == "node" {
                    "runtime"
                } else {
                    "tool"
                };
                add(&mut declarations, &mut unsupported, ecosystem, name, spec);
            }
        }
        if let Some(package_manager) = string(fields.get("packageManager")) {
            let prefix = ["npm", "pnpm", "yarn", "bun"]
                .into_iter()
                .find(|name| package_manager.starts_with(&format!("{name}@")));
            if let Some(name) = prefix {
                let rest = &package_manager[name.len() + 1..];
                let end = rest.find('+').unwrap_or(rest.len());
                add(
                    &mut declarations,
                    &mut unsupported,
                    "tool",
                    name,
                    &Value::String(rest[..end].to_string()),
                );
            } else {
                unsupported += 1;
            }
        }
    } else if file == "pnpm-workspace.yaml" {
        let value = parse_yaml(content)?;
        if !is_record(&value) {
            return Err("Invalid workspace.".to_string());
        }
        let fields = obj(&value).expect("record");
        table(&mut declarations, &mut unsupported, "npm", fields.get("catalog"));
        if let Some(catalogs) = fields.get("catalogs").and_then(Value::as_object) {
            for catalog in catalogs.values() {
                table(&mut declarations, &mut unsupported, "npm", Some(catalog));
            }
        }
    } else if matches!(file, "Cargo.toml" | "pyproject.toml" | "rust-toolchain.toml") {
        let value = parse_toml(content)?;
        if !is_record(&value) {
            return Err("Invalid manifest.".to_string());
        }
        let fields = obj(&value).expect("record");
        if file == "Cargo.toml" {
            for section in ["dependencies", "dev-dependencies", "build-dependencies"] {
                table(&mut declarations, &mut unsupported, "cargo", fields.get(section));
            }
            if let Some(workspace) = fields.get("workspace").and_then(Value::as_object) {
                table(&mut declarations, &mut unsupported, "cargo", workspace.get("dependencies"));
            }
            if let Some(package) = fields.get("package").and_then(Value::as_object) {
                if let Some(rust_version) = package.get("rust-version") {
                    add(&mut declarations, &mut unsupported, "tool", "rust", rust_version);
                }
            }
            if let Some(targets) = fields.get("target").and_then(Value::as_object) {
                for target in targets.values() {
                    let Some(target) = obj(target) else { continue };
                    for section in ["dependencies", "dev-dependencies", "build-dependencies"] {
                        table(&mut declarations, &mut unsupported, "cargo", target.get(section));
                    }
                }
            }
        } else if file == "rust-toolchain.toml" {
            if let Some(toolchain) = fields.get("toolchain").and_then(Value::as_object) {
                add(&mut declarations, &mut unsupported, "tool", "rust", toolchain.get("channel").unwrap_or(&Value::Null));
            }
        } else {
            if let Some(project) = fields.get("project").and_then(Value::as_object) {
                if let Some(requires) = project.get("requires-python") {
                    add(&mut declarations, &mut unsupported, "tool", "python", requires);
                }
                if let Some(deps) = project.get("dependencies").and_then(Value::as_array) {
                    for spec in deps {
                        python_spec(&mut declarations, &mut unsupported, spec);
                    }
                }
                if let Some(groups) = project.get("optional-dependencies").and_then(Value::as_object) {
                    for group in groups.values() {
                        if let Some(group) = group.as_array() {
                            for spec in group {
                                python_spec(&mut declarations, &mut unsupported, spec);
                            }
                        }
                    }
                }
            }
            if let Some(groups) = fields.get("dependency-groups").and_then(Value::as_object) {
                for group in groups.values() {
                    if let Some(group) = group.as_array() {
                        for spec in group {
                            python_spec(&mut declarations, &mut unsupported, spec);
                        }
                    }
                }
            }
            if let Some(poetry) = fields
                .get("tool")
                .and_then(Value::as_object)
                .and_then(|tool| tool.get("poetry"))
                .and_then(Value::as_object)
            {
                table(&mut declarations, &mut unsupported, "python", poetry.get("dependencies"));
            }
        }
    } else if file.starts_with("requirements") {
        for line in content.lines() {
            let spec = line.trim();
            if !spec.is_empty() && !spec.starts_with('#') {
                python_spec(&mut declarations, &mut unsupported, &Value::String(spec.to_string()));
            }
        }
    } else {
        let tool = if file == ".python-version" {
            "python"
        } else if file == "rust-toolchain" {
            "rust"
        } else {
            "node"
        };
        let version = content.trim().strip_prefix('v').unwrap_or(content.trim());
        add(&mut declarations, &mut unsupported, "tool", tool, &Value::String(version.to_string()));
    }
    Ok(ManifestInspection {
        declarations,
        unsupported,
    })
}

pub fn is_manifest(path: &str) -> bool {
    let file = path.rsplit('/').next().unwrap_or(path);
    if file == "package.json"
        || file == "pnpm-workspace.yaml"
        || file == "pyproject.toml"
        || file == "Cargo.toml"
        || file == "rust-toolchain"
        || file == "rust-toolchain.toml"
        || file == ".node-version"
        || file == ".nvmrc"
        || file == ".python-version"
    {
        return true;
    }
    let Some(name) = file.strip_prefix("requirements") else {
        return false;
    };
    let Some(rest) = name.strip_prefix('-') else {
        return name.ends_with(".txt") || name.ends_with(".in");
    };
    !rest.is_empty()
        && rest
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        && (rest.ends_with(".txt") || rest.ends_with(".in"))
}

fn valid_date(value: &str) -> bool {
    if value.len() != 10 || value.as_bytes()[4] != b'-' || value.as_bytes()[7] != b'-' {
        return false;
    }
    let number = |from: usize, to: usize| -> Option<u32> {
        value[from..to].parse::<u32>().ok()
    };
    let (Some(year), Some(month), Some(day)) = (number(0, 4), number(5, 7), number(8, 10)) else {
        return false;
    };
    if !(1..=12).contains(&month) || day == 0 {
        return false;
    }
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = [31, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    day <= days[(month - 1) as usize]
}

fn exact_keys(value: &Map<String, Value>, keys: &[&str]) -> bool {
    value.len() == keys.len() && keys.iter().all(|key| value.contains_key(*key))
}

pub fn parse_dependency_policy(value: &Value, organization: &str) -> Result<DependencyPolicy, String> {
    let invalid = || "Central dependency version policy is invalid.".to_string();
    let fields = obj(value).ok_or_else(invalid)?;
    if !exact_keys(fields, &["schema_version", "mode", "default_class", "catalog", "exceptions"])
        || fields.get("schema_version").and_then(Value::as_i64) != Some(1)
        || !matches!(string(fields.get("mode")), Some("advisory" | "ratchet"))
        || string(fields.get("default_class")) != Some("project")
        || !organization
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
        || organization.is_empty()
    {
        return Err(invalid());
    }
    let catalog_value = obj(fields.get("catalog").ok_or_else(invalid)?).ok_or_else(invalid)?;
    if catalog_value.is_empty() {
        return Err(invalid());
    }
    let exceptions_value = fields
        .get("exceptions")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;

    let mut catalog = BTreeMap::new();
    for (key, entry) in catalog_value {
        let scope = key.split_once(':').ok_or_else(invalid)?;
        let name = scope.1;
        let valid_scope = matches!(scope.0, "tool" | "npm" | "python" | "cargo" | "runtime");
        let valid_name = if let Some(scoped) = name.strip_prefix('@') {
            scoped
                .split_once('/')
                .map(|(owner, package)| {
                    !owner.is_empty()
                        && !package.is_empty()
                        && owner.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
                        && package.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
                })
                .unwrap_or(false)
        } else {
            !name.is_empty()
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
        };
        let entry_fields = obj(entry).ok_or_else(invalid)?;
        if !valid_scope
            || !valid_name
            || !exact_keys(entry_fields, &["class", "version"])
            || !matches!(string(entry_fields.get("class")), Some("toolchain" | "engineering" | "framework" | "project"))
        {
            return Err(invalid());
        }
        let class = string(entry_fields.get("class")).expect("class").to_string();
        let version = match entry_fields.get("version") {
            Some(Value::Null) => None,
            Some(Value::String(value)) if parsed_version_pattern(value) => Some(value.clone()),
            _ => return Err(invalid()),
        };
        if class != "toolchain" && class != "engineering" && version.is_some() {
            return Err(invalid());
        }
        if key.starts_with("tool:") != (class == "toolchain") {
            return Err(invalid());
        }
        if key.starts_with("runtime:") && (class != "project" || version.is_some()) {
            return Err(invalid());
        }
        catalog.insert(key.clone(), CatalogEntry { class, version });
    }

    let mut exceptions = Vec::new();
    let mut identities = std::collections::BTreeSet::new();
    for item in exceptions_value {
        let fields = obj(item).ok_or_else(invalid)?;
        if !exact_keys(
            fields,
            &["repository", "branch", "dependency", "declaration", "reason", "expires_on"],
        ) {
            return Err(invalid());
        }
        let repository = string(fields.get("repository")).ok_or_else(invalid)?;
        let (owner, name) = repository.split_once('/').ok_or_else(invalid)?;
        if owner.is_empty()
            || name.is_empty()
            || !owner
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
            || !repository.starts_with(&format!("{organization}/"))
            || !matches!(string(fields.get("branch")), Some("main" | "dev" | "next"))
            || string(fields.get("dependency")).is_none()
            || catalog
                .get(string(fields.get("dependency")).expect("dependency"))
                .and_then(|entry| entry.version.as_ref())
                .is_none()
            || string(fields.get("declaration")).is_none()
            || !valid_version(string(fields.get("declaration")).expect("declaration"))
            || string(fields.get("reason"))
                .map(|reason| reason.trim().is_empty() || reason.len() > 500)
                .unwrap_or(true)
            || !string(fields.get("expires_on")).is_some_and(valid_date)
        {
            return Err(invalid());
        }
        let exception = Exception {
            repository: repository.to_string(),
            branch: string(fields.get("branch")).expect("branch").to_string(),
            dependency: string(fields.get("dependency")).expect("dependency").to_string(),
            declaration: string(fields.get("declaration")).expect("declaration").to_string(),
            expires_on: string(fields.get("expires_on")).expect("expires_on").to_string(),
        };
        let identity = format!(
            "{}\0{}\0{}\0{}",
            exception.repository, exception.branch, exception.dependency, exception.declaration
        );
        if !identities.insert(identity) {
            return Err(invalid());
        }
        exceptions.push(exception);
    }
    Ok(DependencyPolicy {
        mode: string(fields.get("mode")).expect("mode").to_string(),
        catalog,
        exceptions,
    })
}

pub fn evaluate_declaration(
    policy: &DependencyPolicy,
    repository: &str,
    branch: &str,
    key: &str,
    version: &str,
    today: &str,
) -> Result<DeclarationStatus, String> {
    if !valid_date(today) {
        return Err("Central dependency version policy is invalid.".to_string());
    }
    let Some(target) = policy.catalog.get(key).and_then(|entry| entry.version.as_deref()) else {
        return Ok(DeclarationStatus::Observe);
    };
    let alias = if key.starts_with("npm:") {
        npm_alias(version)
    } else {
        None
    };
    if let Some((alias_key, _)) = &alias {
        if alias_key != key {
            return Ok(DeclarationStatus::RangeReview);
        }
    }
    if alias.is_none()
        && policy.exceptions.iter().any(|item| {
            item.repository == repository
                && item.branch == branch
                && item.dependency == key
                && item.declaration == version
                && item.expires_on.as_str() >= today
        })
    {
        return Ok(DeclarationStatus::Excepted);
    }
    let effective = alias.map(|(_, value)| value).unwrap_or_else(|| version.to_string());
    if !parsed_version_pattern(&effective) {
        return Ok(DeclarationStatus::RangeReview);
    }
    if effective == target {
        return Ok(DeclarationStatus::Matching);
    }
    if target.split('.').count() == 2 && effective.starts_with(&format!("{target}.")) {
        return Ok(DeclarationStatus::Matching);
    }
    Ok(DeclarationStatus::Different)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Blob {
    pub sha: String,
    pub size: Option<u64>,
}

pub type Tree = BTreeMap<String, Blob>;

fn drift(
    policy: &DependencyPolicy,
    repository: &str,
    branch: &str,
    path: &str,
    content: &str,
    today: &str,
) -> Result<BTreeMap<String, usize>, String> {
    let mut counts = BTreeMap::new();
    for declaration in inspect_manifest(path, content)?.declarations {
        let status = evaluate_declaration(
            policy,
            repository,
            branch,
            &declaration.key,
            &declaration.version,
            today,
        )?;
        if !matches!(status, DeclarationStatus::Different | DeclarationStatus::RangeReview) {
            continue;
        }
        let identity = format!("{:?}\0{:?}", declaration.key, declaration.version);
        *counts.entry(identity).or_insert(0) += 1;
    }
    Ok(counts)
}

pub fn compare_dependency_trees<F>(
    policy: &DependencyPolicy,
    repository: &str,
    branch: &str,
    before: &Tree,
    after: &Tree,
    mut read: F,
    today: &str,
) -> Result<(usize, usize), String>
where
    F: FnMut(&Blob) -> Result<String, String>,
{
    let mut paths: Vec<&String> = before.keys().chain(after.keys()).collect();
    paths.sort();
    paths.dedup();
    paths.retain(|path| is_manifest(path));

    let mut contents: HashMap<String, String> = HashMap::new();
    let mut read_once = |blob: &Blob| -> Result<String, String> {
        let key = format!("{:?}\0{:?}", blob.sha, blob.size);
        if let Some(cached) = contents.get(&key) {
            return Ok(cached.clone());
        }
        let content = read(blob)?;
        contents.insert(key, content.clone());
        Ok(content)
    };

    let mut changed = 0usize;
    let mut introduced = 0usize;
    for path in paths {
        let old = before.get(path);
        let next = after.get(path);
        if old.map(|blob| blob.sha.as_str()) == next.map(|blob| blob.sha.as_str()) {
            continue;
        }
        changed += 1;
        if changed > 500 {
            return Err("Dependency change scan is too large.".to_string());
        }
        let Some(next) = next else { continue };
        let previous = match old {
            Some(blob) => drift(policy, repository, branch, path, &read_once(blob)?, today)?,
            None => BTreeMap::new(),
        };
        let candidate = drift(policy, repository, branch, path, &read_once(next)?, today)?;
        for (identity, count) in candidate {
            introduced += count.saturating_sub(previous.get(&identity).copied().unwrap_or(0));
        }
    }
    Ok((changed, introduced))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GateErrorKind {
    Api { status: u16, kind: &'static str },
    Drift,
    Incomplete,
    Authorization,
    Invalid,
    Other,
}

pub fn dependency_gate_failure_message(kind: GateErrorKind) -> String {
    match kind {
        GateErrorKind::Api { status, kind } => format!(
            "::error::Central dependency gate GitHub API read failed (HTTP {status}, {kind}); check authorized repository scope and current PR state."
        ),
        GateErrorKind::Drift => "::error::Central dependency gate rejected new dependency version drift.".to_string(),
        GateErrorKind::Incomplete => "::error::Central dependency gate could not verify a complete, current dependency snapshot.".to_string(),
        GateErrorKind::Authorization => "::error::Central dependency gate lacks required repository read authorization.".to_string(),
        GateErrorKind::Invalid => "::error::Central dependency gate rejected an invalid dependency manifest, policy, or scan input.".to_string(),
        GateErrorKind::Other => "::error::Central dependency gate failed; check version drift or scan completeness.".to_string(),
    }
}
