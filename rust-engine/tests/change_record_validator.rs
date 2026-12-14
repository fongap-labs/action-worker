use aw_engine::change_record_validator::parse_title;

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
