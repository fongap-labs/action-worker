//! Merge queue completion.
//!
//! Admission to a queue is never interpreted as a completed merge.

use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

pub const QUEUE_VALIDATION_ATTEMPTS: u32 = 120;

pub type GraphqlRunner<'a> =
    &'a dyn Fn(&str, &std::collections::BTreeMap<String, String>) -> PolicyResult<Value>;

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn read_managed_queue_entry(
    run: GraphqlRunner<'_>,
    node_id: &str,
    head_sha: &str,
    branch: &str,
    branch_policy: &Value,
) -> PolicyResult<String> {
    let role_ok = crate::policy::branch_names(branch_policy)
        .map(|names| names.role_of(branch).is_some())
        .unwrap_or(false);
    if node_id.is_empty() || !is_sha(head_sha) || !role_ok {
        return Err(PolicyError::new("Invalid queue read identity.", 65));
    }
    let variables = std::collections::BTreeMap::from([("id".to_string(), node_id.to_string())]);
    let data = run(
        "query($id: ID!) { node(id: $id) { ... on PullRequest { id headRefOid baseRefName mergeQueueEntry { id } } } }",
        &variables,
    )?;
    let pull = data.get("node").unwrap_or(&Value::Null);
    if pull.get("id").and_then(Value::as_str) != Some(node_id)
        || pull.get("headRefOid").and_then(Value::as_str) != Some(head_sha)
        || pull.get("baseRefName").and_then(Value::as_str) != Some(branch)
    {
        return Err(PolicyError::new(
            "Queue read no longer matches the approved PR.",
            75,
        ));
    }
    match pull.get("mergeQueueEntry") {
        Some(Value::Null) => Ok(String::new()),
        Some(entry) => match entry.get("id").and_then(Value::as_str) {
            Some(id) if !id.is_empty() => Ok(id.to_string()),
            _ => Err(PolicyError::new(
                "The queue entry response is invalid.",
                75,
            )),
        },
        None => Err(PolicyError::new(
            "The queue entry response is invalid.",
            75,
        )),
    }
}

