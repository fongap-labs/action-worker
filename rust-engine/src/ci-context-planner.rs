use std::fs;
use std::path::Path;
use std::process::Command;

use serde_json::{json, Value};

use crate::{is_full_sha, parse_change_set};

const IMPACT_CATEGORIES: [&str; 8] = [
    "breaking",
    "security",
    "migration",
    "api",
    "deployment",
    "performance",
    "compatibility",
    "release",
];

fn text_list(value: &Value, key: &str) -> Result<Vec<String>, String> {
    let items = value
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| format!("Context policy field is invalid: {key}."))?;
    if !items.iter().all(|item| item.is_string()) {
        return Err(format!("Context policy field is invalid: {key}."));
    }
    Ok(items
        .iter()
        .map(|item| item.as_str().unwrap_or("").to_string())
        .collect())
}

pub fn project_type_for_path(path: &str) -> Option<&'static str> {
    let name = path.rsplit('/').next().unwrap_or(path);
    let lower = path.to_lowercase();
    if lower.starts_with(".github/workflows/") {
        return Some("github-automation");
    }
    if name == "Cargo.toml" || name == "Cargo.lock" || lower.ends_with(".rs") {
        return Some("rust");
    }
    if [
        "pyproject.toml",
        "requirements.txt",
        "uv.lock",
        "poetry.toml",
        "Pipfile",
        "Pipfile.lock",
    ]
    .contains(&name)
        || lower.ends_with(".py")
    {
        return Some("python");
    }
    if [
        "package.json",
        "package-lock.json",
        "npm-shrinkwrap.json",
        "pnpm-lock.yaml",
        "yarn.lock",
        "bun.lock",
        "bun.lockb",
    ]
    .contains(&name)
        || [".ts", ".tsx", ".js", ".mjs", ".cjs"]
            .iter()
            .any(|suffix| lower.ends_with(suffix))
    {
        return Some("node");
    }
    if name == "go.mod" || name == "go.sum" || lower.ends_with(".go") {
        return Some("go");
    }
    if name == "Dockerfile"
        || lower.ends_with("docker-compose.yml")
        || lower.ends_with("compose.yml")
    {
        return Some("container");
    }
    None
}

pub fn change_area_for_path(path: &str, prefixes: &[String], changelog: &str) -> &'static str {
    if prefixes.iter().any(|prefix| path.starts_with(prefix)) {
        return "workflow";
    }
    if path.starts_with("scripts/") || path.ends_with(".sh") {
        return "script";
    }
    let lower = path.to_lowercase();
    if lower.starts_with("tests/") || lower.contains(".test.") || lower.ends_with("_test.py") {
        return "test";
    }
    let name = path.rsplit('/').next().unwrap_or(path).to_uppercase();
    if name == "DOCKERFILE" || name == "DOCKER-COMPOSE.YML" || name == "COMPOSE.YML" {
        return "container";
    }
    if ["AGENTS.MD", "CODEOWNERS", "SECURITY.MD"].contains(&name.as_str()) {
        return "workflow";
    }
    // The existing fast screen validates these exact passive README SVG assets.
    if ["docs/assets/engine-status.svg", "docs/assets/architecture.svg"].contains(&path) {
        return "static-assets";
    }
    if [
        ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".ico", ".tif", ".tiff",
        ".woff", ".woff2", ".ttf", ".otf",
    ]
    .iter()
    .any(|suffix| lower.ends_with(suffix))
    {
        return "static-assets";
    }
    if path == changelog
        || [".md", ".mdx", ".rst", ".adoc"]
            .iter()
            .any(|suffix| lower.ends_with(suffix))
        || (lower.starts_with("docs/") && (lower.ends_with(".txt") || lower.ends_with(".pdf")))
    {
        return "documentation";
    }
    "source"
}

fn git_text(root: &Path, args: &[&str]) -> Result<String, String> {
    let output = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .map_err(|error| format!("Unable to run git: {error}"))?;
    if !output.status.success() {
        return Err(format!("git command failed: {}", args.join(" ")));
    }
    String::from_utf8(output.stdout).map_err(|_| "git output is not UTF-8.".to_string())
}

pub fn resolve_central_ci_plan(
    context: &Value,
    has_windows: bool,
    should_force_full: bool,
) -> Result<Value, String> {
    let changed = context
        .get("changed_files")
        .and_then(Value::as_array)
        .ok_or("Central CI change context is invalid.")?;
    let areas = context
        .get("change_areas")
        .and_then(Value::as_array)
        .ok_or("Central CI change context is invalid.")?;
    let impacts = context
        .get("declared_impacts")
        .and_then(Value::as_array)
        .ok_or("Central CI change context is invalid.")?;
    let risk = context
        .get("risk")
        .and_then(Value::as_str)
        .ok_or("Central CI change context is invalid.")?;
    if !["low", "medium", "high"].contains(&risk)
        || !changed.iter().all(Value::is_string)
        || !areas.iter().all(Value::is_string)
        || !impacts.iter().all(Value::is_string)
    {
        return Err("Central CI change context is invalid.".to_string());
    }
    let fast_only_areas = ["documentation", "static-assets"];
    let fast_only = !changed.is_empty()
        && !areas.is_empty()
        && areas
            .iter()
            .all(|area| fast_only_areas.contains(&area.as_str().unwrap_or("")))
        && impacts.is_empty()
        && risk == "low";
    let full = should_force_full || !fast_only;
    let mut sorted_areas: Vec<String> = areas
        .iter()
        .map(|area| area.as_str().unwrap_or("").to_string())
        .collect();
    sorted_areas.sort();
    let reason = if should_force_full {
        "forced-full-validation"
    } else if fast_only {
        "documentation-or-static-assets-only"
    } else {
        "full-validation-required"
    };
    Ok(json!({
        "tier": if full { "full" } else { "fast" },
        "full_ci_required": full,
        "run_linux": full,
        "run_windows": full && has_windows,
        "change_areas": sorted_areas,
        "reason": reason,
    }))
}

