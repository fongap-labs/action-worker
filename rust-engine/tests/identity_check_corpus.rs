use aw_engine::{is_active_branch, is_full_sha, is_repository_name};

#[test]
fn identity_corpus_matches_the_shared_expectations() {
    for row in include_str!("../corpus/identity-check-cases.txt").lines() {
        let fields: Vec<&str> = row.split('\t').collect();
        assert_eq!(fields.len(), 4, "corpus row must have four fields");
        let actual = format!(
            "{}{}{}",
            u8::from(is_full_sha(fields[0])),
            u8::from(is_active_branch(fields[1])),
            u8::from(is_repository_name(fields[2]))
        );
        assert_eq!(actual, fields[3], "unexpected result for {row:?}");
    }
}

#[test]
fn identity_command_emits_structured_results() {
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .args([
            "validate-identity",
            "0123456789abcdef0123456789abcdef01234567",
            "main",
            "fongap-labs/action-worker",
        ])
        .output()
        .expect("engine binary must run");
    assert!(output.status.success());
    assert_eq!(
        String::from_utf8(output.stdout)
            .expect("output must be UTF-8")
            .trim(),
        "{\"is_full_sha\":true,\"is_active_branch\":true,\"is_repository\":true}"
    );
}
