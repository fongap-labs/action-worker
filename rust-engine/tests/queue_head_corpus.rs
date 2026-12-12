use aw_engine::parse_queue_head;

#[test]
fn queue_head_corpus_matches_recorded_expectations() {
    for row in include_str!("../corpus/queue-head-refs.txt").lines() {
        let (expected, head_ref) = row
            .split_once('\t')
            .expect("corpus row must have two fields");
        let is_matched = parse_queue_head(head_ref).is_some();
        assert_eq!(
            is_matched,
            expected == "match",
            "unexpected result for {head_ref:?}"
        );
    }
}