pub fn enqueue_managed_pull(
    run: GraphqlRunner<'_>,
    node_id: &str,
    head_sha: &str,
) -> PolicyResult<String> {
    if node_id.is_empty() || !is_sha(head_sha) {
        return Err(PolicyError::new("Invalid queue write identity.", 65));
    }
    let variables = std::collections::BTreeMap::from([
        ("id".to_string(), node_id.to_string()),
        ("head".to_string(), head_sha.to_string()),
    ]);
    let data = run(
        "mutation($id: ID!, $head: GitObjectID!) { enqueuePullRequest(input: {pullRequestId: $id, expectedHeadOid: $head}) { mergeQueueEntry { id } } }",
        &variables,
    )?;
    let entry = data
        .get("enqueuePullRequest")
        .and_then(|payload| payload.get("mergeQueueEntry"))
        .and_then(|entry| entry.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if entry.is_empty() {
        return Err(PolicyError::new(
            "GitHub did not confirm that the pull request was added to the queue.",
            75,
        ));
    }
    Ok(entry.to_string())
}

pub trait QueueTransport {
    fn enqueue(&mut self) -> PolicyResult<String>;
    fn entry(&mut self) -> PolicyResult<String>;
    fn runs(&mut self) -> PolicyResult<Vec<Value>>;
    fn approve(&mut self, run: &Value) -> PolicyResult<bool>;
    /// Returns the merged commit SHA once the queue completed.
    fn result(&mut self) -> PolicyResult<Option<String>>;
    fn wait(&mut self);
}

pub fn complete_queued_merge(
    transport: &mut dyn QueueTransport,
    attempts: u32,
) -> PolicyResult<String> {
    let mut entry = transport.entry()?;
    if entry.is_empty() {
        entry = transport.enqueue()?;
    }
    if entry.is_empty() {
        return Err(PolicyError::new("Merge queue did not return an entry.", 75));
    }
    let mut is_approved = false;
    for attempt in 0..attempts {
        if let Some(sha) = transport.result()? {
            if !is_approved {
                return Err(PolicyError::new(
                    "Queue merged before central approval.",
                    75,
                ));
            }
            return Ok(sha);
        }
        if !is_approved {
            if transport.entry()? != entry {
                return Err(PolicyError::new(
                    "Merge queue entry changed or was removed.",
                    75,
                ));
            }
            for run in transport.runs()? {
                if transport.approve(&run)? {
                    is_approved = true;
                    break;
                }
            }
        }
        if attempt + 1 < attempts {
            transport.wait();
        }
    }
    Err(PolicyError::new(
        "Merge queue did not complete within the bounded validation window.",
        75,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Fake {
        entry: String,
        runs: Vec<Value>,
        result: Option<String>,
        approved: bool,
        waits: u32,
    }

    impl QueueTransport for Fake {
        fn enqueue(&mut self) -> PolicyResult<String> {
            self.entry = "entry".to_string();
            Ok(self.entry.clone())
        }
        fn entry(&mut self) -> PolicyResult<String> {
            Ok(self.entry.clone())
        }
        fn runs(&mut self) -> PolicyResult<Vec<Value>> {
            Ok(self.runs.clone())
        }
        fn approve(&mut self, run: &Value) -> PolicyResult<bool> {
            if run == &json!({"ok": true}) {
                self.approved = true;
                self.result = Some("d".repeat(40));
                return Ok(true);
            }
            Ok(false)
        }
        fn result(&mut self) -> PolicyResult<Option<String>> {
            Ok(self.result.clone())
        }
        fn wait(&mut self) {
            self.waits += 1;
        }
    }

    #[test]
    fn queue_entries_are_read_and_enqueued_by_identity() {
        let policy = json!({"branch_roles": {"stable": "main", "development": "dev", "beta": "next"}});
        let head = "a".repeat(40);
        let read = |_: &str, variables: &std::collections::BTreeMap<String, String>| {
            assert_eq!(variables.get("id"), Some(&"node".to_string()));
            Ok(json!({"node": {"id": "node", "headRefOid": head, "baseRefName": "main", "mergeQueueEntry": {"id": "entry"}}}))
        };
        assert_eq!(
            read_managed_queue_entry(&read, "node", &head, "main", &policy).unwrap(),
            "entry"
        );
        let absent = |_: &str, _: &std::collections::BTreeMap<String, String>| {
            Ok(json!({"node": {"id": "node", "headRefOid": head, "baseRefName": "main", "mergeQueueEntry": null}}))
        };
        assert_eq!(
            read_managed_queue_entry(&absent, "node", &head, "main", &policy).unwrap(),
            ""
        );
        let enqueue = |_: &str, variables: &std::collections::BTreeMap<String, String>| {
            assert_eq!(variables.get("head"), Some(&head.to_string()));
            Ok(json!({"enqueuePullRequest": {"mergeQueueEntry": {"id": "new-entry"}}}))
        };
        assert_eq!(enqueue_managed_pull(&enqueue, "node", &head).unwrap(), "new-entry");
        let unconfirmed = |_: &str, _: &std::collections::BTreeMap<String, String>| {
            Ok(json!({"enqueuePullRequest": {}}))
        };
        assert!(enqueue_managed_pull(&unconfirmed, "node", &head).is_err());
    }

    #[test]
    fn a_queue_merge_requires_central_approval_first() {
        let mut queue = Fake {
            entry: "entry".to_string(),
            runs: vec![json!({"ok": true})],
            result: None,
            approved: false,
            waits: 0,
        };
        assert_eq!(
            complete_queued_merge(&mut queue, 3).unwrap(),
            "d".repeat(40)
        );
        assert!(queue.approved);
        let mut premature = Fake {
            entry: "entry".to_string(),
            runs: vec![],
            result: Some("d".repeat(40)),
            approved: false,
            waits: 0,
        };
        assert!(complete_queued_merge(&mut premature, 3).is_err());
    }
}
