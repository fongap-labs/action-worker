use std::fs::{read_to_string, write, OpenOptions};
use std::io::Write;
use std::process::{Command, ExitCode};
use std::time::Instant;

use aw_engine::{
    ci_event_normalizer::{normalize_ci_event, output_lines},
    is_active_branch, is_full_sha, is_repository_name, is_safe_relative_path, parse_change_set,
    parse_queue_head,
};
use serde_json::Value;

const USAGE: &str = "Usage: aw-engine <parse-queue-head <ref> | bench-queue-head <corpus> <iterations> | changed-files <base> <head> <root> | prepare-change-set <base> <head> <root> <output> | normalize-ci-event <event-path> <contract-path> | validate-identity <sha> <branch> <repository> | validate-path <path>>";

fn json_escape(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '"' => escaped.push_str("\\\""),
            '\\' => escaped.push_str("\\\\"),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            _ => escaped.push(ch),
        }
    }
    escaped
}

fn bench(corpus: &str, iterations: &str) -> Result<(), String> {
    let text = read_to_string(corpus).map_err(|error| format!("Unable to read corpus: {error}"))?;
    let refs: Vec<&str> = text
        .lines()
        .filter_map(|line| line.split_once('\t').map(|(_, head_ref)| head_ref))
        .collect();
    let iterations: usize = iterations
        .parse()
        .map_err(|_| "Invalid benchmark iteration count.".to_string())?;
    if refs.is_empty() || iterations == 0 {
        return Err("Invalid benchmark input.".to_string());
    }

    let start = Instant::now();
    let mut matches = 0usize;
    for _ in 0..iterations {
        for head_ref in &refs {
            if parse_queue_head(head_ref).is_some() {
                matches += 1;
            }
        }
    }
    let elapsed_ns = start.elapsed().as_nanos();
    println!(
        "{{\"matches\":{matches},\"elapsed_ns\":{elapsed_ns},\"refs\":{},\"iterations\":{iterations}}}",
        refs.len()
    );
    Ok(())
}

fn changed_files(base: &str, head: &str, root: &str) -> Result<(), String> {
    if !is_full_sha(base) || !is_full_sha(head) {
        return Err("Change scan requires full commit SHAs.".to_string());
    }
    let output = Command::new("git")
        .args([
            "diff",
            "--no-ext-diff",
            "--no-renames",
            "--name-status",
            "-z",
            base,
            head,
            "--",
        ])
        .current_dir(root)
        .output()
        .map_err(|error| format!("Unable to run git diff: {error}"))?;
    if !output.status.success() {
        return Err("git diff failed.".to_string());
    }
    let raw =
        String::from_utf8(output.stdout).map_err(|_| "git output is not UTF-8.".to_string())?;
    let entries = parse_change_set(&raw);
    let fields: Vec<String> = entries
        .iter()
        .map(|entry| {
            format!(
                "{{\"path\":\"{}\",\"status\":\"{}\"}}",
                json_escape(&entry.path),
                entry.status
            )
        })
        .collect();
    println!("{{\"entries\":[{}]}}", fields.join(","));
    Ok(())
}

