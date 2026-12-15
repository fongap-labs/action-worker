//! Product discovery through the GitHub contents API.
//!
//! A repository keeps its manifests either in `.github/` (one root product) or
//! declares each product in its own directory under `projects/`. The two
//! layouts never mix.

use std::collections::{BTreeMap, BTreeSet};

use base64::Engine;
use serde_json::Value;

use crate::github::GithubRead;
use crate::policy::{PolicyError, PolicyResult};

pub const PRODUCTS_DIRECTORY: &str = "projects";
pub const ROOT_MANIFEST_DIRECTORY: &str = ".github";
pub const PRODUCT_FILE_NAMES: [&str; 5] = [
    "release.manifest.json",
    "deploy.json",
    "follows.json",
    "deploy.secrets.required",
    "deploy.secrets.allowed",
];
pub const PRODUCT_MARKER_FILE_NAMES: [&str; 3] =
    ["release.manifest.json", "deploy.json", "follows.json"];
pub const MAX_PRODUCT_FILE_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredProduct {
    pub name: String,
    pub directory: String,
    pub root: String,
    pub release_key: String,
    pub files: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProductDiscovery {
    pub layout: String,
    pub products: Vec<DiscoveredProduct>,
}

pub fn is_product_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

pub fn is_repository_relative_path(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with('/')
        && !value.contains("..")
        && value.split('/').all(|segment| {
            !segment.is_empty()
                && segment != "."
                && segment
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        })
}

pub fn parse_product_root(value: Option<&Value>, layout: &str) -> PolicyResult<String> {
    if value.is_none() && layout == "root" {
        return Ok(String::new());
    }
    let text = value.and_then(Value::as_str).unwrap_or("");
    let valid = value.is_some_and(Value::is_string)
        && (text.is_empty() && layout == "root" || is_repository_relative_path(text));
    if !valid {
        return Err(PolicyError::new(
            if layout == "root" {
                "Release manifest root must be empty or a relative repository path without '..'."
            } else {
                "Product release manifest must declare root as a relative repository path without '..'."
            },
            65,
        ));
    }
    Ok(text.to_string())
}

fn encode_segment(value: &str) -> String {
    let mut output = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            output.push(byte as char);
        } else {
            output.push_str(&format!("%{byte:02X}"));
        }
    }
    output
}

fn contents_path(repository: &str, path: &str, sha: &str) -> String {
    let encoded = path
        .split('/')
        .map(encode_segment)
        .collect::<Vec<String>>()
        .join("/");
    format!("repos/{repository}/contents/{encoded}?ref={sha}")
}

