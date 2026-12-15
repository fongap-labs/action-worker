//! Status signing keyring bootstrap.
//!
//! The signing key is independent from GitHub API access. A newer queued run
//! must never overwrite the keyring installed by an earlier run, so the secret
//! snapshot is compared with the queued run time before any write.

use std::io::Write;
use std::process::{Command, Stdio};

use serde_json::{json, Value};

use crate::github::GithubClient;
use crate::policy::{PolicyError, PolicyResult};
use crate::status::{
    generate_signing_key, prepare_status_signing_keys, report_signing_secret_access_error,
    signing_snapshot_is_fresh, StatusSigningKeys,
};

pub fn keyring_value(keys: &StatusSigningKeys) -> Value {
    json!({
        "schema_version": 1,
        "active": keys.active,
        "keys": keys.keys,
        "legacy_tokens": keys.legacy_tokens
    })
}

fn gh_secret_set(
    repository: &str,
    name: &str,
    value: &str,
    token: &str,
) -> Result<(), PolicyError> {
    let mut child = Command::new("gh")
        .args(["secret", "set", name, "--repo", repository])
        .env("GH_TOKEN", token)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| PolicyError::new(error.to_string(), 1))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(value.as_bytes())
            .map_err(|error| PolicyError::new(error.to_string(), 1))?;
    }
    let output = child
        .wait_with_output()
        .map_err(|error| PolicyError::new(error.to_string(), 1))?;
    if output.status.success() {
        return Ok(());
    }
    let message = String::from_utf8_lossy(&output.stderr).trim().to_string();
    Err(PolicyError::new(
        if message.is_empty() {
            "gh secret set failed".to_string()
        } else {
            message
        },
        1,
    ))
}

pub fn run() -> PolicyResult<()> {
    let repository = std::env::var("GITHUB_REPOSITORY").unwrap_or_default();
    let admin_token = std::env::var("GH_TOKEN").unwrap_or_default();
    if !crate::is_repository_name(&repository) || admin_token.is_empty() {
        return Err(PolicyError::new(
            "Signing bootstrap requires the control repository and administrative credential.",
            77,
        ));
    }
    let raw_keyring = std::env::var("AW_STATUS_KEYRING").unwrap_or_default();
    let desired_id = match std::env::var("AW_STATUS_SIGNING_KEY_ID") {
        Ok(value) if !value.is_empty() => value,
        _ => "k1".to_string(),
    };
    let legacy_token = std::env::var("AW_STATUS_TOKEN").unwrap_or_default();
    let (keys, changed) = prepare_status_signing_keys(
        &raw_keyring,
        &desired_id,
        &legacy_token,
        &mut || generate_signing_key(),
    )?;
    if changed {
        let dispatch_token = std::env::var("AW_DISPATCH_API_TOKEN").unwrap_or_default();
        if dispatch_token.is_empty() {
            return Err(PolicyError::new(
                "Signing bootstrap requires an App dispatch token to wake governance with the new keyring.",
                77,
            ));
        }
        let read_token = std::env::var("AW_BOOTSTRAP_READ_TOKEN").unwrap_or_default();
        let run_id = std::env::var("GITHUB_RUN_ID").unwrap_or_default();
        if read_token.is_empty()
            || run_id.is_empty()
            || run_id.starts_with('0')
            || !run_id.bytes().all(|byte| byte.is_ascii_digit())
        {
            return Err(PolicyError::new(
                "Signing bootstrap needs its read-only Actions credential and run ID.",
                77,
            ));
        }
        let read = GithubClient::from_env(&read_token);
        let run = read
            .get(&format!("repos/{repository}/actions/runs/{run_id}"))
            .map_err(|error| PolicyError::new(error.message, 1))?;
        let created_at = run.get("created_at").and_then(Value::as_str).unwrap_or("");
        let admin = GithubClient::from_env(&admin_token);
        let metadata = match admin.get(&format!(
            "repos/{repository}/actions/secrets/AW_STATUS_KEYRING"
        )) {
            Ok(value) => Some(value),
            Err(error) if error.is_missing() => None,
            Err(error) => {
                return Err(report_signing_secret_access_error(
                    PolicyError::new(error.message, 1),
                    &repository,
                ))
            }
        };
        if !signing_snapshot_is_fresh(&raw_keyring, metadata.as_ref(), created_at)? {
            println!(
                "::warning::Signing secret snapshot is stale; preserving the newer keyring. A freshly queued settings run will reconcile it."
            );
            return Ok(());
        }
        let serialized = keyring_value(&keys).to_string();
        if let Err(error) =
            gh_secret_set(&repository, "AW_STATUS_KEYRING", &serialized, &admin_token)
        {
            return Err(report_signing_secret_access_error(error, &repository));
        }
        let dispatch = GithubClient::from_env(&dispatch_token);
        dispatch
            .request(
                "POST",
                &format!("repos/{repository}/dispatches"),
                Some(&json!({"event_type": "run-intake"})),
            )
            .map_err(|error| PolicyError::new(error.message, 1))?;
    }
    println!(
        "Status signing keyring {}: {}.",
        if changed {
            "initialized or rotated"
        } else {
            "already current"
        },
        keys.active
    );
    let summary = std::env::var("GITHUB_STEP_SUMMARY").unwrap_or_default();
    if !summary.is_empty() {
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(summary)
        {
            let _ = writeln!(
                file,
                "## Status signing\n\nActive key ID: {}. The signing key is independent from GitHub API access. Previous signing keys and legacy aw1 HMAC verifiers are retained.",
                keys.active
            );
        }
    }
    Ok(())
}
