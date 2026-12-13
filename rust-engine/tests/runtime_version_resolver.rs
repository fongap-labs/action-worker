use aw_engine::runtime_version_resolver::resolve_runtime_versions;
use serde_json::{json, Value};

fn policy() -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../policies/dependency-versions.json");
    let raw = std::fs::read_to_string(path).expect("policy file");
    serde_json::from_str(&raw).expect("valid policy")
}

#[test]
fn central_catalog_determines_the_runtime_plan() {
    let plan = resolve_runtime_versions(&policy(), None).expect("plan");
    assert_eq!(plan["node"], "26.13.1");
    assert_eq!(plan["python"], "3.12");
    assert_eq!(plan["pnpm"], "11.28.5");
    assert_eq!(plan["requires_pnpm"], false);
    let pnpm_plan = resolve_runtime_versions(&policy(), Some("pnpm@11.28.5")).expect("plan");
    assert_eq!(pnpm_plan["requires_pnpm"], true);
}

#[test]
fn invalid_catalog_is_rejected() {
    assert!(resolve_runtime_versions(&json!({"schema_version": 2}), None).is_err());
    let mut invalid = policy();
    invalid["catalog"]["tool:node"]["version"] = json!("latest");
    assert!(resolve_runtime_versions(&invalid, None).is_err());
}
