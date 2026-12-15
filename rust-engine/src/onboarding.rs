//! Organization repository onboarding.
//!
//! The App inventory is discovery, never authority: the versioned access
//! policy grants capabilities, and automatic onboarding may only add the basic
//! `pr` grant through the existing hard merge gate.

use std::collections::{BTreeMap, BTreeSet};

use base64::Engine;
use serde_json::{Map, Value};

use crate::github::GithubClient;
use crate::policy::parse_repository_policy;

pub const CONTROL_REPOSITORY: &str = "fongap-labs/action-worker";
pub const POLICY_PATH: &str = "policies/repository-access.json";
pub const ONBOARDING_BRANCH: &str = "automation/organization-onboarding";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstalledRepo {
    pub full_name: String,
    pub owner_login: String,
    pub default_branch: String,
    pub archived: bool,
    pub disabled: bool,
    pub fork: bool,
}

impl InstalledRepo {
    pub fn from_json(value: &Value) -> Self {
        let text = |path: &[&str]| -> String {
            let mut current = value;
            for key in path {
                current = current.get(key).unwrap_or(&Value::Null);
            }
            current.as_str().unwrap_or("").to_string()
        };
        Self {
            full_name: text(&["full_name"]),
            owner_login: text(&["owner", "login"]),
            default_branch: text(&["default_branch"]),
            archived: value.get("archived").and_then(Value::as_bool).unwrap_or(false),
            disabled: value.get("disabled").and_then(Value::as_bool).unwrap_or(false),
            fork: value.get("fork").and_then(Value::as_bool).unwrap_or(false),
        }
    }
}

struct PolicyView {
    organization: String,
    excluded: Vec<String>,
    grants: BTreeMap<String, Vec<String>>,
}

fn is_iso_date(value: &str) -> bool {
    let bytes = value.as_bytes();
    let date = bytes.len() >= 10
        && bytes[..10].iter().enumerate().all(|(index, byte)| {
            if matches!(index, 4 | 7) {
                *byte == b'-'
            } else {
                byte.is_ascii_digit()
            }
        });
    if !date {
        return false;
    }
    let year: u32 = value[..4].parse().unwrap_or(0);
    let month: u32 = value[5..7].parse().unwrap_or(0);
    let day: u32 = value[8..10].parse().unwrap_or(0);
    year >= 1970 && (1..=12).contains(&month) && (1..=31).contains(&day)
}

fn policy_view(value: &Value) -> Result<PolicyView, String> {
    let object = value
        .as_object()
        .ok_or_else(|| "Repository access policy is not an object.".to_string())?;
    let excluded = object
        .get("excluded_repositories")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect::<Vec<String>>()
        });
    let valid = object.get("schema_version").and_then(Value::as_i64) == Some(1)
        && object.get("organization").and_then(Value::as_str) == Some("fongap-labs")
        && object
            .get("auto_enroll_created_after")
            .and_then(Value::as_str)
            .is_some_and(is_iso_date)
        && excluded.as_ref().is_some_and(|items| {
            items.len()
                == object
                    .get("excluded_repositories")
                    .and_then(Value::as_array)
                    .map(Vec::len)
                    .unwrap_or(0)
                && items.iter().all(|name| crate::is_repository_name(name))
        })
        && object.get("grants").is_some_and(Value::is_object);
    if !valid {
        return Err("Repository access policy is invalid.".to_string());
    }
    let grants = parse_repository_policy(object.get("grants").unwrap_or(&Value::Null))
        .map_err(|error| error.message)?;
    let excluded = excluded.unwrap_or_default();
    for name in &excluded {
        if grants.contains_key(name) {
            return Err(format!(
                "Excluded repository must not retain a governance grant: {name}"
            ));
        }
    }
    if grants.keys().any(|name| !name.starts_with("fongap-labs/")) {
        return Err("Cross-organization grant is forbidden.".to_string());
    }
    Ok(PolicyView {
        organization: "fongap-labs".to_string(),
        excluded,
        grants,
    })
}

pub fn format_onboarding_policy(policy: &Value) -> String {
    format!(
        "{}\n",
        serde_json::to_string_pretty(policy).unwrap_or_else(|_| "{}".to_string())
    )
}

