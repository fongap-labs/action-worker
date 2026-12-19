use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::process::{Command, Stdio};
use std::thread;

use base64::Engine;

fn serve_json(listener: &TcpListener, expected_path: &str, body: &str) -> String {
    let (mut stream, _) = listener.accept().expect("API request should arrive");
    let mut request = String::new();
    {
        let mut reader = BufReader::new(stream.try_clone().expect("stream should clone"));
        reader
            .read_line(&mut request)
            .expect("request line should be readable");
        loop {
            let mut header = String::new();
            reader
                .read_line(&mut header)
                .expect("headers should be readable");
            if header == "\r\n" || header.is_empty() {
                break;
            }
        }
    }
    assert!(
        request.starts_with(&format!("GET {expected_path} HTTP/1.")),
        "{request}"
    );
    write!(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    )
    .expect("response should be written");
    stream.flush().expect("response should flush");
    request
}

#[test]
fn resolve_deploy_manifest_cli_accepts_runner_policy_on_stdin_and_fails_closed_before_network() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .args([
            "resolve-deploy-manifest",
            "invalid-repository",
            "0123456789abcdef0123456789abcdef01234567",
            "",
            "",
        ])
        .env("AW_CONTROL_TOKEN", "test-token")
        .env(
            "AW_REPOSITORY_POLICY",
            r#"{"fongap-labs/example":["deploy"]}"#,
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("engine should start");
    child
        .stdin
        .take()
        .expect("engine stdin should be piped")
        .write_all(br#"{"schema_version":1,"profiles":{}}"#)
        .expect("runner policy should be written");
    let output = child.wait_with_output().expect("engine should finish");

    assert_eq!(output.status.code(), Some(64));
    assert!(
        String::from_utf8_lossy(&output.stderr)
            .contains("Deploy manifest source identity is invalid.")
    );
    assert!(output.stdout.is_empty());
}

#[test]
fn resolve_deploy_manifest_cli_returns_the_trusted_resolved_manifest_plan() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("mock API should bind");
    let address = listener
        .local_addr()
        .expect("mock API address should be available");
    let source_sha = "0123456789abcdef0123456789abcdef01234567";
    let manifest = serde_json::json!({
        "schema_version": "2",
        "adapter": "source-script",
        "root": "projects/demo",
        "entrypoint": "scripts/deploy.sh",
        "runner_profile": "production-deploy",
        "ignore_docs_only": true,
        "environments": {
            "production": {
                "triggers": {
                    "push": { "paths": ["projects/demo/**"] },
                    "schedule": ["0 5 * * *"]
                }
            }
        }
    });
    let manifest_content = serde_json::to_vec(&manifest).expect("manifest should serialize");
    let encoded = base64::engine::general_purpose::STANDARD.encode(manifest_content);
    let manifest_response = serde_json::json!({
        "encoding": "base64",
        "content": encoded
    })
    .to_string();
    let entrypoint_response = r#"{"type":"file"}"#;
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let runner_policy = std::fs::read_to_string(root.join("policies/runner.json"))
        .expect("runner policy should be available");
    let api_thread = thread::spawn(move || {
        let manifest_path = format!(
            "/repos/fongap-labs/example/contents/projects/demo/deploy.json?ref={source_sha}"
        );
        let entrypoint_path =
            format!("/repos/fongap-labs/example/contents/scripts/deploy.sh?ref={source_sha}");
        serve_json(&listener, &manifest_path, &manifest_response);
        serve_json(&listener, &entrypoint_path, entrypoint_response)
    });

    let mut child = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .args([
            "resolve-deploy-manifest",
            "fongap-labs/example",
            source_sha,
            "demo",
            "production",
        ])
        .current_dir(&root)
        .env("AW_CONTROL_TOKEN", "test-token")
        .env(
            "AW_REPOSITORY_POLICY",
            r#"{"fongap-labs/example":["deploy"]}"#,
        )
        .env("GITHUB_API_URL", format!("http://{address}"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("engine should start");
    child
        .stdin
        .take()
        .expect("engine stdin should be piped")
        .write_all(runner_policy.as_bytes())
        .expect("runner policy should be written");
    let output = child.wait_with_output().expect("engine should finish");
    api_thread.join().expect("mock API thread should finish");

    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let resolved: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("engine should return a JSON resolution");
    assert_eq!(resolved["schema_version"], "2");
    assert_eq!(resolved["repository"], "fongap-labs/example");
    assert_eq!(resolved["source_sha"], source_sha);
    assert_eq!(resolved["product"], "demo");
    assert_eq!(resolved["product_directory"], "projects/demo");
    assert_eq!(resolved["environment"], "production");
    assert_eq!(resolved["automatic"], true);
    assert_eq!(resolved["push_paths"][0], "projects/demo/**");
    assert_eq!(resolved["schedule"][0], "0 5 * * *");
    assert_eq!(resolved["trust_domain"], "privileged");
    assert_eq!(resolved["runner_labels_json"], r#"["ubuntu-24.04"]"#);
}

#[test]
fn resolve_deploy_manifests_cli_returns_every_environment_from_one_manifest_read() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("mock API should bind");
    let address = listener
        .local_addr()
        .expect("mock API address should be available");
    let source_sha = "1123456789abcdef0123456789abcdef01234567";
    let manifest = serde_json::json!({
        "schema_version": "2",
        "adapter": "source-script",
        "root": "projects/demo",
        "entrypoint": "projects/demo/deploy.sh",
        "runner_profile": "production-deploy",
        "ignore_docs_only": true,
        "environments": {
            "manual": {},
            "nightly": { "triggers": { "schedule": ["0 5 * * *"] } },
            "production": { "triggers": { "push": true } }
        }
    });
    let manifest_content = serde_json::to_vec(&manifest).expect("manifest should serialize");
    let encoded = base64::engine::general_purpose::STANDARD.encode(manifest_content);
    let manifest_response = serde_json::json!({
        "encoding": "base64",
        "content": encoded
    })
    .to_string();
    let entrypoint_response = r#"{"type":"file"}"#;
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let runner_policy = std::fs::read_to_string(root.join("policies/runner.json"))
        .expect("runner policy should be available");
    let api_thread = thread::spawn(move || {
        let manifest_path = format!(
            "/repos/fongap-labs/example/contents/projects/demo/deploy.json?ref={source_sha}"
        );
        let entrypoint_path =
            format!("/repos/fongap-labs/example/contents/projects/demo/deploy.sh?ref={source_sha}");
        serve_json(&listener, &manifest_path, &manifest_response);
        serve_json(&listener, &entrypoint_path, entrypoint_response)
    });

    let mut child = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .args([
            "resolve-deploy-manifests",
            "fongap-labs/example",
            source_sha,
            "demo",
        ])
        .current_dir(&root)
        .env("AW_CONTROL_TOKEN", "test-token")
        .env(
            "AW_REPOSITORY_POLICY",
            r#"{"fongap-labs/example":["deploy"]}"#,
        )
        .env("GITHUB_API_URL", format!("http://{address}"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("engine should start");
    child
        .stdin
        .take()
        .expect("engine stdin should be piped")
        .write_all(runner_policy.as_bytes())
        .expect("runner policy should be written");
    let output = child.wait_with_output().expect("engine should finish");
    api_thread.join().expect("mock API thread should finish");

    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let resolved: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("engine should return a JSON array");
    let manifests = resolved.as_array().expect("result should be an array");
    assert_eq!(manifests.len(), 3);
    assert_eq!(manifests[0]["environment"], "manual");
    assert_eq!(manifests[0]["declares_triggers"], false);
    assert_eq!(manifests[1]["environment"], "nightly");
    assert_eq!(manifests[1]["schedule"][0], "0 5 * * *");
    assert_eq!(manifests[2]["environment"], "production");
    assert_eq!(manifests[2]["push_paths"][0], "projects/demo/**");
    assert!(
        manifests
            .iter()
            .all(|manifest| manifest["source_sha"] == source_sha)
    );
}
