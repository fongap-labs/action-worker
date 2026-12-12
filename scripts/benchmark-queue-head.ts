import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mergeGroupHeadRefPattern } from "./ci-scope-receipt.ts";
import { CliError, handleError, isMain, parseJson } from "./runtime-command.ts";

const CORPUS_PATH = "rust-engine/corpus/queue-head-refs.txt";
const OUTPUT_PATH = "benchmarks/queue-head-parity.json";
const DEFAULT_ROUNDS = 5;
const DEFAULT_ITERATIONS = 2000;
const DEFAULT_BINARY = "rust-engine/target/release/aw-engine";

type RustResult = {
  matches: number;
  elapsed_ns: number;
  refs: number;
  iterations: number;
};

function isAccepted(headRef: string): boolean {
  if (!mergeGroupHeadRefPattern.test(headRef)) return false;
  const digits = headRef.match(/\/pr-([0-9]+)-/)?.[1] ?? "";
  return Number.isSafeInteger(Number(digits));
}

function percentile(samples: readonly number[], fraction: number): number {
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * (sorted.length - 1)))] ?? 0;
}

function commandText(command: string, args: readonly string[]): string {
  try {
    return spawnSync(command, [...args], { encoding: "utf8" }).stdout.trim();
  } catch {
    return "unavailable";
  }
}

function main(): void {
  const [
    roundsText = String(DEFAULT_ROUNDS),
    iterationsText = String(DEFAULT_ITERATIONS),
    binary = DEFAULT_BINARY,
  ] = process.argv.slice(2);
  const rounds = Number(roundsText);
  const iterations = Number(iterationsText);
  if (
    !Number.isSafeInteger(rounds) ||
    rounds < 1 ||
    rounds > 50 ||
    !Number.isSafeInteger(iterations) ||
    iterations < 1
  ) {
    throw new CliError("Usage: benchmark-queue-head.ts [rounds] [iterations] [binary]", 64);
  }

  const refs = readFileSync(CORPUS_PATH, "utf8")
    .split("\n")
    .filter((row) => row !== "")
    .map((row) => row.split("\t")[1] ?? "");
  if (refs.length === 0) throw new CliError("Benchmark corpus is empty.", 65);

  const tsSamples: number[] = [];
  const rustSamples: number[] = [];
  const rustWallSamples: number[] = [];
  for (let round = 0; round < rounds; round += 1) {
    let roundMatches = 0;
    const started = performance.now();
    for (let index = 0; index < iterations; index += 1) {
      for (const headRef of refs) {
        if (isAccepted(headRef)) roundMatches += 1;
      }
    }
    tsSamples.push(Number((performance.now() - started).toFixed(3)));

    const wallStart = performance.now();
    const run = spawnSync(binary, ["bench-queue-head", CORPUS_PATH, String(iterations)], {
      encoding: "utf8",
    });
    rustWallSamples.push(Number((performance.now() - wallStart).toFixed(3)));
    if (run.status !== 0) {
      throw new CliError(`Rust benchmark failed: ${run.stderr.trim()}`, 65);
    }
    const parsed: unknown = parseJson(run.stdout, "Rust benchmark output is not valid JSON.", 65);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("matches" in parsed) ||
      !("elapsed_ns" in parsed) ||
      !("refs" in parsed)
    ) {
      throw new CliError("Rust benchmark output is missing fields.", 65);
    }
    const result = parsed as RustResult;
    if (result.matches !== roundMatches || result.refs !== refs.length) {
      throw new CliError("Rust and TypeScript benchmark results disagree.", 65);
    }
    rustSamples.push(result.elapsed_ns / 1_000_000);
  }

  const statLine = (name: string, samples: readonly number[]) =>
    `  "${name}": { "raw": [${samples.join(", ")}], "p50": ${percentile(samples, 0.5)}, ` +
    `"p95": ${percentile(samples, 0.95)}, "p99": ${percentile(samples, 0.99)} }`;
  const body = [
    "{",
    `  "schema_version": 1,`,
    `  "commit": "${commandText("git", ["rev-parse", "HEAD"])}",`,
    `  "node": "${process.version}",`,
    `  "rustc": "${commandText("rustc", ["--version"])}",`,
    `  "corpus": "${CORPUS_PATH}",`,
    `  "refs": ${refs.length},`,
    `  "rounds": ${rounds},`,
    `  "iterations": ${iterations},`,
    statLine("ts_ms", tsSamples) + ",",
    statLine("rust_engine_ms", rustSamples) + ",",
    statLine("rust_cli_wall_ms", rustWallSamples),
    "}",
    "",
  ].join("\n");
  mkdirSync("benchmarks", { recursive: true });
  writeFileSync(OUTPUT_PATH, body, "utf8");
  console.log(
    `rounds=${rounds} refs=${refs.length} iterations=${iterations} ` +
      `ts_p50_ms=${percentile(tsSamples, 0.5)} ` +
      `rust_engine_p50_ms=${percentile(rustSamples, 0.5)} ` +
      `rust_cli_wall_p50_ms=${percentile(rustWallSamples, 0.5)}`
  );
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    handleError(error);
  }
}
