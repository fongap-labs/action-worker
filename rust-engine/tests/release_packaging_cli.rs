use serde_json::{json, Value};
use std::{fs, path::Path, process::Command, time::{SystemTime, UNIX_EPOCH}};

#[test]
fn cli_binds_release_packaging_from_the_source_manifest_and_version() {
    let unique = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let directory = std::env::temp_dir().join(format!("aw-release packaging-{unique}"));
    fs::create_dir(&directory).unwrap();
    let manifest = directory.join("release manifest.json");
    let contract = Path::new(env!("CARGO_MANIFEST_DIR")).join("../contracts/release-build.json");
    let mut source = json!({
        "schema_version":1,"artifact_name":"delta-release","target_repository":"fongap-labs/delta",
        "release_key":"delta","release_name":"Delta","release_notes":"","license_expression":"MIT",
        "node_version_file":".node-version","python_version_file":"","sbom_asset":"delta-sbom.cdx.json",
        "builds":[{"id":"windows-x64","runner_profile":"windows-build","target":"x86_64-pc-windows-msvc",
          "script":"apps/desktop/scripts/build-delta-release.ps1","acceptance_script":"apps/desktop/scripts/verify-delta-release.mjs",
          "setup_rust":true,"build_tools":["pnpm"],"packaging":{"type":"portable","product":"Delta","platform":"windows","arch":"x64","format":"zip","versioned_archive":true},
          "assets":["Delta-win-x64.zip"],"attest_asset":"Delta-win-x64.zip"}]
    });
    let invoke = |source: &Value, build: &str, version: &str| {
        fs::write(&manifest, serde_json::to_string(source).unwrap()).unwrap();
        Command::new(env!("CARGO_BIN_EXE_aw-engine"))
            .arg("resolve-release-packaging").arg(&manifest).args([build, version]).arg(&contract)
            .output().unwrap()
    };
    let result = invoke(&source, "windows-x64", "0.0.0-beta.1");
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    let output: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(output["packaging"]["archive_name"], "Delta-desktop-0.0.0-beta.1-win64.zip");
    assert!(output["environment"].as_array().unwrap().iter().any(|line| line == "AW_PACKAGE_ARCHIVE=Delta-desktop-0.0.0-beta.1-win64.zip"));
    assert_eq!(output["environment"].as_array().unwrap().len(), 6);
    assert_eq!(invoke(&source, "unknown", "0.0.0-beta.1").status.code(), Some(65));
    assert_eq!(invoke(&source, "windows-x64", "bad").status.code(), Some(64));
    source["builds"][0]["packaging"]["archive_name"] = json!("Delta-win-x64.zip");
    assert_eq!(invoke(&source, "windows-x64", "0.0.0-beta.1").status.code(), Some(65));
    source["builds"][0]["packaging"].as_object_mut().unwrap().remove("archive_name");
    source["builds"][0]["packaging"].as_object_mut().unwrap().remove("versioned_archive");
    let legacy = invoke(&source, "windows-x64", "0.0.0-beta.1");
    assert!(legacy.status.success());
    let legacy: Value = serde_json::from_slice(&legacy.stdout).unwrap();
    assert!(legacy["environment"].as_array().unwrap().iter().any(|line| line == "AW_PACKAGE_ARCHIVE=Delta-win-x64.zip"));
    fs::remove_dir_all(directory).unwrap();
}
