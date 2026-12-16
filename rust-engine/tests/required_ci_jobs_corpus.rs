use aw_engine::policy::required_ci_jobs_passed;

#[test]
fn required_ci_jobs_matches_the_shared_expectations() {
    for row in include_str!("../corpus/required-ci-jobs-cases.txt")
        .lines()
        .filter(|line| !line.trim().is_empty())
    {
        let fields: Vec<&str> = row.split('\t').collect();
        assert_eq!(fields.len(), 6, "corpus row has six fields: {row:?}");
        assert_eq!(
            required_ci_jobs_passed(fields[0], fields[1], fields[2], fields[3], fields[4]),
            fields[5] == "1",
            "unexpected result for {row:?}"
        );
    }
}
