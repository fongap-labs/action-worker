use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

fn git(root: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .expect("git must run");
    assert!(output.status.success(), "git command failed: {args:?}");
    String::from_utf8(output.stdout).expect("git output must be UTF-8")
}

#[test]
fn central_ci_plan_writes_the_shared_pr_context_for_rust_callers() {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock must work")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("aw-central-context-{stamp}"));
    let target = root.join("target");
    let policy_dir = root.join("policy");
    let runtime_tmp = root.join("runtime-tmp");
    fs::create_dir_all(&target).expect("target dir");
    fs::create_dir_all(&policy_dir).expect("policy dir");
    fs::create_dir_all(&runtime_tmp).expect("runtime temp dir");
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../policies");
    for name in ["workflow.json", "security.json", "release.json"] {
        fs::copy(repo.join(name), policy_dir.join(name)).expect("policy copy");
    }
    git(&target, &["init", "-q"]);
    git(&target, &["config", "user.name", "Context fixture"]);
    let fixture_email = ["fixture", "example.invalid"].join("@");
    git(&target, &["config", "user.email", &fixture_email]);
    fs::create_dir_all(target.join("src")).expect("source dir");
    fs::write(target.join("src/main.rs"), "fn main() {}\n").expect("base source");
    git(&target, &["add", "."]);
    git(&target, &["commit", "-qm", "base"]);
    let base = git(&target, &["rev-parse", "HEAD"]).trim().to_string();
    fs::write(target.join("src/main.rs"), "fn main() { println!(\"ok\"); }\n")
        .expect("head source");
    git(&target, &["add", "."]);
    git(&target, &["commit", "-qm", "change"]);
    let head = git(&target, &["rev-parse", "HEAD"]).trim().to_string();

    let output_file = root.join("github-output");
    let result = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .args([
            "central-ci-plan",
            &base,
            &head,
            target.to_str().expect("target path"),
            policy_dir.to_str().expect("policy path"),
            "false",
            "false",
        ])
        .env("GITHUB_OUTPUT", &output_file)
        .env("CHANGE_RECORD_JSON", r#"{"schema_version":1,"impact":"source"}"#)
        .env("TMPDIR", &runtime_tmp)
        .env("TEMP", &runtime_tmp)
        .env("TMP", &runtime_tmp)
        .output()
        .expect("engine must run");
    assert!(
        result.status.success(),
        "central CI plan failed: {}",
        String::from_utf8_lossy(&result.stderr)
    );

    let context: Value = serde_json::from_slice(
        &fs::read(runtime_tmp.join("pr-context.json")).expect("PR context file"),
    )
    .expect("PR context JSON");
    assert_eq!(context["project_types"], serde_json::json!(["rust"]));
    assert_eq!(context["change_areas"], serde_json::json!(["source"]));
    assert_eq!(context["acmr_paths"], serde_json::json!(["src/main.rs"]));
    assert_eq!(context["change_record"]["impact"], "source");
    assert!(String::from_utf8_lossy(&result.stdout).contains("\"full_ci_required\":true"));
    assert!(!String::from_utf8_lossy(&result.stdout).contains("src/main.rs"));
    let _ = fs::remove_dir_all(root);
}
