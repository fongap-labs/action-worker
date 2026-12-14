use std::collections::BTreeSet;

use serde_json::Value;

use aw_engine::engineering_gate::{
    diff_header_path, documentation_language_violations, engineering_line_violation,
    locale_route, markdown_link_violations, validate_localization_values,
};

fn expand(value: &str) -> String {
    value
        .replace("{{COMMENT}}", &["\u{4e2d}", "\u{6587}", "\u{6ce8}", "\u{91ca}"].concat())
        .replace("{{WORD}}", &["\u{4e2d}", "\u{6587}"].concat())
        .replace("{{DESC}}", &["\u{4e2d}", "\u{6587}", "\u{8bf4}", "\u{660e}"].concat())
        .replace("{{NAME}}", &["\u{81ea}", "\u{52a8}", " \u{b7} CI ", "\u{9a8c}", "\u{8bc1}"].concat())
        .replace("{{WFNAME}}", &["\u{81ea}", "\u{52a8}", " \u{b7} ", "\u{603b}", "\u{63a7}", "\u{8c03}", "\u{5ea6}"].concat())
        .replace("{{TITLE}}", &["\u{4e2d}", "\u{6587}", "\u{6807}", "\u{9898}"].concat())
        .replace("{{VALUE}}", &["\u{4e2d}", "\u{6587}", "\u{503c}"].concat())
        .replace("{{KEY}}", &["\u{4e2d}", "\u{6587}", "\u{952e}"].concat())
        .replace("{{UI}}", &["\u{4e2d}", "\u{6587}", "\u{7528}", "\u{6237}", "\u{53ef}", "\u{89c1}"].concat())
        .replace("{{BODY}}", &["\u{8fd9}", "\u{662f}", "\u{4e2d}", "\u{6587}", "\u{6b63}", "\u{6587}", "\u{3002}"].concat())
        .replace("{{ENTRY}}", &["\u{4fee}", "\u{590d}", "\u{ff1a}", "\u{4e2d}", "\u{6587}", "\u{6761}", "\u{76ee}", "\u{3002}"].concat())
        .replace("{{PRFIX}}", &["\u{81ea}", "\u{52a8}", " \u{b7} PR ", "\u{5206}", "\u{53d1}"].concat())
        .replace("{{LONGCN}}", &[
            "\u{8fd9}", "\u{662f}", "\u{4e00}", "\u{6bb5}", "\u{8db3}", "\u{591f}", "\u{957f}",
            "\u{7684}", "\u{4e2d}", "\u{6587}", "\u{5de5}", "\u{7a0b}", "\u{6280}", "\u{672f}",
            "\u{8bf4}", "\u{660e}", "\u{6587}", "\u{5b57}", "\u{7528}", "\u{4e8e}", "\u{89e6}",
            "\u{53d1}", "\u{8bed}", "\u{8a00}", "\u{68c0}", "\u{6d4b}", "\u{903b}", "\u{8f91}",
            "\u{786e}", "\u{4fdd}", "\u{89c4}", "\u{5219}", "\u{751f}", "\u{6548}", "\u{3002}",
        ].concat())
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
                assert_eq!(route.canonical_path, fields["canonicalPath"].as_str().expect("canonicalPath"));
                assert_eq!(route.extension, fields["extension"].as_str().expect("extension"));
                assert_eq!(route.identity, fields["identity"].as_str().expect("identity"));
                assert_eq!(route.locale, fields["locale"].as_str().expect("locale"));
            }
            (actual, expected) => panic!("route mismatch for {path}: {actual:?} vs {expected:?}"),
        }
    }

    let tracked: BTreeSet<String> = ["docs/README.md", "docs/guide.md", "src/main.ts"]
        .into_iter()
        .map(str::to_string)
        .collect();
    for case in corpus["links"].as_array().expect("links") {
        let path = case["path"].as_str().expect("path");
        let content = case["content"].as_str().expect("content");
        let expected: Vec<String> = case["violations"]
            .as_array()
            .expect("violations")
            .iter()
            .map(|item| item.as_str().expect("violation").to_string())
            .collect();
        let actual = markdown_link_violations(path, &expand(content), &tracked);
        assert_eq!(actual, expected, "link: {path} / {content}");
    }

    for case in corpus["locales"].as_array().expect("locales") {
        let path = case["path"].as_str().expect("path");
        let content = case["content"].as_str().expect("content");
        let fields = case["route"].as_object().expect("route");
        let route = aw_engine::engineering_gate::LocaleRoute {
            canonical_path: fields["canonicalPath"].as_str().expect("canonicalPath").to_string(),
            extension: fields["extension"].as_str().expect("extension").to_string(),
            identity: fields["identity"].as_str().expect("identity").to_string(),
            locale: fields["locale"].as_str().expect("locale").to_string(),
        };
        let expected: Vec<String> = case["violations"]
            .as_array()
            .expect("violations")
            .iter()
            .map(|item| item.as_str().expect("violation").to_string())
            .collect();
        let actual = validate_localization_values(path, &expand(content), &route);
        assert_eq!(actual, expected, "locale: {path} / {content}");
    }
}
