//! Advisory deploy configuration gap detection for product manifests.
//!
//! Only a product under `projects/` needs a central policy entry; a repository
//! with a single product keeps its root manifest and repository key.

use std::collections::BTreeSet;

use base64::Engine;
use serde_json::Value;

use crate::github::GithubClient;
use crate::policy::{parse_branch_policy, PolicyError, PolicyResult};

const PRODUCT_MANIFEST: &str = "projects";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeployGap {
    pub product: String,
    pub missing: Vec<String>,
}

fn encode_component(value: &str) -> String {
    let mut output = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            output.push(byte as char);
        } else {
            output.push_str(&format!("%{byte:02X}"));
        }
    }
    output
}

fn is_product_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

pub fn extract_products_from_paths(paths: &[String]) -> BTreeSet<String> {
    let mut products = BTreeSet::new();
    for path in paths {
        let mut parts = path.split('/');
        if parts.next() != Some(PRODUCT_MANIFEST) {
            continue;
        }
        let Some(product) = parts.next() else {
            continue;
        };
        let Some(manifest) = parts.next() else {
            continue;
        };
        if parts.next().is_some() {
            continue;
        }
        if matches!(manifest, "deploy.json" | "release.manifest.json") && is_product_name(product) {
            products.insert(product.to_string());
        }
    }
    products
}

pub fn product_policy_key(repository: &str, product: &str) -> String {
    format!("{repository}/{product}")
}

pub fn has_product_policy_key(keys: &[String], repository: &str, product: &str) -> bool {
    keys.contains(&product_policy_key(repository, product))
}

pub fn format_gap_hint(gaps: &[DeployGap]) -> String {
    if gaps.is_empty() {
        return String::new();
    }
    let mut lines = vec![
        String::new(),
        "### Deploy Configuration Gaps".to_string(),
        String::new(),
    ];
    for gap in gaps {
        lines.push(format!(
            "- Product `{}` has no central deploy policy entry:",
            gap.product
        ));
        for file in &gap.missing {
            lines.push(format!(
                "  - `policies/{file}` needs a `{}` entry for this repository",
                gap.product
            ));
        }
    }
    lines.push(String::new());
    lines.push(
        "_A product that is never deployed needs no entry. Otherwise add one, then re-run governance._"
            .to_string(),
    );
    lines.join("\n")
}

/// Parses the paginated `gh api --paginate --slurp` response: one array per page.
pub fn parse_pull_request_files(response: &str) -> Result<Vec<String>, String> {
    let pages: Value =
        serde_json::from_str(response).map_err(|_| "Invalid pull request files JSON.".to_string())?;
    let files: Vec<&Value> = match pages.as_array() {
        Some(pages) => pages
            .iter()
            .flat_map(|page| page.as_array().map(Vec::as_slice).unwrap_or(&[]))
            .collect(),
        None => return Err("GitHub API returned an invalid response.".to_string()),
    };
    Ok(files
        .into_iter()
        .filter_map(|file| file.get("filename").and_then(Value::as_str))
        .map(str::to_string)
        .collect())
}

pub fn list_pull_request_files(
    client: &GithubClient,
    repository: &str,
    pr_number: u64,
) -> Result<Vec<String>, String> {
    let mut files = Vec::new();
    for page in 1..=100 {
        let response = client
            .get(&format!(
                "repos/{repository}/pulls/{pr_number}/files?per_page=100&page={page}"
            ))
            .map_err(|error| error.message)?;
        let rows = response
            .as_array()
            .ok_or_else(|| "GitHub API returned an invalid response.".to_string())?;
        for row in rows {
            if let Some(name) = row.get("filename").and_then(Value::as_str) {
                files.push(name.to_string());
            }
        }
        if rows.len() < 100 {
            return Ok(files);
        }
    }
    Err("Pull request file list exceeds the supported pagination limit.".to_string())
}

fn policy_keys(document: &Value, section: &str) -> Vec<String> {
    document
        .get(section)
        .and_then(Value::as_object)
        .map(|object| object.keys().cloned().collect())
        .unwrap_or_default()
}

