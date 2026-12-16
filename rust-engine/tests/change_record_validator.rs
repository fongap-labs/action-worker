use aw_engine::change_record_validator::{assert_english_title, parse_title};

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
