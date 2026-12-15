//! Merge queue completion.
//!
//! Admission to a queue is never interpreted as a completed merge.

use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

pub const QUEUE_VALIDATION_ATTEMPTS: u32 = 120;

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