fn decode_content(value: &Value) -> PolicyResult<String> {
    let encoding = value.get("encoding").and_then(Value::as_str).unwrap_or("");
    let content = value.get("content").and_then(Value::as_str).unwrap_or("");
    if encoding != "base64" || content.is_empty() {
        return Err(PolicyError::new(
            "GitHub contents response is invalid.",
            65,
        ));
    }
    let compact: String = content
        .chars()
        .filter(|character| !character.is_whitespace())
        .collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .map_err(|_| PolicyError::new("GitHub contents response is invalid.", 65))?;
    String::from_utf8(bytes)
        .map_err(|_| PolicyError::new("GitHub contents response is invalid.", 65))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ContentEntry {
    name: String,
    kind: String,
    size: u64,
}

fn parse_content_entry(value: &Value) -> PolicyResult<ContentEntry> {
    let name = value.get("name").and_then(Value::as_str);
    let kind = value.get("type").and_then(Value::as_str);
    let size = value.get("size").and_then(Value::as_u64);
    match (name, kind, size) {
        (Some(name), Some(kind), Some(size)) => Ok(ContentEntry {
            name: name.to_string(),
            kind: kind.to_string(),
            size,
        }),
        _ => Err(PolicyError::new(
            "GitHub directory listing is invalid.",
            65,
        )),
    }
}

fn list_directory(
    reader: &dyn GithubRead,
    repository: &str,
    directory: &str,
    sha: &str,
) -> PolicyResult<Vec<ContentEntry>> {
    let response = match reader.get(&contents_path(repository, directory, sha)) {
        Ok(response) => response,
        Err(error) if error.is_missing() => return Ok(Vec::new()),
        Err(error) => return Err(PolicyError::new(error.message, 65)),
    };
    let rows = response.as_array().ok_or_else(|| {
        PolicyError::new(
            format!("Expected a directory but GitHub returned a file: {directory}."),
            65,
        )
    })?;
    rows.iter().map(parse_content_entry).collect()
}

fn file_sizes(entries: &[ContentEntry]) -> BTreeMap<String, u64> {
    entries
        .iter()
        .filter(|entry| entry.kind == "file")
        .map(|entry| (entry.name.clone(), entry.size))
        .collect()
}

fn read_product_file(
    reader: &dyn GithubRead,
    repository: &str,
    path: &str,
    sha: &str,
    size: u64,
) -> PolicyResult<String> {
    if size > MAX_PRODUCT_FILE_BYTES as u64 {
        return Err(PolicyError::new(
            format!("Product file is larger than 64 KiB: {path}."),
            65,
        ));
    }
    let response = reader
        .get(&contents_path(repository, path, sha))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let text = decode_content(&response)?;
    if text.len() > MAX_PRODUCT_FILE_BYTES {
        return Err(PolicyError::new(
            format!("Product file is larger than 64 KiB: {path}."),
            65,
        ));
    }
    Ok(text)
}

fn read_product(
    reader: &dyn GithubRead,
    repository: &str,
    sha: &str,
    name: &str,
    directory: &str,
    layout: &str,
    sizes: &BTreeMap<String, u64>,
) -> PolicyResult<DiscoveredProduct> {
    let mut files = BTreeMap::new();
    for file_name in PRODUCT_FILE_NAMES {
        if let Some(size) = sizes.get(file_name) {
            files.insert(
                file_name.to_string(),
                read_product_file(
                    reader,
                    repository,
                    &format!("{directory}/{file_name}"),
                    sha,
                    *size,
                )?,
            );
        }
    }
    let Some(release_text) = files.get("release.manifest.json") else {
        return Ok(DiscoveredProduct {
            name: name.to_string(),
            directory: directory.to_string(),
            root: String::new(),
            release_key: String::new(),
            files,
        });
    };
    let manifest: Value = serde_json::from_str(release_text).map_err(|_| {
        PolicyError::new(
            format!("Release manifest must be valid JSON: {directory}/release.manifest.json."),
            65,
        )
    })?;
    if !manifest.is_object() {
        return Err(PolicyError::new(
            format!("Release manifest must be a JSON object: {directory}/release.manifest.json."),
            65,
        ));
    }
    Ok(DiscoveredProduct {
        name: name.to_string(),
        directory: directory.to_string(),
        root: parse_product_root(manifest.get("root"), layout)?,
        release_key: manifest
            .get("release_key")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        files,
    })
}

fn assert_unique_release_keys(products: &[DiscoveredProduct]) -> PolicyResult<()> {
    let mut owners: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for product in products {
        if !product.release_key.is_empty() {
            owners
                .entry(product.release_key.clone())
                .or_default()
                .push(product.directory.clone());
        }
    }
    let duplicates: Vec<String> = owners
        .iter()
        .filter(|(_, directories)| directories.len() > 1)
        .map(|(key, directories)| format!("{key} ({})", directories.join(", ")))
        .collect();
    if !duplicates.is_empty() {
        return Err(PolicyError::new(
            format!(
                "Release key is declared by more than one product: {}.",
                duplicates.join("; ")
            ),
            65,
        ));
    }
    Ok(())
}

pub fn discover_products(
    reader: &dyn GithubRead,
    repository: &str,
    sha: &str,
) -> PolicyResult<ProductDiscovery> {
    if !crate::is_repository_name(repository) || !crate::is_full_sha(sha) {
        return Err(PolicyError::new(
            "Product discovery source identity is invalid.",
            64,
        ));
    }
    let mut products = Vec::new();
    for entry in list_directory(reader, repository, PRODUCTS_DIRECTORY, sha)? {
        if entry.kind != "dir" {
            continue;
        }
        let directory = format!("{PRODUCTS_DIRECTORY}/{}", entry.name);
        let sizes = file_sizes(&list_directory(reader, repository, &directory, sha)?);
        if !PRODUCT_MARKER_FILE_NAMES
            .iter()
            .any(|file_name| sizes.contains_key(*file_name))
        {
            continue;
        }
        if !is_product_name(&entry.name) {
            return Err(PolicyError::new(
                format!(
                    "Product directory name is invalid: {directory}. Use 1 to 64 letters, digits, '.', '_' or '-', starting with a letter or digit."
                ),
                65,
            ));
        }
        products.push(read_product(
            reader,
            repository,
            sha,
            &entry.name,
            &directory,
            "projects",
            &sizes,
        )?);
    }
    let root_sizes = file_sizes(&list_directory(
        reader,
        repository,
        ROOT_MANIFEST_DIRECTORY,
        sha,
    )?);
    let has_root_manifest = PRODUCT_MARKER_FILE_NAMES
        .iter()
        .any(|file_name| root_sizes.contains_key(*file_name));
    if !products.is_empty() {
        if has_root_manifest {
            return Err(PolicyError::new(
                format!(
                    "Repository has root manifests in {ROOT_MANIFEST_DIRECTORY}/ and products under {PRODUCTS_DIRECTORY}/. Keep only one layout."
                ),
                65,
            ));
        }
        assert_unique_release_keys(&products)?;
        return Ok(ProductDiscovery {
            layout: "projects".to_string(),
            products,
        });
    }
    if !has_root_manifest {
        return Ok(ProductDiscovery {
            layout: "root".to_string(),
            products: Vec::new(),
        });
    }
    let root_product = read_product(
        reader,
        repository,
        sha,
        "",
        ROOT_MANIFEST_DIRECTORY,
        "root",
        &root_sizes,
    )?;
    Ok(ProductDiscovery {
        layout: "root".to_string(),
        products: vec![root_product],
    })
}

pub fn select_product(
    products: &[DiscoveredProduct],
    requested: &str,
) -> PolicyResult<DiscoveredProduct> {
    let Some(first) = products.first() else {
        return Err(PolicyError::new(
            "No product manifest was found in the source repository.",
            65,
        ));
    };
    if products.iter().all(|product| product.name.is_empty()) {
        if !requested.is_empty() {
            return Err(PolicyError::new(
                "The source repository has a single root manifest and no named products. Leave product empty.",
                64,
            ));
        }
        return Ok(first.clone());
    }
    let names: Vec<&str> = products.iter().map(|product| product.name.as_str()).collect();
    if requested.is_empty() {
        if products.len() == 1 {
            return Ok(first.clone());
        }
        return Err(PolicyError::new(
            format!(
                "Product is required because the source repository has several products. Choose one of: {}.",
                names.join(", ")
            ),
            64,
        ));
    }
    if !is_product_name(requested) {
        return Err(PolicyError::new(
            format!("Product name is invalid: {requested}."),
            64,
        ));
    }
    products
        .iter()
        .find(|product| product.name == requested)
        .cloned()
        .ok_or_else(|| {
            PolicyError::new(
                format!(
                    "Unknown product: {requested}. Choose one of: {}. To register a new product, add release.manifest.json, deploy.json, or follows.json under projects/{requested}/.",
                    names.join(", ")
                ),
                64,
            )
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::GithubError;
    use base64::Engine;
    use serde_json::json;
    use std::collections::BTreeMap;

    struct FakeReader(BTreeMap<String, Value>);

    impl GithubRead for FakeReader {
        fn get(&self, path: &str) -> Result<Value, GithubError> {
            self.0.get(path).cloned().ok_or_else(|| GithubError {
                status: Some(404),
                message: format!("HTTP 404 {path}"),
            })
        }
    }

    fn file(content: &str) -> Value {
        json!({
            "encoding": "base64",
            "content": base64::engine::general_purpose::STANDARD.encode(content)
        })
    }

    fn sha() -> String {
        "a".repeat(40)
    }

    #[test]
    fn projects_layout_reads_products_and_rejects_mixed_layouts() {
        let repository = "fongap-labs/example";
        let sha = sha();
        let responses = BTreeMap::from([
            (
                format!("repos/{repository}/contents/projects?ref={sha}"),
                json!([{"name": "alpha", "type": "dir", "size": 0}]),
            ),
            (
                format!("repos/{repository}/contents/projects/alpha?ref={sha}"),
                json!([{"name": "release.manifest.json", "type": "file", "size": 20}]),
            ),
            (
                format!("repos/{repository}/contents/projects/alpha/release.manifest.json?ref={sha}"),
                file("{\"root\":\"app\",\"release_key\":\"alpha\"}"),
            ),
            (
                format!("repos/{repository}/contents/.github?ref={sha}"),
                json!([]),
            ),
        ]);
        let discovery = discover_products(&FakeReader(responses), repository, &sha).unwrap();
        assert_eq!(discovery.layout, "projects");
        assert_eq!(discovery.products[0].root, "app");
        assert_eq!(discovery.products[0].release_key, "alpha");
        let mut mixed = BTreeMap::new();
        mixed.insert(
            format!("repos/{repository}/contents/projects?ref={sha}"),
            json!([{"name": "alpha", "type": "dir", "size": 0}]),
        );
        mixed.insert(
            format!("repos/{repository}/contents/projects/alpha?ref={sha}"),
            json!([{"name": "deploy.json", "type": "file", "size": 2}]),
        );
        mixed.insert(
            format!("repos/{repository}/contents/projects/alpha/deploy.json?ref={sha}"),
            file("{}"),
        );
        mixed.insert(
            format!("repos/{repository}/contents/.github?ref={sha}"),
            json!([{"name": "release.manifest.json", "type": "file", "size": 2}]),
        );
        assert!(discover_products(&FakeReader(mixed), repository, &sha).is_err());
    }

    #[test]
    fn product_selection_requires_a_name_only_when_ambiguous() {
        let product = |name: &str| DiscoveredProduct {
            name: name.to_string(),
            directory: format!("projects/{name}"),
            root: String::new(),
            release_key: String::new(),
            files: BTreeMap::new(),
        };
        assert_eq!(select_product(&[product("alpha")], "").unwrap().name, "alpha");
        assert_eq!(
            select_product(&[product("alpha"), product("beta")], "beta")
                .unwrap()
                .name,
            "beta"
        );
        assert_eq!(select_product(&[product("alpha"), product("beta")], "").unwrap_err().code, 64);
        assert_eq!(select_product(&[product("alpha")], "missing").unwrap_err().code, 64);
        assert_eq!(select_product(&[], "").unwrap_err().code, 65);
    }
}
