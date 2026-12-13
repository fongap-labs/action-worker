use aw_engine::artifact_manifest::{artifact_manifest, verify_artifact};

const CARGO: &str = "[package]\nname = \"aw-engine\"\nversion = \"0.1.0\"\n";

#[test]
fn artifact_manifest_pins_identity_and_digest() {
    let bytes = b"binary fixture";
    let manifest = artifact_manifest(CARGO, "aw-engine.exe", "x86_64-pc-windows-msvc", bytes)
        .expect("manifest must be created");
    assert_eq!(manifest["schema_version"], 1);
    assert_eq!(manifest["name"], "aw-engine");
    assert_eq!(manifest["version"], "0.1.0");
    assert_eq!(manifest["target"], "x86_64-pc-windows-msvc");
    assert_eq!(manifest["binary"], "aw-engine.exe");
    assert_eq!(manifest["bytes"], bytes.len() as u64);
    let sha = manifest["sha256"].as_str().expect("digest must be text");
    assert_eq!(sha.len(), 64);
    assert!(sha.bytes().all(|byte| byte.is_ascii_hexdigit()));
}

#[test]
fn verify_artifact_accepts_the_matching_binary() {
    let bytes = b"binary fixture";
    let manifest = artifact_manifest(CARGO, "aw-engine", "target", bytes).expect("manifest");
    assert!(verify_artifact(bytes, &manifest, "aw-engine").is_ok());
    assert!(verify_artifact(b"tampered", &manifest, "aw-engine").is_err());
    assert!(verify_artifact(bytes, &manifest, "other-engine").is_err());
}

#[test]
fn artifact_manifest_rejects_invalid_identity() {
    assert!(
        artifact_manifest("[package]\nversion = \"1\"\n", "aw-engine", "target", b"x").is_err()
    );
    assert!(artifact_manifest(CARGO, "aw-engine", "target", b"").is_err());
}
