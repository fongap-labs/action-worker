use aw_engine::ci_evidence::parse_gate_contract;
use aw_engine::policy::{branch_names, resolve_branch_policy_output};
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
    let names = branch_names(&rulesets).expect("valid branch policy");
    let mut roles = names.roles();
    roles.sort_unstable();
    let mut contract_roles: Vec<&str> = contract.contexts.keys().map(String::as_str).collect();
    contract_roles.sort_unstable();
    assert_eq!(contract_roles, roles);
    let lines = resolve_branch_policy_output(&rulesets, &contract_value, None)
        .expect("engine resolves the central policy");
    assert!(lines.iter().any(|line| line.starts_with("STABLE_BRANCH=")));
    assert!(lines
        .iter()
        .any(|line| line.starts_with("MANAGED_BRANCHES=[") && line.ends_with("]")));
    for role in names.roles() {
        let prefix = role.to_ascii_uppercase();
        let branch = names.for_role(role).unwrap();
        assert!(lines.contains(&format!("{prefix}_BRANCH={branch}")));
        assert!(lines.contains(&format!(
            "{prefix}_CI_EVIDENCE={}",
            contract.contexts[role]["ci_evidence"]
        )));
    }
}

#[test]
fn production_policy_has_no_retired_development_role() {
    let rulesets = load("rulesets.json");
    let contract = load("gate-contract.json");
    let names = branch_names(&rulesets).unwrap();
    assert!(names.role_of("dev").is_none());
    assert!(names.for_role("development").is_none());
    assert!(contract["branch_status_contexts"].get("development").is_none());
}
