use std::path::PathBuf;
use std::process::Command;

const ID: &str = "0123456789abcdef0123456789abcdef";

fn repository_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..")
}

fn scratch() -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "aw-task-ops-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    ));
    std::fs::create_dir_all(&path).unwrap();
    path
}

struct Run {
    status: Option<i32>,
    output: String,
}

fn run(directory: &PathBuf, mode: &str, extra: &[(&str, &str)]) -> Run {
    let mut command = Command::new(env!("CARGO_BIN_EXE_aw-engine"));
    command
        .arg("task-ops-variable-handoff")
        .arg(mode)
        .current_dir(repository_root())
        .env("GITHUB_ACTIONS", "true")
        .env("GITHUB_REPOSITORY", "fongap-labs/action-worker")
        .env("GITHUB_REF", "refs/heads/main")
        .env("TASK_SOURCE_REPOSITORY", "fongap-labs/internal-vault")
        .env("PROJECT", "EngineSuite")
        .env("GITHUB_OUTPUT", directory.join("ops-output"))
        .env("GITHUB_ENV", directory.join("task-env"))
        .env_remove("CLOUDFLARE_ACCOUNT_ID_PRIMARY")
        .env_remove("AW_TASK_ACCOUNT_ID_FROM_OPS");
    for (name, value) in extra {
        command.env(name, value);
    }
    let output = command.output().unwrap();
    Run {
        status: output.status.code(),
        output: format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        ),
    }
}

#[test]
fn one_way_handoff_keeps_the_account_id_out_of_logs_and_refuses_conflicts() {
    let directory = scratch();
    let exported = run(&directory, "export", &[("CLOUDFLARE_ACCOUNT_ID_PRIMARY", ID)]);
    assert_eq!(exported.status, Some(0), "{}", exported.output);
    assert_eq!(
        std::fs::read_to_string(directory.join("ops-output")).unwrap(),
        format!("account_id={ID}\n")
    );
    assert!(!exported.output.contains(ID));
    let imported = run(&directory, "import", &[("AW_TASK_ACCOUNT_ID_FROM_OPS", ID)]);
    assert_eq!(imported.status, Some(0), "{}", imported.output);
    assert_eq!(
        std::fs::read_to_string(directory.join("task-env")).unwrap(),
        format!("CLOUDFLARE_ACCOUNT_ID_PRIMARY={ID}\n")
    );
    assert!(!imported.output.contains(ID));
    let conflict = run(
        &directory,
        "import",
        &[
            ("AW_TASK_ACCOUNT_ID_FROM_OPS", ID),
            ("CLOUDFLARE_ACCOUNT_ID_PRIMARY", "ffffffffffffffffffffffffffffffff"),
        ],
    );
    assert_eq!(conflict.status, Some(77));
    assert!(conflict.output.contains("conflicting Variable"));
    assert_eq!(run(&directory, "export", &[]).status, Some(77));
    assert_eq!(run(&directory, "other", &[]).status, Some(64));
    let _ = std::fs::remove_dir_all(directory);
}
