use aw_engine::ci_evidence::parse_gate_contract;
use aw_engine::policy::{parse_branch_policy, resolve_branch_policy_output};
use serde_json::Value;

fn load(name: &str) -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../policies")
        .join(name);
    serde_json::from_str(&std::fs::read_to_string(path).expect("central policy file")).unwrap()
}

#[test]
fn central_policy_contract_is_compatible_with_the_engine() {
    let rulesets = load("rulesets.json");
    let contract_value = load("gate-contract.json");
    let contract = parse_gate_contract(&contract_value).expect("valid gate contract");
    let policy = parse_branch_policy(&rulesets).expect("valid branch policy");
    let mut repositories = policy.repositories();
    repositories.sort_unstable();
    let mut contract_repositories: Vec<&str> =
        contract.contexts.keys().map(String::as_str).collect();
    contract_repositories.sort_unstable();
    assert_eq!(contract_repositories, repositories);
    for repository in policy.repositories() {
        let mut branches: Vec<&str> = policy
            .repository_branches(repository)
            .iter()
            .map(|record| record.branch.as_str())
            .collect();
        branches.sort_unstable();
        let mut declared: Vec<&str> = contract.contexts[repository]
            .keys()
            .map(String::as_str)
            .collect();
        declared.sort_unstable();
        assert_eq!(declared, branches);
        let lines = resolve_branch_policy_output(&rulesets, &contract_value, None, Some(repository))
            .expect("engine resolves the central policy");
        assert!(lines.iter().any(|line| line.starts_with("DEFAULT_BRANCH=")));
        assert!(lines
            .iter()
            .any(|line| line.starts_with("MANAGED_BRANCHES=[") && line.ends_with("]")));
        let records_json = lines
            .iter()
            .find_map(|line| line.strip_prefix("BRANCHES_JSON="))
            .expect("branch records");
        let records: Value = serde_json::from_str(records_json).unwrap();
        for record in policy.repository_branches(repository) {
            let entry = records
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["branch"] == record.branch)
                .expect("declared branch");
            assert_eq!(
                entry["contexts"]["ci_evidence"],
                contract.contexts[repository][&record.branch]["ci_evidence"]
            );
        }
    }
}

#[test]
fn production_policy_has_no_retired_development_branch() {
    let rulesets = load("rulesets.json");
    let contract = load("gate-contract.json");
    let policy = parse_branch_policy(&rulesets).unwrap();
    for repository in policy.repositories() {
        assert!(policy.get(repository, "dev").is_none());
        assert!(contract["branch_status_contexts"][repository].get("dev").is_none());
    }
}
