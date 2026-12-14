use serde_json::Value;

use aw_engine::engineering_gate::{
    diff_header_path, documentation_language_violations, engineering_line_violation, locale_route,
};

fn expand(value: &str) -> String {
    value
        .replace("{{COMMENT}}", &format!("{}{}", '\u{4e2d}', "\u{6587}\u{6ce8}\u{91ca}"))
        .replace("{{WORD}}", &format!("{}{}", '\u{4e2d}', '\u{6587}'))
        .replace("{{DESC}}", &format!("{}{}{}", '\u{4e2d}', '\u{6587}', "\u{8bf4}\u{660e}"))
        .replace("{{NAME}}", &format!("{}{} \u{b7} CI {}{}", '\u{81ea}', '\u{52a8}', '\u{9a8c}', '\u{8bc1}'))
        .replace("{{WFNAME}}", &format!("{}{} \u{b7} {}{}{}{}", '\u{81ea}', '\u{52a8}', '\u{603b}', '\u{63a7}', '\u{8c03}', '\u{5ea6}'))
        .replace("{{TITLE}}", &format!("{}{}{}", '\u{4e2d}', '\u{6587}', "\u{6807}\u{9898}"))
        .replace("{{VALUE}}", &format!("{}{}{}", '\u{4e2d}', '\u{6587}', "\u{503c}"))
        .replace("{{KEY}}", &format!("{}{}{}", '\u{4e2d}', '\u{6587}', "\u{952e}"))
        .replace("{{UI}}", &format!("{}{}{}{}", '\u{4e2d}', '\u{6587}', "\u{7528}\u{6237}", "\u{53ef}\u{89c1}"))
        .replace("{{BODY}}", &format!("{}{}{}{}", "\u{8fd9}\u{662f}", '\u{4e2d}', '\u{6587}', "\u{6b63}\u{6587}\u{3002}"))
        .replace("{{ENTRY}}", &format!("{}{}{}{}", "\u{4fee}\u{590d}", "\u{ff1a}", '\u{4e2d}', "\u{6587}\u{6761}\u{76ee}\u{3002}"))
        .replace("{{PRFIX}}", &format!("{}{} \u{b7} PR {}{}", '\u{81ea}', '\u{52a8}', '\u{5206}', '\u{53d1}'))
}

#[test]
fn engineering_gate_matches_recorded_typescript_outputs() {
    let raw = include_str!("../corpus/engineering-gate.json");
    let corpus: Value = serde_json::from_str(raw).expect("corpus must be valid JSON");

    for case in corpus["lines"].as_array().expect("lines") {
        let path = case["path"].as_str().expect("path");
        let line = case["line"].as_str().expect("line");
        let comments = case["comments"].as_str().expect("comments");
        let expected = case["violation"].as_str().map(str::to_string);
        let actual = engineering_line_violation(path, &expand(line), &expand(comments)).map(str::to_string);
        assert_eq!(actual, expected, "line: {path} / {line}");
    }

    for case in corpus["docs"].as_array().expect("docs") {
        let path = case["path"].as_str().expect("path");
        let content = case["content"].as_str().expect("content");
        let expected: Vec<String> = case["violations"]
            .as_array()
            .expect("violations")
            .iter()
            .map(|item| item.as_str().expect("violation").to_string())
            .collect();
        let actual = documentation_language_violations(path, &expand(content));
        assert_eq!(actual, expected, "doc: {path}");
    }

    for case in corpus["headers"].as_array().expect("headers") {
        let header = case["header"].as_str().expect("header");
        let expected = case["path"].as_str().map(str::to_string);
        let actual = diff_header_path(header);
        assert_eq!(actual, expected, "header: {header}");
    }

    for case in corpus["routes"].as_array().expect("routes") {
        let path = case["path"].as_str().expect("path");
        let expected = case["route"].as_object();
        let actual = locale_route(path);
        match (actual, expected) {
            (None, None) => {}
            (Some(route), Some(fields)) => {
                assert_eq!(
                    route.canonical_path,
                    fields["canonicalPath"].as_str().expect("canonicalPath")
                );
                assert_eq!(route.extension, fields["extension"].as_str().expect("extension"));
                assert_eq!(route.identity, fields["identity"].as_str().expect("identity"));
                assert_eq!(route.locale, fields["locale"].as_str().expect("locale"));
            }
            (actual, expected) => panic!("route mismatch for {path}: {actual:?} vs {expected:?}"),
        }
    }
}