pub fn detect_context(
    base: &str,
    head: &str,
    root: &Path,
    policy_dir: &Path,
) -> Result<Value, String> {
    if !is_full_sha(base) || !is_full_sha(head) {
        return Err("Central CI plan requires full commit SHAs.".to_string());
    }
    let read = |name: &str| -> Result<Value, String> {
        let raw = fs::read_to_string(policy_dir.join(name))
            .map_err(|error| format!("Unable to read policy {name}: {error}"))?;
        serde_json::from_str(&raw).map_err(|error| format!("Policy {name} is invalid: {error}"))
    };
    let workflow = read("workflow.json")?;
    let security = read("security.json")?;
    let release = read("release.json")?;
    let prefixes = text_list(&workflow, "path_prefixes")?;
    let terms: Vec<String> = text_list(&security, "path_terms")?
        .iter()
        .map(|term| term.to_lowercase())
        .collect();
    let changelog = release
        .get("changelog_file")
        .and_then(Value::as_str)
        .ok_or("Release policy changelog file is invalid.")?;

    let raw = git_text(
        root,
        &[
            "diff",
            "--no-ext-diff",
            "--no-renames",
            "--name-status",
            "-z",
            base,
            head,
            "--",
        ],
    )?;
    let entries = parse_change_set(&raw);
    let paths: Vec<String> = entries.iter().map(|entry| entry.path.clone()).collect();
    let for_statuses = |statuses: &str| -> Vec<String> {
        entries
            .iter()
            .filter(|entry| statuses.contains(entry.status))
            .map(|entry| entry.path.clone())
            .collect()
    };

    let mut areas: Vec<String> = Vec::new();
    let mut projects: Vec<String> = Vec::new();
    for path in &paths {
        let area = change_area_for_path(path, &prefixes, changelog);
        if !areas.iter().any(|item| item == area) {
            areas.push(area.to_string());
        }
        if let Some(project) = project_type_for_path(path) {
            if !projects.iter().any(|item| item == project) {
                projects.push(project.to_string());
            }
        }
        let lower = path.to_lowercase();
        if terms.iter().any(|term| lower.contains(term))
            && !areas.iter().any(|item| item == "security")
        {
            areas.push("security".to_string());
        }
    }
    if projects.is_empty() {
        for (path, project) in [
            ("package.json", "node"),
            ("Cargo.toml", "rust"),
            ("pyproject.toml", "python"),
            ("requirements.txt", "python"),
            ("go.mod", "go"),
            ("Dockerfile", "container"),
        ] {
            if root.join(path).exists() && !projects.iter().any(|item| item == project) {
                projects.push(project.to_string());
            }
        }
    }
    let mut impacts: Vec<String> = Vec::new();
    let has_changelog = paths.iter().any(|path| path == changelog);
    if has_changelog {
        let diff = git_text(root, &["diff", "--unified=0", base, head, "--", changelog])?;
        let additions = diff
            .lines()
            .filter(|line| line.starts_with('+') && !line.starts_with("+++"))
            .map(|line| line.trim_start_matches('+'))
            .collect::<Vec<&str>>()
            .join("\n")
            .to_lowercase();
        let patterns = release
            .get("impact_patterns")
            .and_then(Value::as_object)
            .ok_or("Release policy impact patterns are invalid.")?;
        for category in IMPACT_CATEGORIES {
            if patterns
                .get(category)
                .and_then(Value::as_array)
                .map(|items| {
                    items.iter().any(|item| {
                        item.as_str()
                            .map(|text| additions.contains(&text.to_lowercase()))
                            .unwrap_or(false)
                    })
                })
                .unwrap_or(false)
            {
                impacts.push(category.to_string());
            }
        }
    }
    let high = areas.iter().any(|area| area == "security")
        || impacts.iter().any(|impact| {
            ["security", "breaking", "migration", "deployment"].contains(&impact.as_str())
        });
    let medium = areas.iter().any(|area| {
        ["source", "workflow", "script", "container", "release"].contains(&area.as_str())
    }) || impacts.iter().any(|impact| {
        ["api", "performance", "compatibility", "release"].contains(&impact.as_str())
    });
    areas.sort();
    projects.sort();
    impacts.sort();
    Ok(json!({
        "changed_files": paths,
        "acmr_paths": for_statuses("ACMR"),
        "acmrt_paths": for_statuses("ACMRT"),
        "acr_paths": for_statuses("ACR"),
        "acmrd_paths": for_statuses("ACMRD"),
        "change_areas": areas,
        "project_types": projects,
        "changelog_changed": has_changelog,
        "declared_impacts": impacts,
        "risk": if high { "high" } else if medium { "medium" } else { "low" },
    }))
}
