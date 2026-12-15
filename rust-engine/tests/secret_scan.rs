use std::path::{Path, PathBuf};
use std::process::Command;

const BASE: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

struct Fixture {
    root: PathBuf,
}

impl Fixture {
    fn new(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "aw-secret-scan-cli-{}-{name}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        Self { root }
    }

    fn baseline(&self) -> PathBuf {
        let path = self.root.join("baselines.json");
        std::fs::write(&path, r#"{"schema_version":1,"baselines":[]}"#).unwrap();
        path
    }

    fn fake_gitleaks(&self, findings: &str, exit: i32) -> PathBuf {
        let path = self.root.join("gitleaks.mjs");
        let source = format!(
            "import {{ writeFileSync }} from \"node:fs\";\n\
             const args = process.argv.slice(2);\n\
             if (args[0] !== \"git\" || args.includes(\"--source\") || !args[1] || args[1].startsWith(\"--\") || !args.includes(\"--log-opts\")) process.exit(78);\n\
             const out = args[args.indexOf(\"--report-path\") + 1];\n\
             writeFileSync(out, {findings:?});\n\
             process.exit({exit});\n"
        );
        std::fs::write(&path, source).unwrap();
        path
    }

    fn run(&self, bin: &Path, mode: &str, private: &str, base: &str) -> (Option<i32>, String) {
        let output = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
            .arg("central-secret-scan")
            .arg(&self.root)
            .arg(base)
            .arg(HEAD)
            .arg("")
            .arg(self.baseline())
            .env("GITLEAKS_BIN", bin)
            .env("RUNNER_TEMP", &self.root)
            .env("AW_GITLEAKS_MODE", mode)
            .env("TARGET_PRIVATE", private)
            .output()
            .unwrap();
        (
            output.status.code(),
            format!(
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            ),
        )
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

#[test]
fn no_findings_pass_in_both_modes() {
    let fixture = Fixture::new("clean");
    let bin = fixture.fake_gitleaks("[]", 0);
    for mode in ["warn", "enforce"] {
        let (status, output) = fixture.run(&bin, mode, "false", BASE);
        assert_eq!(status, Some(0), "{output}");
        assert!(output.contains("no findings"), "{output}");
    }
}

#[test]
fn warn_mode_reports_findings_and_keeps_the_build_green() {
    let fixture = Fixture::new("warn");
    let findings = r#"[{"RuleID":"generic-api-key","File":"src/config.ts","StartLine":7},{"RuleID":"generic-api-key","File":"src/config.ts","StartLine":7},{"RuleID":"jwt","File":"a","StartLine":1}]"#;
    let bin = fixture.fake_gitleaks(findings, 0);
    let (status, output) = fixture.run(&bin, "warn", "false", BASE);
    assert_eq!(status, Some(0), "{output}");
    assert!(output.contains("3 finding(s)"), "{output}");
    assert!(output.contains("generic-api-key x2, jwt x1"), "{output}");
}

#[test]
fn enforce_mode_fails_on_findings_and_respects_privacy() {
    let fixture = Fixture::new("enforce");
    let bin = fixture.fake_gitleaks(
        r#"[{"RuleID":"generic-api-key","File":"src/config.ts","StartLine":7,"Secret":"REDACTED"}]"#,
        0,
    );
    let (status, output) = fixture.run(&bin, "enforce", "true", BASE);
    assert_eq!(status, Some(1), "{output}");
    assert!(!output.contains("src/config.ts"), "{output}");
    let (status, output) = fixture.run(&bin, "enforce", "false", BASE);
    assert_eq!(status, Some(1), "{output}");
    assert!(output.contains("file=src/config.ts,line=7"), "{output}");
    assert!(!output.contains("REDACTED"), "{output}");
}

#[test]
fn an_unrunnable_scan_warns_or_fails_by_mode() {
    let fixture = Fixture::new("broken");
    let bin = fixture.fake_gitleaks("[]", 3);
    let (status, output) = fixture.run(&bin, "warn", "false", BASE);
    assert_eq!(status, Some(0), "{output}");
    assert!(output.contains("could not run and was skipped"), "{output}");
    let (status, _) = fixture.run(&bin, "enforce", "false", BASE);
    assert_eq!(status, Some(1));
}

#[test]
fn bad_arguments_and_modes_are_refused() {
    let fixture = Fixture::new("arguments");
    let bin = fixture.fake_gitleaks("[]", 0);
    assert_eq!(fixture.run(&bin, "maybe", "false", BASE).0, Some(64));
    assert_eq!(fixture.run(&bin, "enforce", "false", "abc").0, Some(64));
}
