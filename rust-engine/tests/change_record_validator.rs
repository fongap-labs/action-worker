use aw_engine::change_record_validator::{
    assert_chinese_body, assert_english_title, is_github_dependabot, parse_title,
    validate_change_title,
};

#[test]
fn title_parser_extracts_release_classification_without_editorial_checks() {
    let title = parse_title("feat(engine)!: 🚀 支持原生运行时").expect("title");
    assert_eq!(title.change_type, "feat");
    assert_eq!(title.scope, "engine");
    assert!(title.is_breaking);
    assert_eq!(title.summary, "🚀 支持原生运行时");
    assert!(parse_title("docs(engine): update guide").is_ok());
    assert!(parse_title("无类型标题").is_err());
}

#[test]
fn new_titles_reject_han_characters_while_history_stays_parseable() {
    assert!(assert_english_title("fix(ci): retry CI").is_ok());
    assert!(assert_english_title("chore: sync docs").is_ok());
    for title in [
        "fix: 修复 CI",
        "chore(ci): 收敛主干治理入口",
        "feat: add 中文",
    ] {
        assert!(assert_english_title(title).is_err(), "{title}");
    }
    // Historical release classification keeps parsing existing Chinese titles.
    assert!(parse_title("fix: 修复 CI").is_ok());
}

#[test]
fn change_titles_use_only_the_shared_types_and_bodies_contain_chinese() {
    let allowed = vec!["feat".to_string(), "fix".to_string(), "chore".to_string()];
    for title in [
        "feat(ui): add export",
        "fix: handle empty input",
        "chore(ci): update checks",
    ] {
        assert!(validate_change_title(title, &allowed).is_ok(), "{title}");
    }
    for title in ["docs: update guide", "test: add coverage", "feat: 新增功能"] {
        assert!(validate_change_title(title, &allowed).is_err(), "{title}");
    }
    assert!(assert_chinese_body("修复路径处理，并验证相关测试通过。", "PR body").is_ok());
    assert!(assert_chinese_body("Fix path handling.", "PR body").is_err());
    assert!(assert_chinese_body(" ", "Commit body").is_err());
    assert!(is_github_dependabot("dependabot[bot]", "Bot"));
    assert!(!is_github_dependabot("dependabot[bot]", "User"));
    assert!(!is_github_dependabot("other[bot]", "Bot"));
    assert!(!is_github_dependabot("dependabot", "Bot"));
}
