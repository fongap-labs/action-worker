//! PR governance evidence routing.

use serde_json::Value;

pub struct RoutingReader<'a> {
    pub control: &'a dyn crate::github::GithubRead,
    pub status: &'a dyn crate::github::GithubRead,
}

impl crate::github::GithubRead for RoutingReader<'_> {
    fn get(&self, path: &str) -> Result<Value, crate::github::GithubError> {
        let pattern = regex::Regex::new(
            r"^repos/[^/]+/[^/]+/(?:statuses/[^/?]+|commits/[^/?]+/status(?:es)?)(?:\?|$)",
        )
        .expect("status path");
        if pattern.is_match(path) {
            self.status.get(path)
        } else {
            self.control.get(path)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::{GithubError, GithubRead};
    use serde_json::json;

    struct FakeReader(std::collections::BTreeMap<String, Value>);

    impl GithubRead for FakeReader {
        fn get(&self, path: &str) -> Result<Value, GithubError> {
            self.0.get(path).cloned().ok_or_else(|| GithubError {
                status: Some(404),
                message: format!("HTTP 404 {path}"),
            })
        }
    }

    #[test]
    fn status_paths_route_to_the_status_credential() {
        let control = FakeReader(std::collections::BTreeMap::from([(
            "repos/a/b/pulls/1".to_string(),
            json!({"from": "control"}),
        )]));
        let status = FakeReader(std::collections::BTreeMap::from([(
            "repos/a/b/commits/abc/status".to_string(),
            json!({"from": "status"}),
        )]));
        let routing = RoutingReader {
            control: &control,
            status: &status,
        };
        assert_eq!(routing.get("repos/a/b/pulls/1").unwrap()["from"], "control");
        assert_eq!(
            routing.get("repos/a/b/commits/abc/status").unwrap()["from"],
            "status"
        );
    }
}
