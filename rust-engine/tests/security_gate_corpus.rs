use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

use aw_engine::security_gate::collect_security_violations;

fn synthetic_email(local: &str) -> String {
    [local, "example.invalid"].join("@")
}

fn expand_fixture(value: &str) -> String {
    let mixed = "aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW".repeat(4);
    value
        .replace("{{GH_PAT}}", &format!("github_pat_{}", "a".repeat(20)))
        .replace("{{GHP}}", &format!("ghp_{}", "a".repeat(20)))
        .replace("{{EMAIL}}", &format!("author{}example.com", '@'))
        .replace(
            "{{UNIX_HOME}}",
            &["", "home", "developer", "settings.json"].join("/"),
        )
        .replace(
            "{{MAC_HOME}}",
            &["", "Users", "developer", "Documents", "notes.txt"].join("/"),
        )
        .replace(
            "{{WINDOWS_HOME}}",
            &["C:", "Users", "developer", "Desktop", "notes.txt"].join("\\"),
        )
        .replace(
            "{{FILE_URI}}",
            &format!("file:{}{}", "/".repeat(3), ["home", "developer", "private.txt"].join("/")),
        )
        .replace("{{AWS}}", &format!("AKIA{}", "A".repeat(16)))
        .replace("{{ANTHROPIC}}", &format!("sk-ant-api03-{}", &mixed[..40]))
        .replace("{{PROJECT_KEY}}", &format!("sk-proj-{}", &mixed[..48]))
        .replace("{{OPENAI_KEY}}", &format!("sk-{}", &mixed[..48]))
        .replace("{{NVIDIA_KEY}}", &format!("nvapi-{}", &mixed[..40]))
        .replace("{{HF_KEY}}", &format!("hf_{}", &mixed[..34]))
        .replace("{{TAILSCALE_KEY}}", &format!("tskey-auth-{}", &mixed[..24]))
        .replace("{{CLOUDFLARE_KEY}}", &format!("CLOUDFLARE_API_TOKEN={}", &mixed[..40]))
        .replace(
            "{{JWT}}",
            &format!("eyJ{}.eyJ{}.{}", "a".repeat(8), "a".repeat(8), "a".repeat(8)),
        )
}

fn git(root: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .expect("git must run");
    assert!(output.status.success(), "git failed: {args:?}");
    String::from_utf8(output.stdout).expect("git output must be UTF-8")
}

