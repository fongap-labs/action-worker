//! Pinned packaging verification tool installation.
//!
//! Every tool is downloaded from its fixed URL, bounded, and verified against
//! the SHA-256 pinned in source before it is made executable or exported.

use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::packaging::parse_packaging_target;
use crate::policy::{PolicyError, PolicyResult};

struct ToolSpec {
    url: &'static str,
    sha256: &'static str,
    name: &'static str,
}

const MAX_TOOL_BYTES: usize = 64 * 1024 * 1024;

const APPIMAGETOOL_X64: ToolSpec = ToolSpec {
    url: "https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage",
    sha256: "ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0",
    name: "appimagetool-x86_64.AppImage",
};
const APPIMAGETOOL_ARM64: ToolSpec = ToolSpec {
    url: "https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-aarch64.AppImage",
    sha256: "f0837e7448a0c1e4e650a93bb3e85802546e60654ef287576f46c71c126a9158",
    name: "appimagetool-aarch64.AppImage",
};
const APPIMAGE_RUNTIME_X64: ToolSpec = ToolSpec {
    url: "https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64",
    sha256: "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d",
    name: "runtime-x86_64",
};
const APPIMAGE_RUNTIME_ARM64: ToolSpec = ToolSpec {
    url: "https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-aarch64",
    sha256: "00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444",
    name: "runtime-aarch64",
};
const BUNDLETOOL: ToolSpec = ToolSpec {
    url: "https://github.com/google/bundletool/releases/download/1.18.2/bundletool-all-1.18.2.jar",
    sha256: "378b5434cd1378bef6b2bc527b8c7f0ff2584b273830335bce54d6d0813c8584",
    name: "bundletool-all-1.18.2.jar",
};

pub fn verify_download(bytes: &[u8], expected_sha256: &str, name: &str) -> PolicyResult<()> {
    if bytes.is_empty() || bytes.len() > MAX_TOOL_BYTES {
        return Err(PolicyError::new(
            format!("Pinned packaging tool {name} has an invalid size."),
            69,
        ));
    }
    let digest: String = Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    if digest != expected_sha256 {
        return Err(PolicyError::new(
            format!("Pinned packaging tool {name} failed SHA256 verification."),
            69,
        ));
    }
    Ok(())
}

fn download(spec: &ToolSpec, directory: &Path) -> PolicyResult<PathBuf> {
    let path = directory.join(spec.name);
    let temporary = directory.join(format!("{}.partial", spec.name));
    let _ = std::fs::remove_file(&temporary);
    let output = Command::new("curl")
        .args([
            "--fail",
            "--location",
            "--silent",
            "--show-error",
            "--max-time",
            "120",
            "--max-filesize",
            "67108864",
            "--output",
        ])
        .arg(&temporary)
        .arg(spec.url)
        .output()
        .map_err(|_| {
            PolicyError::new(
                format!("Could not download pinned packaging tool {}: curl unavailable.", spec.name),
                69,
            )
        })?;
    if !output.status.success() {
        let _ = std::fs::remove_file(&temporary);
        return Err(PolicyError::new(
            format!("Could not download pinned packaging tool {}.", spec.name),
            69,
        ));
    }
    let bytes = std::fs::read(&temporary).map_err(|_| {
        PolicyError::new(
            format!("Pinned packaging tool {} could not be read.", spec.name),
            69,
        )
    })?;
    if let Err(error) = verify_download(&bytes, spec.sha256, spec.name) {
        let _ = std::fs::remove_file(&temporary);
        return Err(error);
    }
    let _ = std::fs::remove_file(&path);
    std::fs::rename(&temporary, &path).map_err(|_| {
        PolicyError::new(
            format!("Pinned packaging tool {} could not be stored.", spec.name),
            69,
        )
    })?;
    Ok(path)
}

fn make_executable(path: &Path) -> PolicyResult<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).map_err(|_| {
            PolicyError::new(
                "The AppImage toolchain could not be made executable.".to_string(),
                69,
            )
        })?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

pub fn install_packaging_verification_tools(
    target: &Value,
    directory: &str,
    github_env_path: &str,
    contract: &Value,
) -> PolicyResult<()> {
    let packaging = parse_packaging_target(target, contract)?;
    std::fs::create_dir_all(directory).map_err(|_| {
        PolicyError::new(
            "The packaging tools directory could not be created.".to_string(),
            69,
        )
    })?;
    let directory = Path::new(directory);
    let mut environment: Vec<String> = Vec::new();
    if packaging.format == "appimage" {
        let runner = std::env::consts::ARCH;
        if runner != "x86_64" && runner != "aarch64" {
            return Err(PolicyError::new(
                "The AppImage toolchain is unsupported on this runner architecture.",
                69,
            ));
        }
        let tool_spec = if runner == "aarch64" {
            &APPIMAGETOOL_ARM64
        } else {
            &APPIMAGETOOL_X64
        };
        let runtime_spec = if packaging.arch == "arm64" {
            &APPIMAGE_RUNTIME_ARM64
        } else {
            &APPIMAGE_RUNTIME_X64
        };
        let tool = download(tool_spec, directory)?;
        let runtime = download(runtime_spec, directory)?;
        make_executable(&tool)?;
        make_executable(&runtime)?;
        environment.push(format!("APPIMAGETOOL_PATH={}", tool.display()));
        environment.push(format!("APPIMAGETOOL_RUNTIME_FILE={}", runtime.display()));
        environment.push("APPIMAGE_EXTRACT_AND_RUN=1".to_string());
    } else if packaging.format == "aab" {
        let bundletool = download(&BUNDLETOOL, directory)?;
        environment.push(format!("BUNDLETOOL_JAR={}", bundletool.display()));
    }
    if !environment.is_empty() {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(github_env_path)
            .map_err(|_| {
                PolicyError::new("The Actions environment file is unavailable.".to_string(), 69)
            })?;
        writeln!(file, "{}", environment.join("\n")).map_err(|_| {
            PolicyError::new("The Actions environment file is unavailable.".to_string(), 69)
        })?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn downloads_are_size_and_digest_checked() {
        let bytes = b"pinned tool";
        let digest: String = Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        assert!(verify_download(bytes, &digest, "tool").is_ok());
        assert_eq!(
            verify_download(bytes, &"0".repeat(64), "tool")
                .unwrap_err()
                .code,
            69
        );
        assert!(verify_download(b"", &digest, "tool").is_err());
    }
}
