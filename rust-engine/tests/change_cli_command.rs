use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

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
fn change_record_command_emits_the_record_json() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock must work")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("aw-change-record-cli-{unique}"));
    fs::create_dir_all(&root).expect("temp dir must be created");
    let policies = root.join("policies");
    fs::create_dir_all(&policies).expect("policies dir must be created");
    fs::write(policies.join("release.json"), include_str!("../../policies/release.json")).expect("release policy");

    git(&root, &["init", "-q"]);
    git(&root, &["config", "user.name", "Test Author"]);
    git(&root, &["config", "user.email", "author@localhost"]);
    let base_changelog = "# 更新日志\n\n## [Unreleased]\n\n- 修复: 既有条目。\n\n## [1.0.0]\n\n- 已发布。\n";
    fs::write(root.join("CHANGELOG.md"), base_changelog).expect("changelog");
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "base\n\n基线提交。"]);
    let base = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

    fs::write(
        root.join("CHANGELOG.md"),
        base_changelog.replace("- 修复: 既有条目。", "- 修复: 既有条目。\n- 新增: 原生运行时。"),
    )
    .expect("changelog");
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "feat(engine): add native runtime\n\n实现原生运行时。"]);
    let head = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

    let output = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .args([
            "validate-change-record",
            "feat(engine): add native runtime",
            &base,
            &head,
            root.to_str().expect("UTF-8 root"),
            policies.to_str().expect("UTF-8 policies"),
        ])
        .env_remove("GITHUB_OUTPUT")
        .current_dir(&root)
        .output()
        .expect("engine binary must run");
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let stdout = String::from_utf8(output.stdout).expect("stdout must be UTF-8");
    assert!(stdout.contains("\"type\":\"feat\""), "stdout: {stdout}");
    assert!(stdout.contains("\"changelog_required\":false"), "stdout: {stdout}");
    assert!(stdout.contains("\"changelog_changed\":true"), "stdout: {stdout}");

    let body_path = root.join("pr-body.md");
    fs::write(&body_path, "新增原生运行时支持，并验证相关测试通过。").expect("PR body");
    let writing = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .args([
            "validate-pr-writing",
            "feat(engine): add native runtime",
            body_path.to_str().expect("UTF-8 body path"),
            &base,
            &head,
            root.to_str().expect("UTF-8 root"),
            policies.to_str().expect("UTF-8 policies"),
        ])
        .current_dir(&root)
        .output()
        .expect("engine binary must run");
    assert!(
        writing.status.success(),
        "{}",
        String::from_utf8_lossy(&writing.stderr)
    );

    fs::write(&body_path, "Adds native runtime support.").expect("English PR body");
    let invalid_body = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .args([
            "validate-pr-writing",
            "feat(engine): add native runtime",
            body_path.to_str().expect("UTF-8 body path"),
            &base,
            &head,
            root.to_str().expect("UTF-8 root"),
            policies.to_str().expect("UTF-8 policies"),
        ])
        .current_dir(&root)
        .output()
        .expect("engine binary must run");
    assert!(!invalid_body.status.success());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn non_breaking_changes_do_not_require_a_changelog() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock must work")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("aw-maintenance-record-{unique}"));
    fs::create_dir_all(&root).expect("temp dir must be created");
    let policies = root.join("policies");
    fs::create_dir_all(&policies).expect("policies dir must be created");
    fs::write(policies.join("release.json"), include_str!("../../policies/release.json"))
        .expect("release policy");

    git(&root, &["init", "-q"]);
    git(&root, &["config", "user.name", "Test Author"]);
    git(&root, &["config", "user.email", "author@localhost"]);
    git(&root, &["commit", "--allow-empty", "-qm", "maintenance baseline"]);
    let base = git(&root, &["rev-parse", "HEAD"]).trim().to_string();
    fs::write(root.join("build.txt"), "updated\n").expect("build output");
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "maintenance update"]);
    let head = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

    for title in [
        "feat(engine): add optional capability",
        "fix(engine): correct edge behavior",
        "chore(ci): update runner",
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
            .args([
                "validate-change-record",
                title,
                &base,
                &head,
                root.to_str().expect("UTF-8 root"),
                policies.to_str().expect("UTF-8 policies"),
            ])
            .env_remove("GITHUB_OUTPUT")
            .current_dir(&root)
            .output()
            .expect("engine binary must run");
        assert!(
            output.status.success(),
            "{title}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let stdout = String::from_utf8(output.stdout).expect("stdout must be UTF-8");
        assert!(stdout.contains("\"changelog_required\":false"), "{title}: {stdout}");
        assert!(stdout.contains("\"changelog_changed\":false"), "{title}: {stdout}");
    }

    for title in [
        "refactor(engine): simplify execution",
        "ci: update workflow",
        "test: adjust fixture",
        "build: refresh engine",
        "docs: clarify setup",
        "style: align formatting",
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
            .args([
                "validate-change-record",
                title,
                &base,
                &head,
                root.to_str().expect("UTF-8 root"),
                policies.to_str().expect("UTF-8 policies"),
            ])
            .env_remove("GITHUB_OUTPUT")
            .current_dir(&root)
            .output()
            .expect("engine binary must run");
        assert!(!output.status.success(), "removed type must be rejected: {title}");
    }

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn dependabot_english_bodies_require_the_verified_bot_author() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock must work")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("aw-dependabot-writing-{unique}"));
    fs::create_dir_all(&root).expect("temp dir must be created");
    let policies = root.join("policies");
    fs::create_dir_all(&policies).expect("policies dir must be created");
    fs::write(policies.join("release.json"), include_str!("../../policies/release.json"))
        .expect("release policy");

    git(&root, &["init", "-q"]);
    git(&root, &["config", "user.name", "dependabot[bot]"]);
    git(&root, &["config", "user.email", "author@localhost"]);
    git(&root, &["commit", "--allow-empty", "-qm", "baseline"]);
    let base = git(&root, &["rev-parse", "HEAD"]).trim().to_string();
    fs::write(root.join("package.json"), "{}\n").expect("dependency manifest");
    git(&root, &["add", "."]);
    git(&root, &[
        "commit",
        "-qm",
        "chore(deps): bump the github-actions group\n\nBumps the github-actions group with 2 updates.",
    ]);
    let head = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

    let body_path = root.join("pr-body.md");
    let write_body = |body: &str| fs::write(&body_path, body).expect("PR body");
    write_body("Bumps the github-actions group with 2 updates.");
    let validate = |title: &str, head: &str, author: Option<&[&str]>| {
        let mut args = vec![
            "validate-pr-writing",
            title,
            body_path.to_str().expect("UTF-8 body path"),
            &base,
            head,
            root.to_str().expect("UTF-8 root"),
            policies.to_str().expect("UTF-8 policies"),
        ];
        if let Some(author) = author {
            args.push("--author");
            args.extend_from_slice(author);
        }
        Command::new(env!("CARGO_BIN_EXE_aw-engine"))
            .args(args)
            .current_dir(&root)
            .output()
            .expect("engine binary must run")
    };
    let stderr = |output: &std::process::Output| String::from_utf8_lossy(&output.stderr).into_owned();
    let title = "chore(deps): bump the github-actions group";
    let managed_author = Some(&["dependabot[bot]", "Bot"][..]);

    let managed = validate(title, &head, managed_author);
    assert!(managed.status.success(), "{}", stderr(&managed));
    for author in [
        None,
        Some(&["dependabot[bot]", "User"][..]),
        Some(&["other[bot]", "Bot"][..]),
    ] {
        let output = validate(title, &head, author);
        assert!(!output.status.success(), "unverified author must be rejected: {author:?}");
        assert!(stderr(&output).contains("PR body must contain concise Chinese text."));
    }

    write_body("更新依赖版本并验证相关检查通过。");
    let human_english_commit = validate(title, &head, None);
    assert!(!human_english_commit.status.success());
    assert!(stderr(&human_english_commit).contains("Commit body must contain concise Chinese text."));

    write_body("Bumps the github-actions group with 2 updates.");
    let invalid_pr_title = validate("deps: bump the github-actions group", &head, managed_author);
    assert!(!invalid_pr_title.status.success());
    assert!(stderr(&invalid_pr_title).contains("Change title type must be one of"));

    git(&root, &["commit", "--allow-empty", "-qm", "deps: bump"]);
    let invalid_head = git(&root, &["rev-parse", "HEAD"]).trim().to_string();
    let invalid_commit_title = validate(title, &invalid_head, managed_author);
    assert!(!invalid_commit_title.status.success());
    assert!(stderr(&invalid_commit_title).contains("Change title type must be one of"));

    let _ = fs::remove_dir_all(&root);
}