fn prepare_change_set(base: &str, head: &str, root: &str, output_path: &str) -> Result<(), String> {
    if !is_full_sha(base) || !is_full_sha(head) {
        return Err("Change set requires full commit SHAs.".to_string());
    }
    let diff = Command::new("git")
        .args([
            "diff",
            "--no-ext-diff",
            "--no-renames",
            "--name-status",
            "-z",
            base,
            head,
            "--",
        ])
        .current_dir(root)
        .output()
        .map_err(|error| format!("Unable to run git diff: {error}"))?;
    if !diff.status.success() {
        return Err("git diff failed.".to_string());
    }
    let raw = String::from_utf8(diff.stdout).map_err(|_| "git output is not UTF-8.".to_string())?;
    let entries = parse_change_set(&raw);
    let inline = |items: Vec<&str>| {
        format!(
            "[{}]",
            items
                .iter()
                .map(|item| format!("\"{}\"", json_escape(item)))
                .collect::<Vec<String>>()
                .join(", ")
        )
    };
    let paths = |statuses: &str| {
        inline(
            entries
                .iter()
                .filter(|entry| statuses.contains(entry.status))
                .map(|entry| entry.path.as_str())
                .collect(),
        )
    };
    let all = paths("ACDMRT");
    let text = format!(
        "{{\n  \"changed_files\": {all},\n  \"acmr_paths\": {},\n  \"acmrt_paths\": {},\n  \"acr_paths\": {},\n  \"acmrd_paths\": {}\n}}\n",
        paths("ACMR"),
        paths("ACMRT"),
        paths("ACR"),
        paths("ACMRD")
    );
    write(output_path, text).map_err(|error| format!("Unable to write change set: {error}"))
}

fn normalize_event(event_path: &str, contract_path: &str) -> Result<(), String> {
    let raw =
        read_to_string(event_path).map_err(|error| format!("Unable to read event: {error}"))?;
    let payload: Value =
        serde_json::from_str(&raw).map_err(|error| format!("Event is not valid JSON: {error}"))?;
    let raw = read_to_string(contract_path)
        .map_err(|error| format!("Unable to read gate contract: {error}"))?;
    let contract: Value =
        serde_json::from_str(&raw).map_err(|error| format!("Gate contract is invalid: {error}"))?;
    let env = |key: &str| std::env::var(key).unwrap_or_default();
    let event = normalize_ci_event(
        &env("GITHUB_EVENT_NAME"),
        &payload,
        &env("GITHUB_REPOSITORY"),
        &env("GITHUB_REF"),
        &env("GITHUB_SHA"),
        &env("AW_POLICY_REVISION"),
        &contract,
    )?;
    let output_path = env("GITHUB_OUTPUT");
    if !output_path.is_empty() {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(output_path)
            .map_err(|error| format!("Unable to open GitHub output: {error}"))?;
        writeln!(file, "{}", output_lines(&event).join("\n"))
            .map_err(|error| format!("Unable to write GitHub output: {error}"))?;
    }
    println!(
        "{}",
        serde_json::to_string(&event)
            .map_err(|error| format!("Unable to encode event: {error}"))?
    );
    Ok(())
}

fn run() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [command, head_ref] if command == "parse-queue-head" => {
            match parse_queue_head(head_ref) {
                Some(queue) => println!(
                    "{{\"target_branch\":\"{}\",\"pr_number\":{},\"head_ref\":\"{}\"}}",
                    queue.target_branch, queue.pr_number, queue.head_ref
                ),
                None => println!("null"),
            }
            ExitCode::SUCCESS
        }
        [command, corpus, iterations] if command == "bench-queue-head" => {
            match bench(corpus, iterations) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(64)
                }
            }
        }
        [command, base, head, root] if command == "changed-files" => {
            match changed_files(base, head, root) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(64)
                }
            }
        }
        [command, base, head, root, output] if command == "prepare-change-set" => {
            match prepare_change_set(base, head, root, output) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(64)
                }
            }
        }
        [command, sha, branch, repository] if command == "validate-identity" => {
            println!(
                "{{\"is_full_sha\":{},\"is_active_branch\":{},\"is_repository\":{}}}",
                is_full_sha(sha),
                is_active_branch(branch),
                is_repository_name(repository)
            );
            ExitCode::SUCCESS
        }
        [command, event_path, contract_path] if command == "normalize-ci-event" => {
            match normalize_event(event_path, contract_path) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(65)
                }
            }
        }
        [command, path] if command == "validate-path" => {
            println!(
                "{{\"is_safe_relative_path\":{}}}",
                is_safe_relative_path(path)
            );
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!("{USAGE}");
            ExitCode::from(64)
        }
    }
}

fn main() -> ExitCode {
    run()
}
