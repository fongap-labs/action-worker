//! Minimal GitHub REST client for the Rust engine.
//!
//! Requests go through curl so the engine needs no TLS stack of its own.
//! Credentials cross stdin and a private temporary file, never argv.
//!
//! Failures are classified before they reach a command handler: rate limits
//! and transient server errors retry with bounded backoff, while permission
//! and missing-resource errors stay fatal. A long rate-limit cooldown is never
//! waited out on a Runner; the error is returned so the workflow can defer.

use std::io::Write;
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::Value;

/// A request is retried only while GitHub reports a transient failure.
pub const MAX_ATTEMPTS: u32 = 3;
/// Never occupy a Runner for a long quota cooldown; the caller defers instead.
pub const MAX_RETRY_WAIT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GithubError {
    pub status: Option<u16>,
    pub message: String,
}

impl GithubError {
    pub fn is_missing(&self) -> bool {
        self.status == Some(404)
    }

    pub fn is_rate_limited(&self) -> bool {
        matches!(self.status, Some(403 | 429))
            && self.message.to_ascii_lowercase().contains("rate limit")
    }
}

pub trait GithubRead {
    fn get(&self, path: &str) -> Result<Value, GithubError>;
}

pub struct GithubClient {
    pub api_url: String,
    pub token: String,
}

impl GithubRead for GithubClient {
    fn get(&self, path: &str) -> Result<Value, GithubError> {
        GithubClient::get(self, path)
    }
}

/// One request outcome: a permanent error or a bounded retry decision.
enum Failure {
    Fatal(GithubError),
    Retry {
        error: GithubError,
        wait: Option<Duration>,
    },
}

fn transport_error() -> GithubError {
    GithubError {
        status: None,
        message: "GitHub API transport failed.".to_string(),
    }
}

/// Read the last value of a header from a curl header dump.
fn header_value(headers: &str, name: &str) -> Option<String> {
    headers.lines().rev().find_map(|line| {
        let (key, value) = line.split_once(':')?;
        key.trim()
            .eq_ignore_ascii_case(name)
            .then(|| value.trim().to_string())
    })
}

/// How long GitHub asks us to wait, from Retry-After or the primary reset.
fn retry_wait(headers: &str) -> Option<Duration> {
    if let Some(value) = header_value(headers, "retry-after") {
        if let Ok(seconds) = value.parse::<u64>() {
            return Some(Duration::from_secs(seconds));
        }
    }
    if header_value(headers, "x-ratelimit-remaining").as_deref() == Some("0") {
        if let Some(reset) = header_value(headers, "x-ratelimit-reset")
            .and_then(|value| value.parse::<u64>().ok())
        {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            return Some(Duration::from_secs(reset.saturating_sub(now)));
        }
    }
    None
}

