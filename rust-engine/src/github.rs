//! Minimal GitHub REST client for the Rust engine.
//!
//! Requests go through curl so the engine needs no TLS stack of its own.
//! Credentials cross stdin and a private temporary file, never argv.

use std::io::Write;
use std::process::{Command, Stdio};

use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GithubError {
    pub status: Option<u16>,
    pub message: String,
}

impl GithubError {
    pub fn is_missing(&self) -> bool {
        self.status == Some(404)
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
        Self::new(
            &std::env::var("GITHUB_API_URL").unwrap_or_default(),
            token,
        )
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
        let directory = std::env::temp_dir().join(format!(
            "aw-github-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&directory).map_err(|_| GithubError {
            status: None,
            message: "GitHub API request could not be prepared.".to_string(),
        })?;
        let body_path = directory.join("body");
        let response_path = directory.join("response");
        if let Some(body) = body {
            std::fs::write(&body_path, body.to_string()).map_err(|_| GithubError {
                status: None,
                message: "GitHub API request could not be prepared.".to_string(),
            })?;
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
        let mut child = command.spawn().map_err(|_| GithubError {
            status: None,
            message: "GitHub API transport failed.".to_string(),
        })?;
        if let Some(mut stdin) = child.stdin.take() {
            let _ = writeln!(stdin, "header = \"Authorization: Bearer {}\"", self.token);
        }
        let output = child.wait_with_output().map_err(|_| GithubError {
            status: None,
            message: "GitHub API transport failed.".to_string(),
        })?;
        let result = (|| {
            if !output.status.success() {
                return Err(GithubError {
                    status: None,
                    message: "GitHub API transport failed.".to_string(),
                });
            }
            let status: u16 = String::from_utf8_lossy(&output.stdout)
                .trim()
                .parse()
                .map_err(|_| GithubError {
                    status: None,
                    message: "GitHub API transport failed.".to_string(),
                })?;
            if !(200..300).contains(&status) {
                return Err(GithubError {
                    status: Some(status),
                    message: format!("GitHub API {method} returned HTTP {status}."),
                });
            }
            if status == 204 {
                return Ok(Value::Object(serde_json::Map::new()));
            }
            let bytes = std::fs::read(&response_path).unwrap_or_default();
            serde_json::from_slice(&bytes).map_err(|_| GithubError {
                status: Some(status),
                message: "GitHub API returned invalid JSON.".to_string(),
            })
        })();
        let _ = std::fs::remove_dir_all(&directory);
        result
    }
}