#[test]
fn security_gate_enforces_the_recorded_security_cases() {
    let policy = Path::new(env!("CARGO_MANIFEST_DIR")).join("../policies/security.json");

    for raw in [
        include_str!("../corpus/security-gate.json"),
        include_str!("../corpus/security-gate-extra.json"),
    ] {
      let corpus: Value = serde_json::from_str(raw).expect("corpus must be valid JSON");
      for case in corpus["scenarios"].as_array().expect("scenarios") {
        let label = case["label"].as_str().expect("label");
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock must work")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("aw-security-{label}-{unique}"));
        fs::create_dir_all(&root).expect("temp dir must be created");
        git(&root, &["init", "-q"]);
        git(&root, &["config", "user.name", "Corpus Author"]);
        git(&root, &["config", "user.email", "corpus@localhost"]);
        git(&root, &["commit", "--allow-empty", "-qm", "base\n\n基线提交。"]);
        let base = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

        for (path, content) in case["files"].as_object().expect("files") {
            let full = root.join(path.as_str());
            fs::create_dir_all(full.parent().expect("parent")).expect("parent dir");
            fs::write(full, expand_fixture(content.as_str().expect("content")))
                .expect("file must be written");
        }
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "change\n\n变更提交。"]);
        let head = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

        let actual = collect_security_violations(&root, &base, &head, &policy, None)
            .expect("security scan");
        let actual = actual
            .iter()
            .map(|item| {
                format!(
                    "{}|{}|{}",
                    item.rule,
                    item.path,
                    item.line.map(|line| line.to_string()).unwrap_or_default()
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        let expected = case["violations"]
            .as_array()
            .expect("violations")
            .iter()
            .map(|item| {
                format!(
                    "{}|{}|{}",
                    item["rule"].as_str().expect("rule"),
                    item["path"].as_str().expect("path"),
                    item["line"].as_u64().map(|line| line.to_string()).unwrap_or_default()
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        assert_eq!(actual, expected, "security scenario: {label}");
        let _ = fs::remove_dir_all(&root);
      }
    }
}

#[test]
fn security_gate_approves_only_the_exact_bridge_template() {
    let policy = Path::new(env!("CARGO_MANIFEST_DIR")).join("../policies/security.json");
    let template_path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../templates/bridge/notify-action-worker.yml");
    let template = fs::read_to_string(template_path).expect("bridge template");
    for (label, path, content, approved) in [
        (
            "approved",
            ".github/workflows/notify-action-worker.yml",
            template.clone(),
            true,
        ),
        (
            "edited",
            ".github/workflows/notify-action-worker.yml",
            format!("{template}\n# altered\n"),
            false,
        ),
        (
            "copied",
            ".github/workflows/other.yml",
            template.clone(),
            false,
        ),
    ] {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock must work")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("aw-security-template-{label}-{stamp}"));
        fs::create_dir_all(root.join(".github/workflows")).expect("workflow dir");
        git(&root, &["init", "-q"]);
        git(&root, &["config", "user.name", "Template fixture"]);
        let fixture_email = synthetic_email("fixture");
        git(&root, &["config", "user.email", &fixture_email]);
        git(&root, &["commit", "--allow-empty", "-qm", "base"]);
        let base = git(&root, &["rev-parse", "HEAD"]).trim().to_string();
        let full = root.join(path);
        fs::create_dir_all(full.parent().expect("workflow parent")).expect("workflow dir");
        fs::write(full, content).expect("workflow content");
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "workflow"]);
        let head = git(&root, &["rev-parse", "HEAD"]).trim().to_string();
        let violations = collect_security_violations(&root, &base, &head, &policy, None)
            .expect("security scan");
        if approved {
            assert!(violations.is_empty(), "exact template must be approved");
        } else {
            assert!(violations.iter().any(|item| item.rule == "pull-request-target"));
        }
        let _ = fs::remove_dir_all(root);
    }
}

#[test]
fn security_gate_uses_the_exact_pinned_source_for_initial_imports() {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock must work")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("aw-security-import-{stamp}"));
    let target = root.join("target");
    let policy_dir = root.join("policy");
    fs::create_dir_all(&target).expect("target dir");
    fs::create_dir_all(&policy_dir).expect("policy dir");
    git(&target, &["init", "-q"]);
    git(&target, &["config", "user.name", "Import fixture"]);
    let fixture_email = synthetic_email("fixture");
    git(&target, &["config", "user.email", &fixture_email]);
    fs::write(target.join("README.md"), "Imported project\n").expect("target README");
    git(&target, &["add", "."]);
    git(&target, &["commit", "-qm", "bootstrap"]);
    let bootstrap_sha = git(&target, &["rev-parse", "HEAD"]).trim().to_string();
    fs::create_dir_all(target.join("src")).expect("target src dir");
    fs::write(
        target.join("src/sample.txt"),
        &format!("upstream contact: {}\n", synthetic_email("inherited")),
    )
    .expect("source sample");
    git(&target, &["add", "."]);
    let source_tree = git(&target, &["write-tree"]).trim().to_string();
    let source_sha = git(&target, &["commit-tree", &source_tree, "-m", "pinned source"])
        .trim()
        .to_string();
    git(&target, &["reset", "--hard", &bootstrap_sha]);
    fs::create_dir_all(target.join("src")).expect("target src dir");
    fs::write(
        target.join("src/sample.txt"),
        &format!("upstream contact: {}\nlocal change\n", synthetic_email("inherited")),
    )
    .expect("imported sample");
    git(&target, &["add", "."]);
    git(&target, &["commit", "-qm", "import source"]);
    let imported_head = git(&target, &["rev-parse", "HEAD"]).trim().to_string();

    let central_policy = Path::new(env!("CARGO_MANIFEST_DIR")).join("../policies/security.json");
    fs::copy(central_policy, policy_dir.join("security.json")).expect("security policy");
    fs::write(
        policy_dir.join("source-import-baselines.json"),
        serde_json::json!({
            "schema_version": 1,
            "baselines": [{
                "bootstrap_sha": bootstrap_sha,
                "source_repository": "fongap-labs/source",
                "source_sha": source_sha
            }]
        })
        .to_string(),
    )
    .expect("source import baseline policy");
    let security_policy = policy_dir.join("security.json");
    assert!(collect_security_violations(
        &target,
        &bootstrap_sha,
        &imported_head,
        &security_policy,
        None
    )
    .expect("initial import security scan")
    .is_empty());

    fs::write(
        target.join("src/sample.txt"),
        &format!(
            "upstream contact: {}\nlocal change\nnew contact: {}\n",
            synthetic_email("inherited"),
            synthetic_email("local")
        ),
    )
    .expect("new contact");
    git(&target, &["add", "."]);
    git(&target, &["commit", "-qm", "introduce local contact"]);
    let changed_head = git(&target, &["rev-parse", "HEAD"]).trim().to_string();
    let violations = collect_security_violations(
        &target,
        &bootstrap_sha,
        &changed_head,
        &security_policy,
        None,
    )
    .expect("changed import security scan");
    assert!(violations
        .iter()
        .any(|item| item.rule == "privacy-email-address" && item.line == Some(3)));
    let _ = fs::remove_dir_all(root);
}
