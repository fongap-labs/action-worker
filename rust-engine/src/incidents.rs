//! Managed-branch write incidents.
//!
//! Incidents remain blocking until a trusted maintainer explicitly resolves
//! them. A newer successful merge never retroactively validates an untrusted
//! write.

use serde_json::{json, Value};

use crate::github::{GithubClient, GithubRead};
use crate::policy::{PolicyError, PolicyResult};
use crate::provenance::managed_branch_label;

const TRUSTED_ASSOCIATIONS: [&str; 3] = ["OWNER", "MEMBER", "COLLABORATOR"];
const TRUSTED_AUTOMATION_LOGINS: [&str; 2] = ["fongap-action-worker[bot]", "fongap-bot[bot]"];
const RESOLVE_COMMENT: &str = "/resolve";

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn number(value: &Value, key: &str) -> f64 {
    value.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

fn incident_prefix(
    branch: &str,
    repository: &str,
    branch_policy: &Value,
) -> PolicyResult<String> {
    Ok(format!(
        "{} write incident:",
        managed_branch_label(branch, repository, branch_policy)?
    ))
}

fn is_incident(value: &Value, prefix: &str) -> bool {
    if !value.is_object() || value.get("pull_request").is_some_and(Value::is_object) {
        return false;
    }
    if !text(value, "title")
        .to_lowercase()
        .starts_with(&prefix.to_lowercase())
    {
        return false;
    }
    let association = text(value, "author_association").to_uppercase();
    if TRUSTED_ASSOCIATIONS.contains(&association.as_str()) {
        return true;
    }
    let user = value.get("user").unwrap_or(&Value::Null);
    TRUSTED_AUTOMATION_LOGINS.contains(&text(user, "login"))
        && text(user, "type") == "Bot"
}

fn access_error(repository: &str, status: u16, branch_label: &str) -> PolicyError {
    PolicyError::new(
        format!(
            "::error::Cannot inspect {branch_label} write incidents in {repository}: GitHub API HTTP {status}. Check that AW_CONTROL_TOKEN has access to this repository and Issues: read and write. The {branch_label} write audit cannot pass without reading unresolved incidents."
        ),
        77,
    )
}

fn is_resolved_by_comment(
    reader: &dyn GithubRead,
    repository: &str,
    issue_number: u64,
) -> bool {
    let comments = match reader.get(&format!(
        "repos/{repository}/issues/{issue_number}/comments?per_page=100"
    )) {
        Ok(comments) => comments,
        Err(_) => return false,
    };
    let Some(comments) = comments.as_array() else {
        return false;
    };
    comments.iter().any(|comment| {
        text(comment, "body").trim() == RESOLVE_COMMENT
            && TRUSTED_ASSOCIATIONS
                .contains(&text(comment, "author_association").to_uppercase().as_str())
    })
}

pub fn find_incidents(
    reader: &dyn GithubRead,
    repository: &str,
    state: &str,
    branch: &str,
    branch_policy: &Value,
) -> PolicyResult<Vec<Value>> {
    let prefix = incident_prefix(branch, repository, branch_policy)?;
    if !crate::is_repository_name(repository) {
        return Err(PolicyError::new("::error::Invalid incident repository.", 65));
    }
    let branch_label = managed_branch_label(branch, repository, branch_policy)?;
    let mut incidents = Vec::new();
    for page in 1..=100 {
        let response = match reader.get(&format!(
            "repos/{repository}/issues?state={state}&per_page=100&page={page}"
        )) {
            Ok(response) => response,
            Err(error) if matches!(error.status, Some(403 | 404)) => {
                return Err(access_error(
                    repository,
                    error.status.unwrap_or(0),
                    branch_label,
                ))
            }
            Err(error) => return Err(PolicyError::new(error.message, 65)),
        };
        let Some(rows) = response.as_array() else {
            return Err(PolicyError::new(
                format!("::error::Cannot verify {branch} write incidents."),
                65,
            ));
        };
        incidents.extend(rows.iter().filter(|row| is_incident(row, &prefix)).cloned());
        if rows.len() < 100 {
            return Ok(incidents);
        }
    }
    Err(PolicyError::new(
        format!(
            "::error::{branch_label} write incident search exceeded supported pagination."
        ),
        65,
    ))
}

pub fn find_active_incidents(
    reader: &dyn GithubRead,
    repository: &str,
    branch: &str,
    branch_policy: &Value,
    mut on_resolved: Option<&mut dyn FnMut(u64)>,
) -> PolicyResult<Vec<Value>> {
    let open = find_incidents(reader, repository, "open", branch, branch_policy)?;
    let mut active = Vec::new();
    for incident in open {
        let number = number(&incident, "number") as u64;
        if number > 0 && is_resolved_by_comment(reader, repository, number) {
            if let Some(callback) = on_resolved.as_mut() {
                callback(number);
            }
            continue;
        }
        active.push(incident);
    }
    Ok(active)
}

pub fn assert_no_open_managed_write_incidents(
    reader: &dyn GithubRead,
    issue_client: Option<&GithubClient>,
    repository: &str,
    branch: &str,
    branch_policy: &Value,
) -> PolicyResult<()> {
    let mut close = |number: u64| {
        if let Some(client) = issue_client {
            let result = client.request(
                "PATCH",
                &format!("repos/{repository}/issues/{number}"),
                Some(&json!({"state": "closed", "state_reason": "completed"})),
            );
            if result.is_err() {
                println!("::warning::Could not close a maintainer-resolved write incident.");
            }
        }
    };
    let incidents = find_active_incidents(
        reader,
        repository,
        branch,
        branch_policy,
        if issue_client.is_some() { Some(&mut close) } else { None },
    )?;
    if incidents.is_empty() {
        return Ok(());
    }
    let numbers: Vec<String> = incidents
        .iter()
        .map(|issue| number(issue, "number") as u64)
        .filter(|number| *number > 0)
        .map(|number| format!("#{number}"))
        .collect();
    Err(PolicyError::new(
        format!(
            "::error::Unresolved {branch} write incident(s) in {repository}: {}. The latest successful merge cannot clear historical untrusted writes. Review the evidence, record maintainer approval, then explicitly resolve each incident before release, deploy or trusted {branch} attestation. To resolve, comment /resolve on the incident issue after the decision is documented. Incidents never auto-expire.",
            if numbers.is_empty() { "unknown issue".to_string() } else { numbers.join(", ") }
        ),
        65,
    ))
}

pub fn assert_no_open_main_write_incidents(
    reader: &dyn GithubRead,
    issue_client: Option<&GithubClient>,
    repository: &str,
    branch_policy: &Value,
) -> PolicyResult<()> {
    let branch = crate::policy::parse_branch_policy(branch_policy)?
        .default_branch(repository)
        .ok_or_else(|| {
            PolicyError::new("Repository has no governed default branch.", 65)
        })?
        .to_string();
    assert_no_open_managed_write_incidents(
        reader,
        issue_client,
        repository,
        &branch,
        branch_policy,
    )
}

pub fn incident_title(
    sha: &str,
    branch: &str,
    repository: &str,
    branch_policy: &Value,
) -> PolicyResult<String> {
    let prefix = incident_prefix(branch, repository, branch_policy)?;
    if !crate::is_full_sha(sha) {
        return Err(PolicyError::new(
            format!("::error::Invalid {branch} write incident SHA."),
            65,
        ));
    }
    Ok(format!("{prefix} {}", &sha[..12]))
}

pub fn should_create_incident(
    reader: &dyn GithubRead,
    repository: &str,
    sha: &str,
    branch: &str,
    branch_policy: &Value,
) -> PolicyResult<bool> {
    let title = incident_title(sha, branch, repository, branch_policy)?;
    let incidents = find_incidents(reader, repository, "all", branch, branch_policy)?;
    Ok(!incidents
        .iter()
        .any(|incident| text(incident, "title") == title))
}

#[cfg(test)]
mod tests {
    use super::*;

    const REPOSITORY: &str = "fongap-labs/action-worker";

    fn branch_policy() -> Value {
        json!({
            "schema_version": 2,
            "repositories": {
                REPOSITORY: {
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "channels": ["stable"], "ruleset": {"name": "Incident main", "template": "protected-branch"}},
                        "next": {"line_id": "next", "channels": ["beta"], "ruleset": {"name": "Incident next", "template": "protected-branch"}}
                    }
                }
            }
        })
    }

    #[test]
    fn incident_titles_are_branch_scoped_and_short() {
        let policy = branch_policy();
        assert_eq!(
            incident_title(&"a".repeat(40), "main", REPOSITORY, &policy).unwrap(),
            "Main write incident: aaaaaaaaaaaa"
        );
        assert!(incident_title("main", "main", REPOSITORY, &policy).is_err());
        assert!(incident_title(&"a".repeat(40), "next", REPOSITORY, &policy).is_err());
        assert!(incident_title(&"a".repeat(40), "dev", REPOSITORY, &policy).is_err());
    }

    #[test]
    fn only_trusted_issue_authors_are_incidents() {
        let prefix = "main write incident:";
        assert!(is_incident(
            &json!({"title": "Main write incident: a", "author_association": "MEMBER"}),
            prefix
        ));
        assert!(is_incident(
            &json!({"title": "Main write incident: a", "author_association": "NONE", "user": {"login": "fongap-bot[bot]", "type": "Bot"}}),
            prefix
        ));
        assert!(!is_incident(
            &json!({"title": "Main write incident: a", "author_association": "CONTRIBUTOR"}),
            prefix
        ));
        assert!(!is_incident(
            &json!({"title": "Main write incident: a", "author_association": "MEMBER", "pull_request": {}}),
            prefix
        ));
        assert!(!is_incident(
            &json!({"title": "Other: a", "author_association": "MEMBER"}),
            prefix
        ));
    }
}
