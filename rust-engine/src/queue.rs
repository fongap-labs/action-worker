//! Merge queue completion.
//!
//! Admission to a queue is never interpreted as a completed merge.

use serde_json::Value;

use crate::policy::{parse_branch_policy, PolicyError, PolicyResult};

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
    repository: &str,
    branch: &str,
    branch_policy: &Value,
) -> PolicyResult<String> {
    let is_governed = parse_branch_policy(branch_policy)
        .map(|policy| policy.is_governed(repository, branch))
        .unwrap_or(false);
    if node_id.is_empty() || !is_sha(head_sha) || !is_governed {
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

pub const CENTRAL_QUEUE_SENTINEL: &str = "central-queue-ci-evidence";
pub const QUEUE_VALIDATION_DELAY_MS: u64 = 15_000;

pub struct VerifiedQueue<'a> {
    pub reader: &'a dyn crate::github::GithubRead,
    pub scope: &'a crate::ci_scope::PrCiScope,
    pub run: GraphqlRunner<'a>,
    pub require_current: &'a dyn Fn() -> PolicyResult<crate::ci_scope::PrCiScope>,
    pub publish: &'a dyn Fn(&str) -> PolicyResult<()>,
    pub approved_bridge: &'a str,
    pub contract: &'a crate::ci_evidence::GateContract,
    pub branch_policy: &'a Value,
    pub authority: &'a crate::status::StatusAuthority,
    pub control_repository: &'a str,
    pub node_id: String,
    pub queue_entry: std::cell::RefCell<String>,
    pub is_intake_woken: std::cell::Cell<bool>,
    pub intake_waker: Option<&'a dyn Fn(&str) -> PolicyResult<()>>,
}

impl QueueTransport for VerifiedQueue<'_> {
    fn enqueue(&mut self) -> PolicyResult<String> {
        let entry = enqueue_managed_pull(self.run, &self.node_id, &self.scope.head_sha)?;
        *self.queue_entry.borrow_mut() = entry.clone();
        Ok(entry)
    }

    fn entry(&mut self) -> PolicyResult<String> {
        let current = read_managed_queue_entry(
            self.run,
            &self.node_id,
            &self.scope.head_sha,
            &self.scope.repository,
            &self.scope.target_branch,
            self.branch_policy,
        )?;
        let known = self.queue_entry.borrow().clone();
        if !known.is_empty() && current != known {
            return Err(PolicyError::new("Merge queue entry changed.", 75));
        }
        if !current.is_empty() {
            *self.queue_entry.borrow_mut() = current.clone();
        }
        Ok(current)
    }

    fn runs(&mut self) -> PolicyResult<Vec<Value>> {
        if !self.is_intake_woken.get()
            && !crate::ci_scope::list_pull_queue_refs(self.reader, self.scope)?.is_empty()
        {
            self.is_intake_woken.set(true);
            if let Some(waker) = self.intake_waker {
                waker(&self.scope.repository)?;
            }
        }
        let runs = self
            .reader
            .get(&format!(
                "repos/{}/actions/workflows/notify-action-worker.yml/runs?event=merge_group&status=success&per_page=20",
                self.scope.repository
            ))
            .map_err(|error| PolicyError::new(error.message, 75))?;
        let bridge = runs
            .get("workflow_runs")
            .and_then(Value::as_array)
            .ok_or_else(|| PolicyError::new("GitHub API returned an invalid response.", 75))?
            .clone();
        let mut all = bridge;
        all.push(Value::String(CENTRAL_QUEUE_SENTINEL.to_string()));
        Ok(all)
    }

    fn approve(&mut self, run: &Value) -> PolicyResult<bool> {
        let current = (self.require_current)()?;
        let verify = |current: &crate::ci_scope::PrCiScope| -> PolicyResult<Option<crate::ci_scope::MergeGroupSnapshot>> {
            let read_current = || (self.require_current)().map(Some);
            if run.as_str() == Some(CENTRAL_QUEUE_SENTINEL) {
                crate::ci_scope::verify_central_merge_group_evidence(
                    self.reader,
                    current,
                    self.control_repository,
                    &read_current,
                    self.contract,
                    self.branch_policy,
                    self.authority,
                )
            } else {
                crate::ci_scope::verify_merge_group_run(
                    self.reader,
                    current,
                    run,
                    self.approved_bridge,
                    &read_current,
                    self.branch_policy,
                )
            }
        };
        let Some(group) = verify(&current)? else {
            return Ok(false);
        };
        if self.entry()?.is_empty() {
            return Err(PolicyError::new("The queue entry could not be verified.", 75));
        }
        if verify(&current)?.is_none() {
            return Ok(false);
        }
        (self.publish)(&group.head_sha)?;
        Ok(true)
    }

    fn result(&mut self) -> PolicyResult<Option<String>> {
        let current = self
            .reader
            .get(&format!(
                "repos/{}/pulls/{}",
                self.scope.repository, self.scope.pr_number
            ))
            .map_err(|error| PolicyError::new(error.message, 75))?;
        let sha = current.get("merge_commit_sha").and_then(Value::as_str).unwrap_or("");
        if current.get("merged").and_then(Value::as_bool) == Some(true) && is_sha(sha) {
            return Ok(Some(sha.to_string()));
        }
        let head_sha = current
            .get("head")
            .and_then(|head| head.get("sha"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let base_ref = current
            .get("base")
            .and_then(|base| base.get("ref"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if current.get("state").and_then(Value::as_str) != Some("open")
            || !current.is_object()
            || head_sha != self.scope.head_sha
            || base_ref != self.scope.target_branch
        {
            return Err(PolicyError::new(
                "Queue PR changed or closed without a merge.",
                75,
            ));
        }
        Ok(None)
    }

    fn wait(&mut self) {
        std::thread::sleep(std::time::Duration::from_millis(QUEUE_VALIDATION_DELAY_MS));
    }
}

#[allow(clippy::too_many_arguments)]
pub fn execute_verified_queue(
    reader: &dyn crate::github::GithubRead,
    scope: &crate::ci_scope::PrCiScope,
    run: GraphqlRunner<'_>,
    require_current: &dyn Fn() -> PolicyResult<crate::ci_scope::PrCiScope>,
    publish: &dyn Fn(&str) -> PolicyResult<()>,
    approved_bridge: &str,
    contract: &crate::ci_evidence::GateContract,
    branch_policy: &Value,
    authority: &crate::status::StatusAuthority,
    control_repository: &str,
    intake_waker: Option<&dyn Fn(&str) -> PolicyResult<()>>,
) -> PolicyResult<String> {
    if !parse_branch_policy(branch_policy)?
        .is_governed(&scope.repository, &scope.target_branch)
    {
        return Err(PolicyError::new(
            "Only governed branch records are enrolled for queue execution.",
            75,
        ));
    }
    let pull = reader
        .get(&format!(
            "repos/{}/pulls/{}",
            scope.repository, scope.pr_number
        ))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let node_id = pull.get("node_id").and_then(Value::as_str).unwrap_or("").to_string();
    if node_id.is_empty() {
        return Err(PolicyError::new("Queue PR identity is unavailable.", 75));
    }
    require_current()?;
    let mut transport = VerifiedQueue {
        reader,
        scope,
        run,
        require_current,
        publish,
        approved_bridge,
        contract,
        branch_policy,
        authority,
        control_repository,
        node_id,
        queue_entry: std::cell::RefCell::new(String::new()),
        is_intake_woken: std::cell::Cell::new(false),
        intake_waker,
    };
    complete_queued_merge(&mut transport, QUEUE_VALIDATION_ATTEMPTS)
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
        let repository = "fongap-labs/action-worker";
        let policy = json!({
            "schema_version": 2,
            "repositories": {
                repository: {
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "channels": ["stable"], "ruleset": {"name": "Queue main", "template": "protected-branch"}},
                        "next": {"line_id": "next", "channels": ["beta"], "ruleset": {"name": "Queue next", "template": "protected-branch"}}
                    }
                }
            }
        });
        let head = "a".repeat(40);
        let read = |_: &str, variables: &std::collections::BTreeMap<String, String>| {
            assert_eq!(variables.get("id"), Some(&"node".to_string()));
            Ok(json!({"node": {"id": "node", "headRefOid": head, "baseRefName": "main", "mergeQueueEntry": {"id": "entry"}}}))
        };
        assert_eq!(
            read_managed_queue_entry(&read, "node", &head, repository, "main", &policy).unwrap(),
            "entry"
        );
        let absent = |_: &str, _: &std::collections::BTreeMap<String, String>| {
            Ok(json!({"node": {"id": "node", "headRefOid": head, "baseRefName": "main", "mergeQueueEntry": null}}))
        };
        assert_eq!(
            read_managed_queue_entry(&absent, "node", &head, repository, "main", &policy).unwrap(),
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
