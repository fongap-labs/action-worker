use std::fs::read_to_string;
use std::process::ExitCode;
use std::time::Instant;

use aw_engine::parse_queue_head;

const USAGE: &str =
    "Usage: aw-engine <parse-queue-head <head_ref> | bench-queue-head <corpus> <iterations>>";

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

fn run() -> ExitCode {
    let mut args = std::env::args().skip(1);
    match (args.next().as_deref(), args.next(), args.next()) {
        (Some("parse-queue-head"), Some(head_ref), None) => {
            match parse_queue_head(&head_ref) {
                Some(queue) => println!(
                    "{{\"target_branch\":\"{}\",\"pr_number\":{},\"head_ref\":\"{}\"}}",
                    queue.target_branch, queue.pr_number, queue.head_ref
                ),
                None => println!("null"),
            }
            ExitCode::SUCCESS
        }
        (Some("bench-queue-head"), Some(corpus), Some(iterations)) => {
            match bench(&corpus, &iterations) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(64)
                }
            }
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
