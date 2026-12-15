//! AI review queue ordering.
//!
//! The queue is a FIFO over active workflow runs. Only the run at the head may
//! perform an AI review, so concurrent governance runs cannot exhaust the
//! central endpoint.

use serde_json::Value;

pub const MAX_QUEUE_ATTEMPTS: u64 = 40;
pub const MAX_POLL_MILLIS: u64 = 120_000;

/// Reads the bounded queue policy. A zero value falls back to the default,
/// matching the historical `value || default` behavior.
pub fn queue_policy(policy: &Value) -> Result<(u64, u64), String> {
    let runtime = policy.get("runtime").filter(|value| value.is_object());
    let number = |key: &str, default: i64| {
        runtime
            .and_then(|value| value.get(key))
            .and_then(Value::as_i64)
            .filter(|value| *value != 0)
            .unwrap_or(default)
    };
    let poll = number("queue_poll_seconds", 15);
    let wait = number("queue_wait_minutes", 120);
    if !(5..=300).contains(&poll) {
        return Err("ERROR: queue_poll_seconds must be 5-300.".to_string());
    }
    if !(1..=360).contains(&wait) {
        return Err("ERROR: queue_wait_minutes must be 1-360.".to_string());
    }
    Ok((poll as u64, wait as u64))
}

/// Returns the id of the active run at the head of the queue, or an empty
/// string when no run is active.
pub fn active_run_owner(response: &Value, _run_id: &str) -> Result<String, String> {
    let runs = response
        .get("workflow_runs")
        .and_then(Value::as_array)
        .ok_or_else(|| "GitHub API returned an invalid response.".to_string())?;
    let mut active: Vec<(String, u64, u64)> = runs
        .iter()
        .filter(|item| {
            matches!(
                item.get("status").and_then(Value::as_str),
                Some("queued" | "in_progress")
            )
        })
        .map(|item| {
            let date = item
                .get("run_started_at")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .or_else(|| item.get("created_at").and_then(Value::as_str))
                .unwrap_or("");
            let id = item.get("id").and_then(Value::as_f64).unwrap_or(0.0);
            let id = if id > 0.0 { id as u64 } else { 0 };
            (date.to_string(), id, id)
        })
        .collect();
    active.sort_by(|left, right| left.0.cmp(&right.0).then(left.1.cmp(&right.1)));
    Ok(active
        .first()
        .map(|(_, _, id)| id.to_string())
        .unwrap_or_default())
}

pub fn backoff_millis(attempt: u64, initial: u64, maximum: u64, fraction: f64) -> u64 {
    let exponential = initial.saturating_mul(2u64.saturating_pow(attempt.min(32) as u32));
    let capped = exponential.min(maximum);
    let jitter = capped as f64 * 0.2 * fraction.clamp(0.0, 1.0);
    (capped as f64 + jitter).floor() as u64
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn queue_policy_is_bounded_with_documented_defaults() {
        assert_eq!(queue_policy(&json!({})).unwrap(), (15, 120));
        assert_eq!(
            queue_policy(&json!({"runtime": {"queue_poll_seconds": 30, "queue_wait_minutes": 60}}))
                .unwrap(),
            (30, 60)
        );
        assert_eq!(queue_policy(&json!({"runtime": {"queue_poll_seconds": 0}})).unwrap().0, 15);
        assert!(queue_policy(&json!({"runtime": {"queue_poll_seconds": 4}})).is_err());
        assert!(queue_policy(&json!({"runtime": {"queue_wait_minutes": 361}})).is_err());
    }

    #[test]
    fn oldest_active_run_owns_the_queue() {
        let response = json!({"workflow_runs": [
            {"id": 9, "status": "in_progress", "run_started_at": "2026-01-02T00:00:00Z"},
            {"id": 4, "status": "queued", "created_at": "2026-01-01T00:00:00Z"},
            {"id": 7, "status": "completed", "created_at": "2025-12-31T00:00:00Z"},
            {"id": 5, "status": "queued", "created_at": "2026-01-01T00:00:00Z"}
        ]});
        assert_eq!(active_run_owner(&response, "9").unwrap(), "4");
        assert_eq!(
            active_run_owner(&json!({"workflow_runs": []}), "9").unwrap(),
            ""
        );
        assert!(active_run_owner(&json!({}), "9").is_err());
    }

    #[test]
    fn backoff_is_capped_and_monotonic() {
        assert_eq!(backoff_millis(0, 15_000, MAX_POLL_MILLIS, 0.0), 15_000);
        assert_eq!(backoff_millis(1, 15_000, MAX_POLL_MILLIS, 0.0), 30_000);
        assert_eq!(backoff_millis(10, 15_000, MAX_POLL_MILLIS, 0.0), MAX_POLL_MILLIS);
        let jittered = backoff_millis(10, 15_000, MAX_POLL_MILLIS, 1.0);
        assert!(jittered > MAX_POLL_MILLIS);
        assert!(jittered <= MAX_POLL_MILLIS + MAX_POLL_MILLIS / 5);
    }
}
