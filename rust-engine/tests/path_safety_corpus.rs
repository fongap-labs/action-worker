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
