use aw_engine::is_safe_relative_path;

#[test]
fn path_safety_corpus_matches_the_shared_expectations() {
    for row in include_str!("../corpus/path-safety-cases.txt").lines() {
        let (path, expected) = row.split_once('\t').expect("corpus row has two fields");
        assert_eq!(
            is_safe_relative_path(path),
            expected == "1",
            "unexpected result for {path:?}"
        );
    }
}

#[test]
fn path_safety_respects_the_length_bound() {
    assert!(is_safe_relative_path(&"a".repeat(512)));
    assert!(!is_safe_relative_path(&"a".repeat(513)));
}

#[test]
fn validate_path_command_emits_structured_results() {
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .args(["validate-path", "scripts/a.ts"])
        .output()
        .expect("engine binary must run");
    assert!(output.status.success());
    assert_eq!(
        String::from_utf8(output.stdout)
            .expect("output must be UTF-8")
            .trim(),
        "{\"is_safe_relative_path\":true}"
    );
}
