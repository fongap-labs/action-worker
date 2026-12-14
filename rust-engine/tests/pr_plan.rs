use std::path::Path;
use std::process::Command;

use aw_engine::pr_plan::{
    load_policies, parse_ai_agent_config, read_context_argument, resolve_plan, validate_context,
    AiAgentConfig, PlanOptions, PlanPolicies,
};
use serde_json::{json, Value};

const ACTIVE_AI_AGENTS: &str = r#"{
  "schema_version": 1,
  "agents": {
    "triage": { "enabled": true, "model": "Code-Air" },
    "review": {
      "enabled": true,
      "model": "Code-Pro",
      "routes": {
        "release": { "model": "Code-Max" },
        "security": { "model": "Code-Ultra" },
        "architecture": { "model": "Code-Ultra" },
        "deep": { "model": "Code-Ultra" }
      }
    },
    "writing": { "enabled": true, "model": "Pro" }
  }
}"#;

fn policies_dir() -> String {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../policies")
        .to_string_lossy()
        .into_owned()
}

fn active_ai_agents() -> AiAgentConfig {
    parse_ai_agent_config(ACTIVE_AI_AGENTS).expect("active AI agents")
}

fn load(ai_agents: AiAgentConfig) -> PlanPolicies {
    load_policies(&policies_dir(), ai_agents).expect("policies")
}

fn context(value: Value) -> Value {
    validate_context(&value).expect("valid context");
    value
}

fn defaults() -> PlanOptions {
    PlanOptions {
        review_mode: "inherit".to_string(),
        effort_override: "inherit".to_string(),
        model_override: "auto".to_string(),
        agent_override: "auto".to_string(),
    }
}

fn plan(change_areas: &[&str], declared_impacts: &[&str], risk: &str) -> Value {
    let context = context(json!({
        "project_types": ["node"],
        "change_areas": change_areas,
        "declared_impacts": declared_impacts,
        "risk": risk,
    }));
    resolve_plan(&context, &load(active_ai_agents()), &defaults()).expect("plan")
}

#[test]
fn documentation_changes_run_ci_without_ai_review() {
    let plan = plan(&["documentation"], &[], "low");
    assert_eq!(plan["checks"], json!(["secret-scan"]));
    assert_eq!(plan["tests"], json!([]));
    assert_eq!(plan["ci_required"], json!(true));
    assert_eq!(plan["review_required"], json!(false));
    assert_eq!(plan["review_agent"], json!("none"));
    assert_eq!(plan["review_model"], json!(""));
    assert_eq!(plan["triage_required"], json!(false));
}

#[test]
fn all_managed_pr_change_types_require_real_ci_evidence() {
    let policies = load(active_ai_agents());
    assert_eq!(
        policies.execution["ci"]["required_for_all_prs"],
        json!(true)
    );
    for area in ["documentation", "metadata", "source", "workflow"] {
        let context = context(json!({
            "project_types": ["node"],
            "change_areas": [area],
            "declared_impacts": [],
            "risk": "low",
        }));
        let resolved = resolve_plan(&context, &policies, &defaults()).expect("plan");
        assert_eq!(resolved["ci_required"], json!(true), "{area}");
    }

    // Even if a future policy mistakenly disables the mandatory flag, the
    // resolver must report exactly what the policy says so the workflow can
    // fail closed instead of publishing a successful no-CI gate.
    let mut invalid = policies.clone();
    invalid.execution["ci"]["required_for_all_prs"] = json!(false);
    let docs = context(json!({
        "project_types": ["node"],
        "change_areas": ["documentation"],
        "declared_impacts": [],
        "risk": "low",
    }));
    assert_eq!(
        resolve_plan(&docs, &invalid, &defaults()).expect("plan")["ci_required"],
        json!(false)
    );
}

#[test]
fn workflow_changes_route_through_normal_triage() {
    let context = context(json!({
        "project_types": ["github-automation"],
        "change_areas": ["workflow"],
        "declared_impacts": [],
        "risk": "medium",
    }));
    let plan = resolve_plan(&context, &load(active_ai_agents()), &defaults()).expect("plan");
    assert_eq!(plan["checks"], json!(["actionlint", "secret-scan"]));
    assert_eq!(plan["ci_required"], json!(true));
    assert_eq!(plan["review_agent"], json!("workflow"));
    assert_eq!(plan["review_model"], json!("Code-Pro"));
    assert_eq!(plan["review_effort"], json!("low"));
    assert_eq!(plan["review_rule"], json!("workflow-review.json"));
    assert_eq!(plan["review_task_timeout"], json!(10));
    assert_eq!(plan["review_resume_attempts"], json!(3));
    assert_eq!(plan["review_resume_backoff_seconds"], json!(15));
    assert_eq!(plan["triage_required"], json!(true));
    assert_eq!(plan["triage_model"], json!("Code-Air"));
}