fn read_policy_keys(
    client: &GithubClient,
    repository: &str,
    path: &str,
    section: &str,
    stable_branch: &str,
) -> Result<Vec<String>, String> {
    let response = client
        .get(&format!(
            "repos/{repository}/contents/{path}?ref={}",
            encode_component(stable_branch)
        ))
        .map_err(|error| error.message)?;
    if !response.is_object() {
        return Err(format!("Invalid policy response for {path}."));
    }
    let encoding = response
        .get("encoding")
        .and_then(Value::as_str)
        .unwrap_or("");
    let content = response.get("content").and_then(Value::as_str).unwrap_or("");
    if encoding != "base64" || content.is_empty() {
        return Err(format!("Policy file {path} is not readable as base64 content."));
    }
    let compact: String = content.chars().filter(|character| *character != '\n').collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .map_err(|_| format!("Policy file {path} is not readable as base64 content."))?;
    let document: Value = serde_json::from_slice(&bytes)
        .map_err(|_| format!("Policy file {path} must be valid JSON."))?;
    Ok(policy_keys(&document, section))
}

pub fn gaps_for_keys(
    secret_keys: &[String],
    target_repository: &str,
    products: &BTreeSet<String>,
) -> Vec<DeployGap> {
    let mut gaps = Vec::new();
    for product in products {
        let mut missing = Vec::new();
        if !has_product_policy_key(secret_keys, target_repository, product) {
            missing.push("deploy-secrets.json".to_string());
        }
        if !missing.is_empty() {
            gaps.push(DeployGap {
                product: product.clone(),
                missing,
            });
        }
    }
    gaps
}

pub fn collect_gaps(
    client: &GithubClient,
    policy_repository: &str,
    target_repository: &str,
    products: &BTreeSet<String>,
    stable_branch: &str,
) -> Result<Vec<DeployGap>, String> {
    let secret_keys = read_policy_keys(
        client,
        policy_repository,
        "policies/deploy-secrets.json",
        "deployments",
        stable_branch,
    )?;
    Ok(gaps_for_keys(&secret_keys, target_repository, products))
}