fn grants_value(grants: &BTreeMap<String, Vec<String>>) -> Value {
    let mut object = Map::new();
    for (name, capabilities) in grants {
        object.insert(
            name.clone(),
            Value::Array(capabilities.iter().cloned().map(Value::String).collect()),
        );
    }
    Value::Object(object)
}

pub fn plan_onboarding(
    value: &Value,
    installed: &[InstalledRepo],
    stable_branch: &str,
) -> Result<Value, String> {
    let policy = policy_view(value)?;
    let mut grants = policy.grants.clone();
    let excluded: BTreeSet<&str> = policy.excluded.iter().map(String::as_str).collect();
    let mut found = BTreeSet::new();
    for repository in installed {
        if !crate::is_repository_name(&repository.full_name)
            || repository.owner_login != policy.organization
            || !repository
                .full_name
                .starts_with(&format!("{}/", policy.organization))
        {
            return Err("Invalid or cross-organization installation inventory.".to_string());
        }
        if !found.insert(repository.full_name.clone()) {
            return Err("Duplicate installed repository.".to_string());
        }
        if grants.contains_key(&repository.full_name)
            || excluded.contains(repository.full_name.as_str())
            || repository.archived
            || repository.disabled
            || repository.fork
            || repository.default_branch != stable_branch
        {
            continue;
        }
        grants.insert(repository.full_name.clone(), vec!["pr".to_string()]);
    }
    let mut result = value.clone();
    if let Some(object) = result.as_object_mut() {
        object.insert("grants".to_string(), grants_value(&grants));
    }
    Ok(result)
}

