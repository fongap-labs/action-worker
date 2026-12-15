//! OCR engine distribution and installation.
//!
//! The engine is pinned by policy. A release checksum must agree with that
//! pin and with the downloaded binary, so a replaced asset and its replaced
//! checksum file cannot vouch for each other.

use std::io::Read;
use std::path::Path;
use std::process::Command;

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::policy::{PolicyError, PolicyResult};

pub fn resolve_ocr_distribution(policy: &Value, home: &str) -> PolicyResult<Vec<String>> {
    let engine = policy.get("engine").filter(|value| value.is_object());
    let field = |key: &str| {
        engine
            .and_then(|value| value.get(key))
            .and_then(Value::as_str)
            .unwrap_or("")
    };
    let repository = field("repository");
    let version = field("version");
    let asset = field("asset");
    let sha256 = field("sha256");
    let exact = |value: &str| {
        value.split('.').count() == 3
            && value
                .split('.')
                .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
    };
    let valid_asset = asset
        .bytes()
        .next()
        .is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        && asset.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'_' | b'-')
        });
    let valid_sha = is_sha256(sha256);
    if !crate::is_repository_name(repository) || !exact(version) || !valid_asset || !valid_sha {
        return Err(PolicyError::new(
            "::error::Invalid OCR distribution policy.",
            65,
        ));
    }
    if home.is_empty() {
        return Err(PolicyError::new("::error::HOME is required.", 65));
    }
    let cache = Path::new(home)
        .join(".cache")
        .join("action-worker")
        .join("ocr")
        .join(version);
    Ok(vec![
        format!("repository={repository}"),
        format!("version={version}"),
        format!("asset={asset}"),
        format!("sha256={sha256}"),
        format!("cache_dir={}", cache.display()),
    ])
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn sha256_file(path: &Path) -> std::io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 65_536];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

pub fn verify_asset(binary: &Path, checksum: &Path, pinned_sha256: &str) -> bool {
    let check = || -> std::io::Result<bool> {
        let binary_stat = std::fs::metadata(binary)?;
        let checksum_stat = std::fs::metadata(checksum)?;
        if !binary_stat.is_file()
            || !checksum_stat.is_file()
            || binary_stat.len() == 0
            || checksum_stat.len() == 0
        {
            return Ok(false);
        }
        let text = std::fs::read_to_string(checksum)?;
        let expected = text.split_whitespace().next().unwrap_or("");
        Ok(is_sha256(pinned_sha256)
            && expected == pinned_sha256
            && sha256_file(binary)? == pinned_sha256)
    };
    check().unwrap_or(false)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub retry_after: Option<String>,
    pub body: Vec<u8>,
}

pub trait Fetcher {
    fn fetch(&self, url: &str, timeout_ms: u64) -> Result<HttpResponse, String>;
}

const MAX_DOWNLOAD_ATTEMPTS: u32 = 4;
const MAX_RETRY_DELAY_MS: u64 = 8_000;

fn is_retryable(status: u16) -> bool {
    matches!(status, 408 | 429 | 500 | 502 | 503 | 504)
}

fn retry_delay_ms(retry_after: Option<&str>, attempt: u32) -> u64 {
    if let Some(value) = retry_after {
        if let Ok(seconds) = value.trim().parse::<f64>() {
            if seconds.is_finite() && seconds >= 0.0 {
                return (seconds * 1000.0).clamp(0.0, MAX_RETRY_DELAY_MS as f64) as u64;
            }
        }
    }
    (1000u64 * 2u64.pow(attempt)).min(MAX_RETRY_DELAY_MS)
}

pub fn download_file(
    fetcher: &dyn Fetcher,
    url: &str,
    path: &Path,
    wait: &mut dyn FnMut(u64),
    timeout_ms: u64,
) -> Result<(), String> {
    if timeout_ms == 0 || timeout_ms > 60_000 {
        return Err("ERROR: invalid OCR download timeout.".to_string());
    }
    let mut last_error = String::new();
    for attempt in 0..MAX_DOWNLOAD_ATTEMPTS {
        let response = match fetcher.fetch(url, timeout_ms) {
            Ok(response) => response,
            Err(error) => {
                last_error = error;
                if attempt + 1 == MAX_DOWNLOAD_ATTEMPTS {
                    break;
                }
                wait(retry_delay_ms(None, attempt));
                continue;
            }
        };
        if !(200..300).contains(&response.status) {
            last_error = format!("HTTP {}", response.status);
            if !is_retryable(response.status) {
                return Err(last_error);
            }
            if attempt + 1 == MAX_DOWNLOAD_ATTEMPTS {
                break;
            }
            wait(retry_delay_ms(response.retry_after.as_deref(), attempt));
            continue;
        }
        std::fs::write(path, &response.body)
            .map_err(|error| format!("OCR download could not be written: {error}"))?;
        return Ok(());
    }
    Err(if last_error.is_empty() {
        "OCR download retry budget exhausted.".to_string()
    } else {
        last_error
    })
}