#[test]
fn breaking_and_security_routes_preserve_deterministic_depth() {
    let policies = load(active_ai_agents());
    let breaking = resolve_plan(
        &context(json!({
            "project_types": ["node"],
            "change_areas": ["source", "release"],
            "declared_impacts": ["breaking", "api", "compatibility"],
            "risk": "high",
        })),
        &policies,
        &defaults(),
    )
    .expect("plan");
    assert_eq!(breaking["review_agent"], json!("architecture"));
    assert_eq!(breaking["review_model"], json!("Code-Ultra"));
    assert_eq!(breaking["review_task_timeout"], json!(10));
    assert_eq!(breaking["triage_required"], json!(false));
    assert_eq!(
        breaking["tests"],
        json!([
            "api-test",
            "compatibility-test",
            "integration-test",
            "node-test"
        ])
    );

    let security = resolve_plan(
        &context(json!({
            "project_types": ["node"],
            "change_areas": ["script", "security"],
            "declared_impacts": ["security"],
            "risk": "high",
        })),
        &policies,
        &defaults(),
    )
    .expect("plan");
    assert_eq!(security["review_agent"], json!("security"));
    assert_eq!(security["review_model"], json!("Code-Ultra"));
    assert_eq!(security["review_task_timeout"], json!(10));
    assert_eq!(security["triage_required"], json!(false));
    assert_eq!(security["checks"], json!(["secret-scan", "shellcheck"]));
}

#[test]
fn code_reviews_preserve_the_full_llm_task_budget() {
    let plan = plan(&["source"], &[], "medium");
    assert_eq!(plan["review_agent"], json!("code"));
    assert_eq!(plan["review_model"], json!("Code-Pro"));
    assert_eq!(plan["review_task_timeout"], json!(5));
}

#[test]
fn disabled_review_agent_skips_ai_while_preserving_deterministic_ci() {
    let ai_agents = parse_ai_agent_config(
        r#"{"schema_version":1,"agents":{"triage":{"enabled":true,"model":"Code-Air"},"review":{"enabled":false,"model":"Code-Pro"},"writing":{"enabled":true,"model":"Pro"}}}"#,
    )
    .expect("disabled review config");
    let context = context(json!({
        "project_types": ["github-automation"],
        "change_areas": ["workflow"],
        "declared_impacts": [],
        "risk": "medium",
    }));
    let plan = resolve_plan(&context, &load(ai_agents), &defaults()).expect("plan");
    assert_eq!(plan["ci_required"], json!(true));
    assert_eq!(plan["review_required"], json!(false));
    assert_eq!(plan["review_agent"], json!("none"));
    assert_eq!(plan["review_model"], json!(""));
    assert_eq!(plan["triage_required"], json!(false));
}

#[test]
fn model_override_cannot_reopen_review_when_review_authority_is_disabled() {
    let ai_agents = parse_ai_agent_config(
        r#"{"schema_version":1,"agents":{"review":{"enabled":false,"model":"Audit-Pro","routes":{"architecture":{"model":"Audit-Ultra"}}},"writing":{"enabled":true,"model":"Editor-Air"}}}"#,
    )
    .expect("disabled review config");
    let context = context(json!({
        "project_types": ["github-automation", "node"],
        "change_areas": ["documentation", "source", "test"],
        "declared_impacts": ["compatibility"],
        "risk": "medium",
    }));
    let plan = resolve_plan(
        &context,
        &load(ai_agents),
        &PlanOptions {
            model_override: "Editor-Air".to_string(),
            ..defaults()
        },
    )
    .expect("plan");
    assert_eq!(plan["ci_required"], json!(true));
    assert_eq!(plan["review_required"], json!(false));
    assert_eq!(plan["review_agent"], json!("none"));
    assert_eq!(plan["review_model"], json!(""));
    assert_eq!(plan["review_rule"], json!(""));
    assert_eq!(plan["review_task_timeout"], json!(0));
    assert_eq!(plan["triage_required"], json!(false));
}

