use aw_engine::change_record_validator::{
    added_unreleased_entries, contains_han, parse_title, validate_commit_message, validate_pr_body,
};

#[test]
fn conventional_titles_are_parsed_with_breaking_marker() {
    let title = parse_title("feat(engine)!: add native runtime").expect("title");
    assert_eq!(title.change_type, "feat");
    assert_eq!(title.scope, "engine");
    assert!(title.is_breaking);
    assert_eq!(title.summary, "add native runtime");
    assert!(parse_title("docs(engine): update guide").is_err());
    assert!(parse_title("feat(engine): 中文摘要").is_err());
}

#[test]
fn commit_message_requires_blank_line_and_chinese_body() {
    assert!(validate_commit_message("fix(ci): correct boundary\n\n修正边界判定。").is_ok());
    assert!(validate_commit_message("fix(ci): correct boundary\n修正边界判定。").is_err());
    assert!(validate_commit_message("fix(ci): correct boundary\n\nenglish only").is_err());
}

#[test]
fn pr_body_requires_chinese_prose_without_unclosed_fence() {
    assert!(validate_pr_body("## 说明\n\n实现变更，附带 `code` 与 https://example.com。").is_ok());
    assert!(validate_pr_body("English only").is_err());
    assert!(validate_pr_body("## 说明\n\n```\nunclosed").is_err());
}

#[test]
fn changelog_only_allows_new_unreleased_entries() {
    let base = "# 更新日志\n\n## [Unreleased]\n\n- 修复: 旧条目。\n\n## [1.0.0]\n\n- 已发布。\n";
    let head = "# 更新日志\n\n## [Unreleased]\n\n- 修复: 旧条目。\n- 维护: 新条目。\n\n## [1.0.0]\n\n- 已发布。\n";
    assert_eq!(
        added_unreleased_entries(base, head).expect("entries"),
        vec!["- 维护: 新条目。"]
    );
    let changed = head.replace("- 已发布。", "- 篡改。");
    assert!(added_unreleased_entries(base, &changed).is_err());
    assert!(contains_han("中文"));
    assert!(!contains_han("english"));
}