/// Downloads through curl. The response body and headers are written to
/// private temporary files so binary assets are never decoded as text.
pub struct CurlFetcher;

impl Fetcher for CurlFetcher {
    fn fetch(&self, url: &str, timeout_ms: u64) -> Result<HttpResponse, String> {
        let unique = format!(
            "aw-ocr-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        );
        let directory = std::env::temp_dir().join(unique);
        std::fs::create_dir_all(&directory)
            .map_err(|error| format!("OCR download failed: {error}"))?;
        let headers_path = directory.join("headers");
        let body_path = directory.join("body");
        let timeout = format!("{:.3}", timeout_ms as f64 / 1000.0);
        let output = Command::new("curl")
            .args([
                "--silent",
                "--show-error",
                "--location",
                "--max-redirs",
                "3",
                "--proto",
                "=https",
                "--proto-redir",
                "=https",
                "--connect-timeout",
                "15",
                "--max-time",
                &timeout,
                "--output",
            ])
            .arg(&body_path)
            .arg("--dump-header")
            .arg(&headers_path)
            .args(["--write-out", "%{http_code}", url])
            .output();
        let result = (|| -> Result<HttpResponse, String> {
            let output = output.map_err(|error| format!("OCR download failed: {error}"))?;
            if !output.status.success() {
                let detail = String::from_utf8_lossy(&output.stderr);
                return Err(format!("OCR download failed: {}", detail.trim()));
            }
            let status = String::from_utf8_lossy(&output.stdout)
                .trim()
                .parse::<u16>()
                .map_err(|_| "OCR download did not return an HTTP status.".to_string())?;
            let headers = std::fs::read_to_string(&headers_path).unwrap_or_default();
            let retry_after = headers.lines().rev().find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.trim()
                    .eq_ignore_ascii_case("retry-after")
                    .then(|| value.trim().to_string())
            });
            let body = std::fs::read(&body_path).unwrap_or_default();
            Ok(HttpResponse {
                status,
                retry_after,
                body,
            })
        })();
        let _ = std::fs::remove_dir_all(&directory);
        result
    }
}