#[test]
fn explicit_overrides_keep_advisory_review_routing_semantics() {
    let context = context(json!({
        "project_types": ["node"],
        "change_areas": ["source", "release"],
        "declared_impacts": ["breaking"],
        "risk": "high",
    }));
    let plan = resolve_plan(
        &context,
        &load(active_ai_agents()),
        &PlanOptions {
            review_mode: "on".to_string(),
            effort_override: "low".to_string(),
            model_override: "Code-Air".to_string(),
            agent_override: "code".to_string(),
        },
    )
    .expect("plan");
    assert_eq!(plan["review_agent"], json!("code"));
    assert_eq!(plan["review_model"], json!("Code-Air"));
    assert_eq!(plan["review_task_timeout"], json!(5));
    assert_eq!(plan["triage_required"], json!(true));
}

#[test]
fn automatic_governance_disables_advisory_review_but_keeps_deterministic_ci() {
    let context = context(json!({
        "project_types": ["node"],
        "change_areas": ["source", "security"],
        "declared_impacts": ["security", "compatibility"],
        "risk": "high",
    }));
    let policies = load(active_ai_agents());
    let off = resolve_plan(
        &context,
        &policies,
        &PlanOptions {
            review_mode: "off".to_string(),
            ..defaults()
        },
    )
    .expect("plan");
    assert_eq!(off["ci_required"], json!(true));
    assert!(off["checks"]
        .as_array()
        .expect("checks")
        .contains(&json!("secret-scan")));
    assert_eq!(off["review_required"], json!(false));
    assert_eq!(off["review_agent"], json!("none"));
    assert_eq!(off["review_model"], json!(""));
    assert_eq!(off["review_rule"], json!(""));
    assert_eq!(off["review_task_timeout"], json!(0));
    assert_eq!(off["triage_required"], json!(false));

    let on = resolve_plan(
        &context,
        &policies,
        &PlanOptions {
            review_mode: "on".to_string(),
            ..defaults()
        },
    )
    .expect("plan");
    assert_eq!(on["ci_required"], json!(true));
    assert_eq!(on["review_required"], json!(true));
}

#[test]
fn large_pr_context_loads_from_a_fixed_local_file_without_argv_expansion() {
    let original = json!({
        "project_types": ["node"],
        "change_areas": ["source"],
        "declared_impacts": ["api"],
        "risk": "high",
        "changed_files": (0..22_000)
            .map(|index| format!("packages/item-{index}/src/file.ts"))
            .collect::<Vec<String>>(),
    })
    .to_string();
    assert!(original.len() > 131_072);

    let mut loaded_path = String::new();
    let loaded = read_context_argument("@pr-context-file", |path| {
        loaded_path = path.to_string();
        Ok(original.clone())
    })
    .expect("context file");
    assert!(!loaded_path.is_empty());
    assert_eq!(loaded, original);
    validate_context(&serde_json::from_str(&loaded).expect("context JSON")).expect("valid context");

    assert_eq!(
        read_context_argument("{\"project_types\":[]}", |_| Err("unused".to_string()))
            .expect("inline context"),
        "{\"project_types\":[]}"
    );
    assert!(
        read_context_argument("@../../untrusted", |_| Ok("unused".to_string()))
            .expect_err("unsupported reference")
            .contains("Unsupported PR context input reference")
    );
}

#[test]
fn cli_emits_the_plan_and_github_outputs() {
    let output_dir = std::env::temp_dir().join(format!(
        "aw-pr-plan-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos()
    ));
    std::fs::create_dir_all(&output_dir).expect("output dir");
    let github_output = output_dir.join("github-output.txt");
    let context = json!({
        "project_types": ["github-automation"],
        "change_areas": ["workflow"],
        "declared_impacts": [],
        "risk": "medium",
    })
    .to_string();

    let output = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .args([
            "resolve-pr-plan",
            &context,
            "inherit",
            "inherit",
            "auto",
            "auto",
            &policies_dir(),
        ])
        .env("AW_AI_AGENT_CONFIG", ACTIVE_AI_AGENTS)
        .env("GITHUB_OUTPUT", &github_output)
        .output()
        .expect("engine binary must run");
    assert!(
        output.status.success(),
        "resolve-pr-plan failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let plan: Value = serde_json::from_slice(&output.stdout).expect("plan JSON");
    assert_eq!(plan["review_agent"], json!("workflow"));
    assert_eq!(plan["triage_required"], json!(true));

    let lines = std::fs::read_to_string(&github_output).expect("github output");
    assert!(lines.contains("ci_required=true"));
    assert!(lines.contains("review_required=true"));
    assert!(lines.contains("triage_required=true"));
    assert!(lines.contains("triage_model=Code-Air"));
    let _ = std::fs::remove_file(std::env::temp_dir().join("pr-plan.base.json"));
    let _ = std::fs::remove_dir_all(&output_dir);
}
