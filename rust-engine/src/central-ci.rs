//! Central CI bridge enrollment for installed organization repositories.
//!
//! Discovery comes from the App inventory, but the bridge is written only from
//! the exact template approved by the security policy. Every write is scoped to
//! the repositories resolved in the plan step.

use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::github::{GithubClient, GithubRead};
use crate::policy::parse_branch_policy;

pub const CONTROL_REPOSITORY: &str = "fongap-labs/action-worker";
pub const BRIDGE_PATH: &str = ".github/workflows/notify-action-worker.yml";
pub const TEMPLATE_PATH: &str = "templates/bridge/notify-action-worker.yml";
pub const ONBOARDING_BRANCH: &str = "automation/central-ci-onboarding";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InventoryRepo {
    pub full_name: String,
    pub archived: bool,
    pub disabled: bool,
    pub default_branch: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeTarget {
    pub repository: String,
    pub default_branch: String,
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

fn hex_sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub fn read_installation_inventory(
    reader: &dyn GithubRead,
) -> Result<Vec<InventoryRepo>, String> {
    let mut inventory = Vec::new();
    let mut total: i64 = -1;
    for page in 1..=100 {
        let response = reader
            .get(&format!(
                "installation/repositories?per_page=100&page={page}"
            ))
            .map_err(|error| error.message)?;
        let total_count = response
            .get("total_count")
            .and_then(Value::as_i64)
            .filter(|value| *value >= 0)
            .ok_or_else(|| "Security inventory page is invalid.".to_string())?;
        let repositories = response
            .get("repositories")
            .and_then(Value::as_array)
            .ok_or_else(|| "Security inventory page is invalid.".to_string())?;
        if total < 0 {
            total = total_count;
        }
        if total_count != total || repositories.len() > 100 {
            return Err("Security inventory changed during pagination.".to_string());
        }
        for item in repositories {
            let full_name = item.get("full_name").and_then(Value::as_str);
            let archived = item.get("archived").and_then(Value::as_bool);
            if full_name.is_none()
                || !item.get("private").is_some_and(Value::is_boolean)
                || archived.is_none()
            {
                return Err("Security inventory item is invalid.".to_string());
            }
            inventory.push(InventoryRepo {
                full_name: full_name.unwrap_or("").to_string(),
                archived: archived.unwrap_or(false),
                disabled: item.get("disabled").and_then(Value::as_bool) == Some(true),
                default_branch: item
                    .get("default_branch")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            });
        }
        if inventory.len() as i64 == total {
            return Ok(inventory);
        }
        if inventory.len() as i64 > total || repositories.is_empty() {
            return Err("Security inventory is incomplete.".to_string());
        }
    }
    Err("Security inventory exceeds pagination limits.".to_string())
}

pub fn select_bridge_candidates(
    inventory: &[InventoryRepo],
    control: &str,
    branch_policy: &Value,
) -> Result<Vec<BridgeTarget>, String> {
    let policy = parse_branch_policy(branch_policy).map_err(|error| error.message)?;
    let control_default = policy
        .default_branch(control)
        .ok_or_else(|| "Central CI control branch is not governed.".to_string())?;
    let is_managed = |value: &str| {
        value
            .split_once('/')
            .is_some_and(|(owner, name)| owner == "fongap-labs" && !name.is_empty())
            && value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-' | b'/'))
    };
    if !is_managed(control) {
        return Err("Central CI control identity is invalid.".to_string());
    }
    let mut seen = std::collections::BTreeSet::new();
    let mut targets = Vec::new();
    for item in inventory {
        if !is_managed(&item.full_name) || !seen.insert(item.full_name.clone()) {
            return Err("Central CI inventory identity is invalid.".to_string());
        }
        if item.full_name == control || item.archived || item.disabled {
            continue;
        }
        // A governed repository declares its own default branch; an
        // ungoverned installed repository follows the control plane.
        let expected = policy
            .default_branch(&item.full_name)
            .unwrap_or(control_default);
        if item.default_branch.as_deref() != Some(expected) {
            return Err("Central CI inventory has an unsupported default branch.".to_string());
        }
        targets.push(BridgeTarget {
            repository: item.full_name.clone(),
            default_branch: item.default_branch.clone().unwrap_or_default(),
        });
    }
    targets.sort_by(|left, right| left.repository.cmp(&right.repository));
    Ok(targets)
}

fn has_pending_bridge_pull_request(
    reader: &dyn GithubRead,
    repository: &str,
    stable: &str,
) -> Result<bool, String> {
    let pulls = reader
        .get(&format!(
            "repos/{repository}/pulls?state=open&base={stable}&per_page=100"
        ))
        .map_err(|error| error.message)?;
    let pulls = pulls
        .as_array()
        .filter(|pulls| pulls.len() < 100)
        .ok_or_else(|| "Central CI pending PR inventory is incomplete.".to_string())?;
    for pull in pulls {
        let number = pull
            .get("number")
            .and_then(Value::as_i64)
            .ok_or_else(|| "Central CI pending PR identity is invalid.".to_string())?;
        let files = reader
            .get(&format!(
                "repos/{repository}/pulls/{number}/files?per_page=100"
            ))
            .map_err(|error| error.message)?;
        let files = files
            .as_array()
            .filter(|files| files.len() < 100)
            .ok_or_else(|| "Central CI pending PR file list is incomplete.".to_string())?;
        if files
            .iter()
            .any(|file| text(file, "filename") == BRIDGE_PATH)
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn has_initialized_main(
    reader: &dyn GithubRead,
    repository: &str,
    stable: &str,
) -> Result<bool, String> {
    match reader.get(&format!("repos/{repository}/git/ref/heads/{stable}")) {
        Ok(reference) => {
            let sha = reference
                .get("object")
                .and_then(|object| object.get("sha"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if !is_sha(sha) {
                return Err("Central CI stable reference is invalid.".to_string());
            }
            Ok(true)
        }
        Err(error) if error.status == Some(409) => {
            let metadata = reader
                .get(&format!("repos/{repository}"))
                .map_err(|error| error.message)?;
            if text(&metadata, "full_name") != repository
                || text(&metadata, "default_branch") != stable
                || metadata.get("size").and_then(Value::as_i64) != Some(0)
                || metadata.get("archived").and_then(Value::as_bool) != Some(false)
            {
                return Err("Central CI 409 is not a verified empty repository.".to_string());
            }
            Ok(false)
        }
        Err(error) => Err(error.message),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MissingBridges {
    pub targets: Vec<BridgeTarget>,
    pub pending: usize,
    pub uninitialized: usize,
}

pub fn missing_bridges(
    reader: &dyn GithubRead,
    candidates: &[BridgeTarget],
) -> Result<MissingBridges, String> {
    let mut targets = Vec::new();
    let mut pending = 0;
    let mut uninitialized = 0;
    for candidate in candidates {
        let path = format!(
            "repos/{}/contents/{BRIDGE_PATH}?ref={}",
            candidate.repository,
            encode_component(&candidate.default_branch)
        );
        match reader.get(&path) {
            Ok(response) => {
                if text(&response, "type") != "file" {
                    return Err("Central CI bridge metadata is invalid.".to_string());
                }
            }
            Err(error) if error.is_missing() => {
                if has_pending_bridge_pull_request(
                    reader,
                    &candidate.repository,
                    &candidate.default_branch,
                )? {
                    pending += 1;
                } else if has_initialized_main(
                    reader,
                    &candidate.repository,
                    &candidate.default_branch,
                )? {
                    targets.push(candidate.clone());
                } else {
                    uninitialized += 1;
                }
            }
            Err(error) => return Err(error.message),
        }
    }
    Ok(MissingBridges {
        targets,
        pending,
        uninitialized,
    })
}

fn approved_bridge_template() -> Result<String, String> {
    let template = std::fs::read_to_string(TEMPLATE_PATH)
        .map_err(|_| "Central CI bridge template is unavailable.".to_string())?;
    let policy_text = std::fs::read_to_string("policies/security.json")
        .map_err(|_| "Central CI bridge approval policy is invalid.".to_string())?;
    let policy: Value = serde_json::from_str(&policy_text)
        .map_err(|_| "Central CI bridge approval policy is invalid.".to_string())?;
    let approved = policy
        .get("approved_workflows")
        .and_then(Value::as_array)
        .ok_or_else(|| "Central CI bridge approval policy is invalid.".to_string())?;
    let digest = hex_sha256(template.as_bytes());
    if !approved.iter().any(|entry| {
        text(entry, "path") == BRIDGE_PATH && text(entry, "sha256") == digest
    }) {
        return Err(
            "Central CI bridge template does not match the approved security hash.".to_string(),
        );
    }
    Ok(template)
}

fn write_github(
    client: &GithubClient,
    path: &str,
    method: &str,
    payload: &Value,
) -> Result<Value, String> {
    client.request(method, path, Some(payload)).map_err(|error| {
        let action = if path.contains("/contents/") {
            "workflow-file"
        } else if path.contains("/git/refs") {
            "branch"
        } else {
            "pull-request"
        };
        format!(
            "Central CI {action} write rejected (HTTP {}).",
            error.status.unwrap_or(0)
        )
    })
}

fn decode_content(value: &Value) -> Result<String, String> {
    let encoding = text(value, "encoding");
    let content = text(value, "content");
    if encoding != "base64" || content.is_empty() {
        return Err("Central CI bridge content is invalid.".to_string());
    }
    let compact: String = content.chars().filter(|character| !character.is_whitespace()).collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .map_err(|_| "Central CI bridge content is invalid.".to_string())?;
    Ok(String::from_utf8_lossy(&bytes).to_string())
}

fn existing_onboarding(
    reader: &dyn GithubRead,
    target: &BridgeTarget,
    template: &str,
) -> Result<bool, String> {
    let repository = &target.repository;
    let query = encode_component(&format!("fongap-labs:{ONBOARDING_BRANCH}"));
    let response = reader
        .get(&format!(
            "repos/{repository}/pulls?state=open&head={query}&base={}&per_page=100",
            encode_component(&target.default_branch)
        ))
        .map_err(|error| error.message)?;
    let pulls = response
        .as_array()
        .filter(|pulls| pulls.len() <= 1)
        .ok_or_else(|| "Central CI onboarding pull request inventory is ambiguous.".to_string())?;
    let Some(pull) = pulls.first() else {
        return Ok(false);
    };
    let number = pull
        .get("number")
        .and_then(Value::as_i64)
        .filter(|number| *number >= 0)
        .ok_or_else(|| "Central CI onboarding pull request metadata is invalid.".to_string())?;
    let head = pull.get("head").unwrap_or(&Value::Null);
    let head_repo = head.get("repo").unwrap_or(&Value::Null);
    let head_sha = text(head, "sha");
    if text(head, "ref") != ONBOARDING_BRANCH
        || !is_sha(head_sha)
        || text(head_repo, "full_name") != *repository
    {
        return Err("Central CI onboarding pull request head is untrusted.".to_string());
    }
    let changed = reader
        .get(&format!(
            "repos/{repository}/pulls/{number}/files?per_page=100"
        ))
        .map_err(|error| error.message)?;
    let changed = changed.as_array();
    if changed.map(Vec::len) != Some(1)
        || changed.and_then(|items| items.first()).is_none_or(|file| {
            text(file, "filename") != BRIDGE_PATH || text(file, "status") != "added"
        })
    {
        return Err(
            "Central CI onboarding pull request changed unexpected files.".to_string(),
        );
    }
    let file = reader
        .get(&format!(
            "repos/{repository}/contents/{BRIDGE_PATH}?ref={head_sha}"
        ))
        .map_err(|error| error.message)?;
    if decode_content(&file)? != template {
        return Err("Central CI onboarding pull request content is untrusted.".to_string());
    }
    Ok(true)
}

fn create_bridge_pull_request(
    reader: &dyn GithubRead,
    writer: &GithubClient,
    target: &BridgeTarget,
    template: &str,
) -> Result<bool, String> {
    if existing_onboarding(reader, target, template)? {
        return Ok(false);
    }
    let repository = &target.repository;
    let reference = reader
        .get(&format!(
            "repos/{repository}/git/ref/heads/{}",
            target.default_branch
        ))
        .map_err(|error| error.message)?;
    let main_sha = reference
        .get("object")
        .and_then(|object| object.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !is_sha(main_sha) {
        return Err("Central CI target default branch cannot be verified.".to_string());
    }
    let mut has_existing_branch = false;
    match reader.get(&format!("repos/{repository}/git/ref/heads/{ONBOARDING_BRANCH}")) {
        Ok(existing) => {
            let existing_sha = existing
                .get("object")
                .and_then(|object| object.get("sha"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if existing_sha != main_sha {
                return Err(
                    "Central CI onboarding branch contains unverified work.".to_string(),
                );
            }
            has_existing_branch = true;
        }
        Err(error) if error.is_missing() => {}
        Err(error) => return Err(error.message),
    }
    if !has_existing_branch {
        write_github(
            writer,
            &format!("repos/{repository}/git/refs"),
            "POST",
            &json!({"ref": format!("refs/heads/{ONBOARDING_BRANCH}"), "sha": main_sha}),
        )?;
    }
    write_github(
        writer,
        &format!("repos/{repository}/contents/{BRIDGE_PATH}"),
        "PUT",
        &json!({
            "message": "chore: add approved central CI notification bridge\n\n接入已批准的中央持续集成通知桥接，补齐新仓库门禁。",
            "branch": ONBOARDING_BRANCH,
            "content": base64::engine::general_purpose::STANDARD.encode(template.as_bytes())
        }),
    )?;
    let body = [
        "由 Action Worker 已授权仓库清单自动发现缺失的中央 CI 通知桥接。",
        "本 PR 仅添加经过安全哈希批准的固定工作流，不修改业务源码、凭据、Ruleset 或合并规则。",
        "须经原有中央 CI 和 GitHub Ruleset 验证，严禁绕过门禁。",
    ]
    .join("\n");
    let result = write_github(
        writer,
        &format!("repos/{repository}/pulls"),
        "POST",
        &json!({
            "title": "chore: 接入中央 CI 安全门禁",
            "head": ONBOARDING_BRANCH,
            "base": target.default_branch,
            "body": body
        }),
    )?;
    if result
        .get("number")
        .and_then(Value::as_i64)
        .filter(|number| *number >= 0)
        .is_none()
    {
        return Err("Central CI onboarding pull request was not confirmed.".to_string());
    }
    Ok(true)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnrollmentOutcome {
    pub masks: Vec<String>,
    pub outputs: Vec<String>,
    pub message: String,
}

pub fn run(
    reader: &dyn GithubRead,
    writer_token: &str,
    mode: &str,
    targets_json: &str,
    branch_policy: &Value,
) -> Result<EnrollmentOutcome, String> {
    let inventory = read_installation_inventory(reader)?;
    let candidates = select_bridge_candidates(&inventory, CONTROL_REPOSITORY, branch_policy)?;
    let missing = missing_bridges(reader, &candidates)?;
    if missing.targets.len() > 500 {
        return Err("Central CI write token scope exceeds the safe batch limit.".to_string());
    }
    if mode == "plan" {
        approved_bridge_template()?;
        let masks = missing
            .targets
            .iter()
            .map(|item| {
                format!(
                    "::add-mask::{}",
                    item.repository.split('/').nth(1).unwrap_or("")
                )
            })
            .collect();
        let targets_value: Vec<Value> = missing
            .targets
            .iter()
            .map(|item| json!({"repository": item.repository, "default_branch": item.default_branch}))
            .collect();
        let outputs = vec![
            format!("has_targets={}", !missing.targets.is_empty()),
            format!(
                "repositories_csv={}",
                missing
                    .targets
                    .iter()
                    .map(|item| item.repository.split('/').nth(1).unwrap_or(""))
                    .collect::<Vec<&str>>()
                    .join(",")
            ),
            format!("targets_json={}", Value::Array(targets_value)),
        ];
        return Ok(EnrollmentOutcome {
            masks,
            outputs,
            message: format!(
                "Central CI discovery: {} accessible, {} bridge PR candidates, {} existing bridge PRs pending, {} empty repositories deferred without coverage; identities withheld.",
                inventory.len(),
                missing.targets.len(),
                missing.pending,
                missing.uninitialized
            ),
        });
    }
    let selected: Value = serde_json::from_str(targets_json)
        .map_err(|_| "Central CI scoped target list is invalid.".to_string())?;
    let missing_value = Value::Array(
        missing
            .targets
            .iter()
            .map(|item| json!({"repository": item.repository, "default_branch": item.default_branch}))
            .collect(),
    );
    if writer_token.is_empty()
        || !selected.is_array()
        || serde_json::to_string(&selected).ok() != serde_json::to_string(&missing_value).ok()
        || missing.targets.is_empty()
    {
        return Err("Central CI bridge write scope changed or was not authorized.".to_string());
    }
    let template = approved_bridge_template()?;
    let writer = GithubClient::from_env(writer_token);
    let mut created = 0;
    let mut already_pending = 0;
    for target in &missing.targets {
        if create_bridge_pull_request(reader, &writer, target, &template)? {
            created += 1;
        } else {
            already_pending += 1;
        }
    }
    Ok(EnrollmentOutcome {
        masks: Vec::new(),
        outputs: Vec::new(),
        message: format!(
            "Central CI bridge enrollment: {created} PRs created, {already_pending} approved PRs pending; repository identities withheld."
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::GithubError;
    use serde_json::json;

    fn branch_policy() -> Value {
        json!({
            "schema_version": 2,
            "repositories": {
                CONTROL_REPOSITORY: {
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "channels": ["stable"], "ruleset": {"name": "Central main", "template": "protected-branch"}},
                        "next": {"line_id": "next", "channels": ["beta"], "ruleset": {"name": "Central next", "template": "protected-branch"}}
                    }
                }
            }
        })
    }

    fn repo(name: &str, archived: bool, disabled: bool) -> InventoryRepo {
        InventoryRepo {
            full_name: format!("fongap-labs/{name}"),
            archived,
            disabled,
            default_branch: Some("main".to_string()),
        }
    }

    #[test]
    fn central_ci_covers_every_active_installed_repository() {
        let inventory = [
            repo("action-worker", false, false),
            repo("old-private", false, false),
            repo("new-public", false, false),
            repo("archived", true, false),
        ];
        let targets = select_bridge_candidates(&inventory, CONTROL_REPOSITORY, &branch_policy()).unwrap();
        assert_eq!(
            targets,
            [
                BridgeTarget { repository: "fongap-labs/new-public".to_string(), default_branch: "main".to_string() },
                BridgeTarget { repository: "fongap-labs/old-private".to_string(), default_branch: "main".to_string() }
            ]
        );
    }

    #[test]
    fn enrollment_rejects_duplicate_external_and_unsupported_identities() {
        let duplicate = [repo("same", false, false), repo("same", false, false)];
        assert!(select_bridge_candidates(&duplicate, CONTROL_REPOSITORY, &branch_policy()).is_err());
        let mut external = repo("wrong", false, false);
        external.full_name = "external/repository".to_string();
        assert!(select_bridge_candidates(&[external], CONTROL_REPOSITORY, &branch_policy()).is_err());
        let mut master = repo("master", false, false);
        master.default_branch = Some("master".to_string());
        assert!(select_bridge_candidates(&[master], CONTROL_REPOSITORY, &branch_policy()).is_err());
    }

    struct FakeReader {
        handler: Box<dyn Fn(&str) -> Result<Value, GithubError>>,
    }

    impl GithubRead for FakeReader {
        fn get(&self, path: &str) -> Result<Value, GithubError> {
            (self.handler)(path)
        }
    }

    fn missing(code: Option<u16>) -> GithubError {
        GithubError {
            status: code,
            message: format!("HTTP {}", code.unwrap_or(0)),
        }
    }

    #[test]
    fn empty_repositories_defer_bridge_creation() {
        let repository = "fongap-labs/new-public".to_string();
        let calls = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let handler_calls = calls.clone();
        let handler_repository = repository.clone();
        let reader = FakeReader {
            handler: Box::new(move |path| {
                handler_calls.borrow_mut().push(path.to_string());
                if path.contains("/contents/") {
                    Err(missing(Some(404)))
                } else if path.contains("/pulls?state=open") {
                    Ok(json!([]))
                } else if path.contains("/git/ref/heads/main") {
                    Err(missing(Some(409)))
                } else if path == format!("repos/{handler_repository}") {
                    Ok(json!({"full_name": handler_repository, "default_branch": "main", "size": 0, "archived": false}))
                } else {
                    Err(missing(None))
                }
            }),
        };
        let outcome = missing_bridges(
            &reader,
            &[BridgeTarget { repository: repository.to_string(), default_branch: "main".to_string() }],
        )
        .unwrap();
        assert_eq!(
            outcome,
            MissingBridges { targets: Vec::new(), pending: 0, uninitialized: 1 }
        );
        let calls = calls.borrow().clone();
        assert!(calls.contains(&format!("repos/{repository}/git/ref/heads/main")));
        assert!(calls.contains(&format!("repos/{repository}")));
    }

    #[test]
    fn initialized_main_remains_an_enrollment_candidate() {
        let repository = "fongap-labs/new-public";
        let sha = "a".repeat(40);
        let reader = FakeReader {
            handler: Box::new(move |path| {
                if path.contains("/contents/") {
                    Err(missing(Some(404)))
                } else if path.contains("/pulls?state=open") {
                    Ok(json!([]))
                } else if path.contains("/git/ref/heads/main") {
                    Ok(json!({"object": {"sha": sha}}))
                } else {
                    Err(missing(None))
                }
            }),
        };
        let outcome = missing_bridges(
            &reader,
            &[BridgeTarget { repository: repository.to_string(), default_branch: "main".to_string() }],
        )
        .unwrap();
        assert_eq!(
            outcome,
            MissingBridges {
                targets: vec![BridgeTarget { repository: repository.to_string(), default_branch: "main".to_string() }],
                pending: 0,
                uninitialized: 0
            }
        );
    }

    #[test]
    fn unverified_409_and_permission_failures_remain_blocking() {
        let repository = "fongap-labs/new-public";
        for (status, size) in [(409, Some(1)), (409, None), (403, Some(0))] {
            let reader = FakeReader {
                handler: Box::new(move |path| {
                    if path.contains("/contents/") {
                        Err(missing(Some(404)))
                    } else if path.contains("/pulls?state=open") {
                        Ok(json!([]))
                    } else if path.contains("/git/ref/heads/main") {
                        Err(missing(Some(status)))
                    } else if path == format!("repos/{repository}") {
                        Ok(json!({"full_name": repository, "default_branch": "main", "size": size, "archived": false}))
                    } else {
                        Err(missing(None))
                    }
                }),
            };
            assert!(missing_bridges(
                &reader,
                &[BridgeTarget { repository: repository.to_string(), default_branch: "main".to_string() }],
            )
            .is_err());
        }
    }
}