fn write_hint(hint: &str) -> Result<(), String> {
    println!("{hint}");
    let output = std::env::var("GITHUB_OUTPUT").unwrap_or_default();
    if output.is_empty() {
        return Ok(());
    }
    let delimiter = format!(
        "EOF_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(output)
        .map_err(|error| error.to_string())?;
    writeln!(file, "hint<<{delimiter}\n{hint}\n{delimiter}").map_err(|error| error.to_string())
}

pub fn run(args: &[String]) -> PolicyResult<()> {
    if args.len() < 4 {
        return Err(PolicyError::new(
            "Usage: aw-engine check-deploy-gap <control-repo> <target-repo> <pr-number> <token>",
            64,
        ));
    }
    let control = &args[0];
    let target = &args[1];
    let raw_number = &args[2];
    let token = &args[3];
    let valid_number = !raw_number.starts_with('0')
        && raw_number.bytes().all(|byte| byte.is_ascii_digit());
    let number: u64 = raw_number.parse().unwrap_or(0);
    if !valid_number || number == 0 {
        return Err(PolicyError::new(
            format!("::error::Invalid pull request number: {raw_number}."),
            64,
        ));
    }
    let branch_policy = {
        let raw = std::fs::read_to_string("policies/rulesets.json")
            .map_err(|_| PolicyError::new("Managed branch policy is unavailable.", 65))?;
        serde_json::from_str::<Value>(&raw)
            .map_err(|_| PolicyError::new("Managed branch policy is unavailable.", 65))?
    };
    let stable = parse_branch_policy(&branch_policy)?
        .default_branch(control)
        .ok_or_else(|| {
            PolicyError::new("Control repository has no governed default branch.", 65)
        })?
        .to_string();
    let client = GithubClient::from_env(token);
    let files = list_pull_request_files(&client, target, number)
        .map_err(|error| PolicyError::new(error, 65))?;
    let products = extract_products_from_paths(&files);
    if products.is_empty() {
        write_hint("").map_err(|error| PolicyError::new(error, 65))?;
        return Ok(());
    }
    let gaps = collect_gaps(&client, control, target, &products, &stable)
        .map_err(|error| PolicyError::new(error, 65))?;
    write_hint(&format_gap_hint(&gaps)).map_err(|error| PolicyError::new(error, 65))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paginated_and_single_page_responses_are_flattened() {
        assert_eq!(
            parse_pull_request_files(
                r#"[[{"filename":"projects/alpha/deploy.json"},{"filename":"README.md"}],[{"filename":"src/index.ts"}]]"#
            )
            .unwrap(),
            ["projects/alpha/deploy.json", "README.md", "src/index.ts"]
        );
        assert_eq!(
            parse_pull_request_files(r#"[[{"filename":"projects/beta/deploy.json"}]]"#).unwrap(),
            ["projects/beta/deploy.json"]
        );
        assert!(parse_pull_request_files("[]").unwrap().is_empty());
    }

    #[test]
    fn only_product_manifest_directories_count() {
        let paths: Vec<String> = [
            "projects/alpha/deploy.json",
            "projects/alpha/release.manifest.json",
            "projects/beta/deploy.json",
            ".github/deploy.json",
            "projects/alpha/src/index.ts",
            "projects/alpha/nested/deploy.json",
        ]
        .iter()
        .map(|item| item.to_string())
        .collect();
        assert_eq!(
            extract_products_from_paths(&paths)
                .into_iter()
                .collect::<Vec<String>>(),
            ["alpha", "beta"]
        );
        let invalid: Vec<String> = [
            "projects/with space/deploy.json",
            "projects/../escape/deploy.json",
            "projects/-leading-dash/deploy.json",
        ]
        .iter()
        .map(|item| item.to_string())
        .collect();
        assert!(extract_products_from_paths(&invalid).is_empty());
        let mixed: Vec<String> = ["projects/alpha/deploy.json", "projects/Alpha.Beta-2/deploy.json"]
            .iter()
            .map(|item| item.to_string())
            .collect();
        assert!(extract_products_from_paths(&mixed).contains("Alpha.Beta-2"));
    }

    #[test]
    fn product_keys_are_scoped_to_the_repository() {
        assert_eq!(
            product_policy_key("fongap-labs/ai-gateway", "alpha"),
            "fongap-labs/ai-gateway/alpha"
        );
        let keys = vec!["fongap-labs/ai-gateway".to_string()];
        assert!(!has_product_policy_key(&keys, "fongap-labs/ai-gateway", "ai-gateway"));
        let keys = vec!["fongap-labs/internal-vault/alpha".to_string()];
        assert!(!has_product_policy_key(&keys, "fongap-labs/ai-gateway", "alpha"));
        assert!(has_product_policy_key(&keys, "fongap-labs/internal-vault", "alpha"));
    }

    #[test]
    fn gaps_name_the_policy_that_needs_an_entry() {
        let gaps = gaps_for_keys(
            &[],
            "fongap-labs/internal-vault",
            &["server-edge".to_string()].into_iter().collect(),
        );
        assert_eq!(
            gaps,
            [DeployGap {
                product: "server-edge".to_string(),
                missing: vec!["deploy-secrets.json".to_string()]
            }]
        );
        let hint = format_gap_hint(&gaps);
        assert!(hint.contains("### Deploy Configuration Gaps"));
        assert!(hint.contains("`server-edge`"));
        assert!(hint.contains("policies/deploy-secrets.json"));
        assert_eq!(format_gap_hint(&[]), "");
        let keys = vec!["fongap-labs/internal-vault/server-edge".to_string()];
        assert!(gaps_for_keys(
            &keys,
            "fongap-labs/internal-vault",
            &["server-edge".to_string()].into_iter().collect()
        )
        .is_empty());
    }
}