fn configure_executable(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn install_ocr(
    repository: &str,
    version: &str,
    asset: &str,
    sha256: &str,
    cache_dir: &Path,
    home: &str,
    fetcher: &dyn Fetcher,
    wait: &mut dyn FnMut(u64),
) -> Result<(), String> {
    let exact = |value: &str| {
        value.split('.').count() == 3
            && value
                .split('.')
                .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
    };
    let valid_asset = asset
        .bytes()
        .next()
        .is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        && asset.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'_' | b'-')
        });
    if !crate::is_repository_name(repository)
        || !exact(version)
        || !valid_asset
        || !is_sha256(sha256)
        || cache_dir.as_os_str().is_empty()
    {
        return Err("ERROR: invalid OCR installer arguments.".to_string());
    }
    if home.is_empty() {
        return Err("ERROR: HOME is required.".to_string());
    }
    let binary = cache_dir.join(asset);
    let checksum = cache_dir.join(format!("{asset}.sha256"));
    let bin_dir = Path::new(home).join(".local").join("bin");
    let installed = bin_dir.join("ocr");
    std::fs::create_dir_all(cache_dir).map_err(|error| format!("ERROR: {error}"))?;
    std::fs::create_dir_all(&bin_dir).map_err(|error| format!("ERROR: {error}"))?;
    if !verify_asset(&binary, &checksum, sha256) {
        let _ = std::fs::remove_file(&binary);
        let _ = std::fs::remove_file(&checksum);
        let base = format!("https://github.com/{repository}/releases/download/open-code-review-v{version}");
        download_file(fetcher, &format!("{base}/{asset}"), &binary, wait, 30_000)?;
        download_file(
            fetcher,
            &format!("{base}/{asset}.sha256"),
            &checksum,
            wait,
            30_000,
        )?;
        if !verify_asset(&binary, &checksum, sha256) {
            return Err(
                "ERROR: OCR asset does not match the SHA-256 pinned in policies/review.json."
                    .to_string(),
            );
        }
    }
    std::fs::copy(&binary, &installed).map_err(|error| format!("ERROR: {error}"))?;
    configure_executable(&installed).map_err(|error| format!("ERROR: {error}"))?;
    if let Ok(github_path) = std::env::var("GITHUB_PATH") {
        if !github_path.is_empty() {
            let mut file = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(github_path)
                .map_err(|error| format!("ERROR: {error}"))?;
            use std::io::Write;
            writeln!(file, "{}", bin_dir.display()).map_err(|error| format!("ERROR: {error}"))?;
        }
    }
    let status = Command::new(&installed)
        .arg("--version")
        .status()
        .map_err(|error| format!("ERROR: {error}"))?;
    if !status.success() {
        return Err("ERROR: installed OCR engine did not report a version.".to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;

    fn temporary(name: &str, content: &[u8]) -> PathBuf {
        let directory = std::env::temp_dir().join(format!(
            "aw-ocr-test-{}-{}",
            std::process::id(),
            name
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join(name);
        std::fs::write(&path, content).unwrap();
        path
    }

    fn digest(content: &[u8]) -> String {
        Sha256::digest(content)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    #[test]
    fn distribution_is_pinned_and_validated() {
        let policy = json!({"engine": {
            "repository": "FongapLabs/ocr-engine",
            "version": "1.4.2",
            "asset": "ocr-engine-1.4.2-linux-x64.tar.gz",
            "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        }});
        let lines = resolve_ocr_distribution(&policy, "/home/runner").unwrap();
        assert!(lines.contains(&"version=1.4.2".to_string()));
        let expected = Path::new("/home/runner")
            .join(".cache")
            .join("action-worker")
            .join("ocr")
            .join("1.4.2");
        assert!(lines.contains(&format!("cache_dir={}", expected.display())));
        assert_eq!(
            resolve_ocr_distribution(&policy, "").unwrap_err().code,
            65
        );
        assert!(resolve_ocr_distribution(&json!({"engine": {}}), "/home").is_err());
    }

    #[test]
    fn binary_and_release_checksum_must_agree_with_the_policy_pin() {
        let content = b"trusted build";
        let binary = temporary("ocr", content);
        let checksum = temporary("ocr.sha256", format!("{}  ocr\n", digest(content)).as_bytes());
        let pinned = digest(content);
        assert!(verify_asset(&binary, &checksum, &pinned));
        assert!(!verify_asset(&binary, &checksum, &digest(b"something else")));
        assert!(!verify_asset(&binary, &checksum, ""));
        assert!(!verify_asset(&binary, &checksum, "not-a-digest"));
        let _ = std::fs::remove_dir_all(binary.parent().unwrap());
    }

    struct FakeFetcher {
        responses: std::cell::RefCell<Vec<Result<HttpResponse, String>>>,
        requests: std::cell::Cell<u32>,
    }

    impl FakeFetcher {
        fn new(responses: Vec<Result<HttpResponse, String>>) -> Self {
            Self {
                responses: std::cell::RefCell::new(responses),
                requests: std::cell::Cell::new(0),
            }
        }
    }

    impl Fetcher for FakeFetcher {
        fn fetch(&self, _url: &str, _timeout: u64) -> Result<HttpResponse, String> {
            self.requests.set(self.requests.get() + 1);
            self.responses.borrow_mut().remove(0)
        }
    }

    fn response(status: u16, retry_after: Option<&str>, body: &[u8]) -> HttpResponse {
        HttpResponse {
            status,
            retry_after: retry_after.map(str::to_string),
            body: body.to_vec(),
        }
    }

    #[test]
    fn transient_downloads_retry_with_bounded_backoff() {
        let directory = std::env::temp_dir().join(format!("aw-ocr-download-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        let destination = directory.join("asset");
        let fetcher = FakeFetcher::new(vec![
            Ok(response(503, Some("2"), b"")),
            Ok(response(429, None, b"")),
            Ok(response(200, None, b"asset")),
        ]);
        let mut delays = Vec::new();
        download_file(
            &fetcher,
            "https://example.test/asset",
            &destination,
            &mut |delay| delays.push(delay),
            100,
        )
        .unwrap();
        assert_eq!(fetcher.requests.get(), 3);
        assert_eq!(delays, vec![2000, 2000]);
        assert_eq!(std::fs::read(&destination).unwrap(), b"asset");
        let _ = std::fs::remove_dir_all(directory);
    }

    #[test]
    fn permanent_download_failures_do_not_retry() {
        let destination = std::env::temp_dir().join("aw-ocr-unused");
        let fetcher = FakeFetcher::new(vec![Ok(response(404, None, b""))]);
        let mut delays = Vec::new();
        assert_eq!(
            download_file(
                &fetcher,
                "https://example.test/missing",
                &destination,
                &mut |delay| delays.push(delay),
                100
            )
            .unwrap_err(),
            "HTTP 404"
        );
        assert_eq!(fetcher.requests.get(), 1);
        assert!(delays.is_empty());
    }

    #[test]
    fn timed_out_downloads_stop_after_the_retry_budget() {
        let destination = std::env::temp_dir().join("aw-ocr-unused");
        let fetcher = FakeFetcher::new(vec![
            Err("download timed out".to_string()),
            Err("download timed out".to_string()),
            Err("download timed out".to_string()),
            Err("download timed out".to_string()),
        ]);
        let mut delays = Vec::new();
        assert_eq!(
            download_file(
                &fetcher,
                "https://example.test/stalled",
                &destination,
                &mut |delay| delays.push(delay),
                5
            )
            .unwrap_err(),
            "download timed out"
        );
        assert_eq!(fetcher.requests.get(), 4);
        assert_eq!(delays, vec![1000, 2000, 4000]);
    }
}