/// Classify an HTTP failure without exposing credentials or response bodies.
fn classify_failure(status: u16, headers: &str, body: &[u8]) -> Failure {
    let message = serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|value| {
            value
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default();
    let lower = message.to_ascii_lowercase();
    let rate_limited = (status == 403 || status == 429)
        && (header_value(headers, "x-ratelimit-remaining").as_deref() == Some("0")
            || header_value(headers, "retry-after").is_some()
            || lower.contains("rate limit")
            || lower.contains("abuse detection"));
    if rate_limited {
        let wait = retry_wait(headers).unwrap_or(Duration::from_secs(60));
        return Failure::Retry {
            error: GithubError {
                status: Some(429),
                message: format!(
                    "GitHub API rate limit (HTTP {status}); retry after {}s.",
                    wait.as_secs()
                ),
            },
            wait: Some(wait),
        };
    }
    let error = GithubError {
        status: Some(status),
        message: format!("GitHub API returned HTTP {status}."),
    };
    if status == 408 || status >= 500 {
        Failure::Retry {
            error,
            wait: retry_wait(headers),
        }
    } else {
        Failure::Fatal(error)
    }
}

impl GithubClient {
    pub fn new(api_url: &str, token: &str) -> Self {
        Self {
            api_url: if api_url.is_empty() {
                "https://api.github.com".to_string()
            } else {
                api_url.trim_end_matches('/').to_string()
            },
            token: token.to_string(),
        }
    }

    pub fn from_env(token: &str) -> Self {
        Self::new(&std::env::var("GITHUB_API_URL").unwrap_or_default(), token)
    }

    pub fn get(&self, path: &str) -> Result<Value, GithubError> {
        self.request("GET", path, None)
    }

    pub fn get_optional(&self, path: &str) -> Result<Option<Value>, GithubError> {
        match self.get(path) {
            Ok(value) => Ok(Some(value)),
            Err(error) if error.is_missing() => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value, GithubError> {
        let mut last_error = transport_error();
        for attempt in 0..MAX_ATTEMPTS {
            match self.request_once(method, path, body) {
                Ok(value) => return Ok(value),
                Err(Failure::Fatal(error)) => return Err(error),
                Err(Failure::Retry { error, wait }) => {
                    last_error = error;
                    let wait = wait.unwrap_or_else(|| Duration::from_secs(1 << attempt));
                    if attempt + 1 >= MAX_ATTEMPTS || wait > MAX_RETRY_WAIT {
                        return Err(last_error);
                    }
                    std::thread::sleep(wait);
                }
            }
        }
        Err(last_error)
    }

    fn request_once(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value, Failure> {
        let directory = std::env::temp_dir().join(format!(
            "aw-github-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&directory).map_err(|_| Failure::Fatal(transport_error()))?;
        let body_path = directory.join("body");
        let headers_path = directory.join("headers");
        let response_path = directory.join("response");
        if let Some(body) = body {
            std::fs::write(&body_path, body.to_string())
                .map_err(|_| Failure::Fatal(transport_error()))?;
        }
        let mut command = Command::new("curl");
        command
            .args([
                "--silent",
                "--show-error",
                "--max-time",
                "30",
                "--request",
                method,
                "--output",
            ])
            .arg(&response_path)
            .arg("--dump-header")
            .arg(&headers_path)
            .args([
                "--write-out",
                "%{http_code}",
                "--header",
                "Accept: application/vnd.github+json",
                "--header",
                "X-GitHub-Api-Version: 2022-11-28",
                "--header",
                "User-Agent: fongap-labs-action-worker",
                "--config",
                "-",
            ]);
        if body.is_some() {
            command
                .arg("--header")
                .arg("Content-Type: application/json")
                .arg("--data-binary")
                .arg(format!("@{}", body_path.display()));
        }
        command
            .arg(format!(
                "{}/{}",
                self.api_url,
                path.trim_start_matches('/')
            ))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command.spawn().map_err(|_| Failure::Fatal(transport_error()))?;
        if let Some(mut stdin) = child.stdin.take() {
            let _ = writeln!(stdin, "header = \"Authorization: Bearer {}\"", self.token);
        }
        let output = child
            .wait_with_output()
            .map_err(|_| Failure::Fatal(transport_error()))?;
        let result = (|| {
            if !output.status.success() {
                return Err(Failure::Fatal(transport_error()));
            }
            let status: u16 = String::from_utf8_lossy(&output.stdout)
                .trim()
                .parse()
                .map_err(|_| Failure::Fatal(transport_error()))?;
            let headers = std::fs::read_to_string(&headers_path).unwrap_or_default();
            if !(200..300).contains(&status) {
                let bytes = std::fs::read(&response_path).unwrap_or_default();
                return Err(classify_failure(status, &headers, &bytes));
            }
            if status == 204 {
                return Ok(Value::Object(serde_json::Map::new()));
            }
            let bytes = std::fs::read(&response_path).unwrap_or_default();
            serde_json::from_slice(&bytes).map_err(|_| {
                Failure::Fatal(GithubError {
                    status: Some(status),
                    message: "GitHub API returned invalid JSON.".to_string(),
                })
            })
        })();
        let _ = std::fs::remove_dir_all(&directory);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headers_are_parsed_case_insensitively() {
        let headers = "HTTP/2 403\r\nRetry-After: 7\r\nX-RateLimit-Remaining: 0\r\n";
        assert_eq!(header_value(headers, "retry-after").as_deref(), Some("7"));
        assert_eq!(retry_wait(headers), Some(Duration::from_secs(7)));
        assert_eq!(header_value(headers, "missing"), None);
    }

    #[test]
    fn rate_limits_retry_but_permissions_and_missing_resources_do_not() {
        let rate_body = br#"{"message":"API rate limit exceeded"}"#;
        match classify_failure(403, "X-RateLimit-Remaining: 0\r\n", rate_body) {
            Failure::Retry { error, wait } => {
                assert_eq!(error.status, Some(429));
                assert!(error.is_rate_limited());
                assert!(wait.is_some());
            }
            Failure::Fatal(error) => panic!("rate limit must be retryable: {error:?}"),
        }
        match classify_failure(403, "", br#"{"message":"Resource not accessible"}"#) {
            Failure::Fatal(error) => {
                assert_eq!(error.status, Some(403));
                assert!(!error.is_rate_limited());
            }
            Failure::Retry { .. } => panic!("permission failure must be fatal"),
        }
        match classify_failure(500, "", b"") {
            Failure::Retry { .. } => {}
            Failure::Fatal(error) => panic!("5xx must be retryable: {error:?}"),
        }
        match classify_failure(404, "", b"") {
            Failure::Fatal(error) => assert!(error.is_missing()),
            Failure::Retry { .. } => panic!("404 must be fatal"),
        }
    }
}