pub fn safe_onboarding_only(
    initial: &Value,
    candidate: &Value,
    installed: &[InstalledRepo],
    stable_branch: &str,
) -> Result<bool, String> {
    let before = policy_view(initial)?;
    let after = policy_view(candidate)?;
    if initial.get("schema_version") != candidate.get("schema_version")
        || before.organization != after.organization
        || initial.get("auto_enroll_created_after") != candidate.get("auto_enroll_created_after")
        || initial.get("excluded_repositories") != candidate.get("excluded_repositories")
    {
        return Ok(false);
    }
    let allowed = plan_onboarding(initial, installed, stable_branch)?;
    let allowed = policy_view(&allowed)?;
    for (repository, grants) in &before.grants {
        if after.grants.get(repository) != Some(grants) {
            return Ok(false);
        }
    }
    if after.grants.len() <= before.grants.len() {
        return Ok(false);
    }
    for (repository, grants) in &after.grants {
        if before.grants.contains_key(repository) {
            continue;
        }
        if grants != &vec!["pr".to_string()] || !allowed.grants.contains_key(repository) {
            return Ok(false);
        }
    }
    Ok(true)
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

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn installation_repos(client: &GithubClient) -> Result<Vec<InstalledRepo>, String> {
    let mut repos = Vec::new();
    for page in 1..=100 {
        let body = client
            .get(&format!(
                "installation/repositories?per_page=100&page={page}"
            ))
            .map_err(|error| error.message)?;
        let entries = body
            .get("repositories")
            .and_then(Value::as_array)
            .ok_or_else(|| "Invalid App repository inventory.".to_string())?;
        repos.extend(entries.iter().map(InstalledRepo::from_json));
        if entries.len() < 100 {
            return Ok(repos);
        }
    }
    Err("GitHub App inventory exceeds the 10,000-repository scan limit.".to_string())
}

fn read_repository_text(
    client: &GithubClient,
    reference: &str,
    filename: &str,
) -> Result<(String, String), String> {
    let path = format!(
        "repos/{CONTROL_REPOSITORY}/contents/{filename}?ref={}",
        encode_component(reference)
    );
    let result = client.get(&path).map_err(|error| error.message)?;
    let encoding = text(&result, "encoding");
    let content = text(&result, "content");
    let sha = text(&result, "sha");
    if encoding != "base64" || content.is_empty() || sha.is_empty() {
        return Err("Unexpected repository file response.".to_string());
    }
    let compact: String = content.chars().filter(|character| !character.is_whitespace()).collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .map_err(|_| "Unexpected repository file response.".to_string())?;
    Ok((
        String::from_utf8(bytes)
            .map_err(|_| "Unexpected repository file response.".to_string())?,
        sha.to_string(),
    ))
}

fn read_file(
    client: &GithubClient,
    reference: &str,
) -> Result<(Value, String), String> {
    let (content, sha) = read_repository_text(client, reference, POLICY_PATH)?;
    let value: Value = serde_json::from_str(&content)
        .map_err(|_| "Repository access policy is invalid.".to_string())?;
    policy_view(&value)?;
    Ok((value, sha))
}

fn merge_existing(
    read: &GithubClient,
    write: &GithubClient,
    inventory: &[InstalledRepo],
    base: &Value,
    pull: &Value,
    stable_branch: &str,
) -> Result<(), String> {
    let number = pull.get("number").and_then(Value::as_i64).unwrap_or(0);
    let head = pull.get("head").unwrap_or(&Value::Null);
    let target = pull.get("base").unwrap_or(&Value::Null);
    let current_sha = text(head, "sha");
    let head_repo = head.get("repo").unwrap_or(&Value::Null);
    if number < 1
        || !is_sha(current_sha)
        || text(head, "ref") != ONBOARDING_BRANCH
        || text(head_repo, "full_name") != CONTROL_REPOSITORY
        || text(target, "ref") != stable_branch
    {
        return Err("Untrusted auto-enrollment PR metadata.".to_string());
    }
    let base_grants = base
        .get("grants")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let needed = plan_onboarding(base, inventory, stable_branch)?
        .get("grants")
        .and_then(Value::as_object)
        .map(|grants| {
            grants
                .keys()
                .filter(|name| !base_grants.contains_key(*name))
                .count()
        })
        .unwrap_or(0);
    if needed == 0 {
        write
            .request(
                "PATCH",
                &format!("repos/{CONTROL_REPOSITORY}/pulls/{number}"),
                Some(&serde_json::json!({"state": "closed"})),
            )
            .map_err(|error| error.message)?;
        println!("Closed superseded repository enrollment PR #{number}; policy is current.");
        return Ok(());
    }
    let files = read
        .get(&format!(
            "repos/{CONTROL_REPOSITORY}/pulls/{number}/files?per_page=100"
        ))
        .map_err(|error| error.message)?;
    let files = files
        .as_array()
        .ok_or_else(|| "Automatic enrollment PR may change only the repository access policy.".to_string())?;
    if files.len() != 1 || text(&files[0], "filename") != POLICY_PATH {
        return Err(
            "Automatic enrollment PR may change only the repository access policy.".to_string(),
        );
    }
    let candidate = read_file(read, current_sha)?;
    if !safe_onboarding_only(base, &candidate.0, inventory, stable_branch)? {
        return Err(
            "Automatic enrollment PR does not contain only permitted basic PR grants.".to_string(),
        );
    }
    let checks = read
        .get(&format!(
            "repos/{CONTROL_REPOSITORY}/commits/{current_sha}/check-runs?check_name=validate-merge&per_page=100"
        ))
        .map_err(|error| error.message)?;
    let checks = checks
        .get("check_runs")
        .and_then(Value::as_array)
        .ok_or_else(|| "Invalid CI gate response.".to_string())?;
    let verified = checks.iter().any(|check| {
        text(check, "name") == "validate-merge"
            && text(check, "status") == "completed"
            && text(check, "conclusion") == "success"
            && check.get("app").and_then(|app| app.get("id")).and_then(Value::as_i64) == Some(15368)
            && text(check, "head_sha") == current_sha
    });
    if !verified {
        println!(
            "Enrollment PR #{number} awaits a successful original validate-merge check."
        );
        return Ok(());
    }
    let result = write
        .request(
            "PUT",
            &format!("repos/{CONTROL_REPOSITORY}/pulls/{number}/merge"),
            Some(&serde_json::json!({"sha": current_sha, "merge_method": "squash"})),
        )
        .map_err(|error| error.message)?;
    if result.get("merged").and_then(Value::as_bool) != Some(true) {
        return Err("GitHub did not confirm the enrollment merge.".to_string());
    }
    println!("Merged verified repository enrollment PR #{number}.");
    Ok(())
}

pub fn run(
    inventory: &GithubClient,
    read: &GithubClient,
    write: &GithubClient,
    base: &Value,
    stable_branch: &str,
) -> Result<(), String> {
    let repositories = installation_repos(inventory)?;
    let pulls = read
        .get(&format!(
            "repos/{CONTROL_REPOSITORY}/pulls?state=open&head=fongap-labs:{}&per_page=100",
            encode_component(ONBOARDING_BRANCH)
        ))
        .map_err(|error| error.message)?;
    let pulls = pulls
        .as_array()
        .ok_or_else(|| "Invalid open PR response.".to_string())?;
    if pulls.len() > 1 {
        return Err("Multiple active auto-enrollment PRs.".to_string());
    }
    if pulls.len() == 1 {
        return merge_existing(read, write, &repositories, base, &pulls[0], stable_branch);
    }
    let next = plan_onboarding(base, &repositories, stable_branch)?;
    let base_grants = base
        .get("grants")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let additions: Vec<String> = next
        .get("grants")
        .and_then(Value::as_object)
        .map(|grants| {
            grants
                .keys()
                .filter(|name| !base_grants.contains_key(*name))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    if additions.is_empty() {
        println!(
            "Inventory reconciled: {} accessible repositories; no new grants.",
            repositories.len()
        );
        return Ok(());
    }
    let main_head = read
        .get(&format!(
            "repos/{CONTROL_REPOSITORY}/git/ref/heads/{stable_branch}"
        ))
        .map_err(|error| error.message)?;
    let main_sha = main_head
        .get("object")
        .and_then(|object| object.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !is_sha(main_sha) {
        return Err("Cannot resolve trusted control stable SHA.".to_string());
    }
    let refs = read
        .get(&format!(
            "repos/{CONTROL_REPOSITORY}/git/matching-refs/heads/{ONBOARDING_BRANCH}"
        ))
        .map_err(|error| error.message)?;
    let refs = refs
        .as_array()
        .ok_or_else(|| "Invalid automation branch reference response.".to_string())?;
    if refs
        .iter()
        .any(|reference| text(reference, "ref") == format!("refs/heads/{ONBOARDING_BRANCH}"))
    {
        write
            .request(
                "DELETE",
                &format!(
                    "repos/{CONTROL_REPOSITORY}/git/refs/heads/{ONBOARDING_BRANCH}"
                ),
                None,
            )
            .map_err(|error| error.message)?;
    }
    write
        .request(
            "POST",
            &format!("repos/{CONTROL_REPOSITORY}/git/refs"),
            Some(&serde_json::json!({
                "ref": format!("refs/heads/{ONBOARDING_BRANCH}"),
                "sha": main_sha
            })),
        )
        .map_err(|error| error.message)?;
    let current = read_file(read, main_sha)?;
    if serde_json::to_string(&current.0).ok() != serde_json::to_string(base).ok() {
        return Err("Control policy changed since checkout; refusing stale enrollment.".to_string());
    }
    let content = format_onboarding_policy(&next);
    let encoded = base64::engine::general_purpose::STANDARD.encode(content.as_bytes());
    write
        .request(
            "PUT",
            &format!("repos/{CONTROL_REPOSITORY}/contents/{POLICY_PATH}"),
            Some(&serde_json::json!({
                "message": "chore(governance): automatically enroll new repositories for PR checks\n\n按授权清单补充新仓库的合并请求治理权限。",
                "branch": ONBOARDING_BRANCH,
                "sha": current.1,
                "content": encoded
            })),
        )
        .map_err(|error| error.message)?;
    let body = [
        "GitHub App inventory discovered these repositories on the configured stable branch:"
            .to_string(),
        additions
            .iter()
            .map(|name| format!("- `{name}`: `pr` only"))
            .collect::<Vec<String>>()
            .join("\n"),
        String::new(),
        "No task, release, deploy, secrets or bypass permissions are granted.".to_string(),
        "This change is restricted to the canonical policy and must pass the existing validate-merge before merge.".to_string(),
    ]
    .join("\n");
    let pull = write
        .request(
            "POST",
            &format!("repos/{CONTROL_REPOSITORY}/pulls"),
            Some(&serde_json::json!({
                "title": "chore(governance): auto-enroll new organization repositories",
                "head": ONBOARDING_BRANCH,
                "base": stable_branch,
                "body": body
            })),
        )
        .map_err(|error| error.message)?;
    let number = pull.get("number").and_then(Value::as_i64).unwrap_or(0);
    if number < 1 {
        return Err("GitHub did not confirm the enrollment PR.".to_string());
    }
    println!(
        "Opened auto-enrollment PR #{number} for {} new repositories.",
        additions.len()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const STABLE: &str = "main";

    fn policy() -> Value {
        json!({
            "schema_version": 1,
            "organization": "fongap-labs",
            "auto_enroll_created_after": "2026-11-07T00:00:00Z",
            "excluded_repositories": ["fongap-labs/retired-fixture"],
            "grants": {
                "fongap-labs/action-worker": ["pr", "task"],
                "fongap-labs/ai-gateway": ["pr", "task", "deploy"]
            }
        })
    }

    fn repo(name: &str) -> InstalledRepo {
        InstalledRepo {
            full_name: format!("fongap-labs/{name}"),
            owner_login: "fongap-labs".to_string(),
            default_branch: STABLE.to_string(),
            archived: false,
            disabled: false,
            fork: false,
        }
    }

    #[test]
    fn new_repositories_get_only_pr() {
        let next = plan_onboarding(
            &policy(),
            &[repo("action-worker"), repo("new-service"), repo("another")],
            STABLE,
        )
        .unwrap();
        assert_eq!(next["grants"]["fongap-labs/action-worker"], json!(["pr", "task"]));
        assert_eq!(next["grants"]["fongap-labs/new-service"], json!(["pr"]));
        assert_eq!(
            plan_onboarding(&next, &[repo("new-service")], STABLE).unwrap(),
            next
        );
        assert!(safe_onboarding_only(
            &policy(),
            &next,
            &[repo("new-service"), repo("another")],
            STABLE
        )
        .unwrap());
    }

    #[test]
    fn inactive_excluded_and_off_branch_repositories_are_not_enrolled() {
        let mut archived = repo("archive");
        archived.archived = true;
        let mut disabled = repo("disabled");
        disabled.disabled = true;
        let mut fork = repo("fork");
        fork.fork = true;
        let mut master = repo("master");
        master.default_branch = "master".to_string();
        let result = plan_onboarding(
            &policy(),
            &[
                repo("retired-fixture"),
                repo("old"),
                archived,
                disabled,
                fork,
                master,
            ],
            STABLE,
        )
        .unwrap();
        assert_eq!(result["grants"]["fongap-labs/old"], json!(["pr"]));
        for name in ["retired-fixture", "archive", "disabled", "fork", "master"] {
            assert!(result["grants"].get(format!("fongap-labs/{name}")).is_none());
        }
    }

    #[test]
    fn untrusted_inventory_and_privilege_changes_fail_closed() {
        assert!(plan_onboarding(&policy(), &[repo("repeat"), repo("repeat")], STABLE).is_err());
        let mut wrong = repo("wrong");
        wrong.full_name = "outside/wrong".to_string();
        assert!(plan_onboarding(&policy(), &[wrong], STABLE).is_err());
        assert!(plan_onboarding(
            &json!({"schema_version": 1, "organization": "fongap-labs", "auto_enroll_created_after": "2026-11-07T00:00:00Z", "excluded_repositories": [], "grants": {"outside/repo": ["pr"]}}),
            &[],
            STABLE
        )
        .is_err());
        let mut conflicting = policy();
        conflicting["grants"]["fongap-labs/retired-fixture"] = json!(["pr"]);
        assert!(plan_onboarding(&conflicting, &[], STABLE).is_err());
        let inventory = [repo("new-service")];
        let candidate = plan_onboarding(&policy(), &inventory, STABLE).unwrap();
        let mut escalated = candidate.clone();
        escalated["grants"]["fongap-labs/new-service"] = json!(["pr", "deploy"]);
        assert!(!safe_onboarding_only(&policy(), &escalated, &inventory, STABLE).unwrap());
        let mut altered = candidate.clone();
        altered["grants"]["fongap-labs/ai-gateway"] = json!(["pr", "task"]);
        assert!(!safe_onboarding_only(&policy(), &altered, &inventory, STABLE).unwrap());
        assert!(!safe_onboarding_only(&policy(), &candidate, &[], STABLE).unwrap());
    }

    #[test]
    fn serialized_policy_round_trips() {
        let next = plan_onboarding(&policy(), &[repo("new-service")], STABLE).unwrap();
        let parsed: Value = serde_json::from_str(&format_onboarding_policy(&next)).unwrap();
        assert_eq!(parsed, next);
        assert!(format_onboarding_policy(&next).ends_with('\n'));
    }
}
