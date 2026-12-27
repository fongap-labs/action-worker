use aw_engine::ci_context::{change_area_for_path, project_type_for_path, resolve_central_ci_plan};
use serde_json::json;

fn context(files: Vec<&str>, areas: Vec<&str>, risk: &str) -> serde_json::Value {
    json!({
        "changed_files": files,
        "change_areas": areas,
        "declared_impacts": [],
        "risk": risk,
    })
}

#[test]
fn documentation_only_changes_use_the_fast_tier() {
    let plan = resolve_central_ci_plan(
        &context(vec!["README.md"], vec!["documentation"], "low"),
        true,
        false,
    )
    .expect("plan");
    assert_eq!(plan["tier"], "fast");
    assert_eq!(plan["full_ci_required"], false);
    assert_eq!(plan["run_linux"], false);
    assert_eq!(plan["run_windows"], false);
    assert_eq!(plan["reason"], "documentation-or-static-assets-only");
    let engine_status = resolve_central_ci_plan(
        &context(
            vec!["README.md", "docs/assets/engine-status.svg"],
            vec!["documentation", "static-assets"],
            "low",
        ),
        true,
        false,
    )
    .expect("engine status fast plan");
    assert_eq!(engine_status["tier"], "fast");
    assert_eq!(engine_status["run_linux"], false);
    assert_eq!(engine_status["run_windows"], false);
    let architecture = resolve_central_ci_plan(
        &context(
            vec!["README.md", "docs/assets/architecture.svg"],
            vec!["documentation", "static-assets"],
            "low",
        ),
        true,
        false,
    )
    .expect("architecture SVG fast plan");
    assert_eq!(architecture["tier"], "fast");
    assert_eq!(architecture["run_linux"], false);
    assert_eq!(architecture["run_windows"], false);
}

#[test]
fn source_changes_and_forced_validation_require_full_ci() {
    let source = resolve_central_ci_plan(
        &context(
            vec!["README.md", "src/index.ts"],
            vec!["documentation", "source"],
            "medium",
        ),
        true,
        false,
    )
    .expect("plan");
    assert_eq!(source["tier"], "full");
    assert_eq!(source["run_windows"], true);

    let forced = resolve_central_ci_plan(
        &context(vec!["README.md"], vec!["documentation"], "low"),
        false,
        true,
    )
    .expect("plan");
    assert_eq!(forced["reason"], "forced-full-validation");
    assert_eq!(forced["run_windows"], false);
}

#[test]
fn path_classification_matches_the_central_rules() {
    let prefixes = vec![".github/workflows/".to_string()];
    assert_eq!(
        change_area_for_path(".github/workflows/ci.yml", &prefixes, "CHANGELOG.md"),
        "workflow"
    );
    assert_eq!(
        change_area_for_path("scripts/build.ts", &prefixes, "CHANGELOG.md"),
        "script"
    );
    assert_eq!(
        change_area_for_path("assets/logo.png", &prefixes, "CHANGELOG.md"),
        "static-assets"
    );
    assert_eq!(
        change_area_for_path("docs/ARCHITECTURE.md", &prefixes, "CHANGELOG.md"),
        "documentation"
    );
    assert_eq!(
        change_area_for_path("docs/assets/engine-status.svg", &prefixes, "CHANGELOG.md"),
        "static-assets"
    );
    assert_eq!(
        change_area_for_path("docs/assets/architecture.svg", &prefixes, "CHANGELOG.md"),
        "static-assets"
    );
    assert_eq!(
        change_area_for_path("src/architecture.svg", &prefixes, "CHANGELOG.md"),
        "source"
    );
    assert_eq!(
        change_area_for_path("docs/assets/unreviewed.svg", &prefixes, "CHANGELOG.md"),
        "source"
    );
    assert_eq!(
        project_type_for_path("crates/core/src/lib.rs"),
        Some("rust")
    );
    assert_eq!(project_type_for_path("package.json"), Some("node"));
    assert_eq!(project_type_for_path("README.md"), None);
}
