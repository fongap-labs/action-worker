import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  describeFastScreenFailure,
  fastScreenParser,
  isDeferredFastScreenPath,
  isValidJsonc,
  screenChangedFiles,
} from "../scripts/fast-screen-target.ts";

function createRepository(): { root: string; commit: () => string } {
  const root = mkdtempSync(join(tmpdir(), "fast-screen-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.name", "Fast screen test");
  git("config", "user.email", "fixture");
  const commit = (): string => {
    git("add", "-A");
    git("commit", "-qm", "fixture");
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
  };
  writeFileSync(join(root, "README.md"), "fixture\n");
  commit();
  return { root, commit };
}

test("fast screen selects common syntax formats and defers compiled languages", () => {
  assert.equal(fastScreenParser("src/app.mjs"), "javascript");
  assert.equal(fastScreenParser("package.json"), "json");
  assert.equal(fastScreenParser("tsconfig.json"), "jsonc");
  assert.equal(fastScreenParser("tsconfig.build.json"), "jsonc");
  assert.equal(fastScreenParser("wrangler.jsonc"), "jsonc");
  assert.equal(fastScreenParser(".github/workflows/ci.yml"), "yaml");
  assert.equal(fastScreenParser("pyproject.toml"), "toml");
  assert.equal(fastScreenParser("src/app.py"), "python");
  assert.equal(fastScreenParser("scripts/check.sh"), "shell");
  assert.equal(fastScreenParser("src/app.ts"), "typescript");
  assert.equal(fastScreenParser("src/app.tsx"), "typescript");
  assert.equal(fastScreenParser("src/app.jsx"), "typescript");
  assert.equal(fastScreenParser("src/app.go"), "go");
  assert.equal(fastScreenParser("docs/feed.xml"), "xml");
  assert.equal(isDeferredFastScreenPath("src/app.ts"), false);
  assert.equal(isDeferredFastScreenPath("src/app.tsx"), false);
  assert.equal(isDeferredFastScreenPath("src/app.rs"), true);
  assert.equal(fastScreenParser("README.md"), undefined);
});

test("JSONC parsing handles comments, trailing commas and comment-like strings", () => {
  assert.equal(
    isValidJsonc('{ /* config */ "url": "https://example.invalid/a", "enabled": true, }'),
    true
  );
  assert.equal(isValidJsonc('{ "enabled": true, // trailing comment\n }'), true);
  assert.equal(isValidJsonc('{ "enabled": true /* never closed */'), false);
});

test("fast screen parses changed files without executing target code", (context) => {
  const { root, commit } = createRepository();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const marker = join(root, "must-not-exist");
  mkdirSync(join(root, "src"));
  writeFileSync(
    join(root, "src", "entry.mjs"),
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "executed");\n`
  );
  writeFileSync(join(root, "src", "config.json"), '{"enabled":true}\n');
  writeFileSync(join(root, "tsconfig.json"), '{ "compilerOptions": { "strict": true } }\n');
  writeFileSync(
    join(root, "src", "tsconfig.json"),
    '{ /* JSONC */ "compilerOptions": { "strict": true, }, }\n'
  );
  writeFileSync(join(root, "src", "wrangler.jsonc"), '{ "name": "worker", // comment\n }\n');
  writeFileSync(join(root, "src", "config.yml"), "enabled: true\n");
  writeFileSync(join(root, "src", "config.toml"), "enabled = true\n");
  writeFileSync(join(root, "src", "module.py"), "value = True\n");
  writeFileSync(join(root, "src", "types.ts"), "const enabled: boolean = true;\n");
  writeFileSync(join(root, "src", "view.tsx"), "export const View = () => <main />;\n");
  writeFileSync(join(root, "src", "check.sh"), "set -eu\necho checked\n");
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const head = commit();

  const result = screenChangedFiles(root, base, head);
  assert.deepEqual(result.failures, []);
  assert.ok(result.checked >= 10);
  assert.equal(existsSync(marker), false);
});

test("fast screen consumes shared paths without running another Git diff", (context) => {
  const root = mkdtempSync(join(tmpdir(), "fast-screen-shared-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "settings.json"), '{"enabled":true}\n');

  const result = screenChangedFiles(root, "0".repeat(40), "1".repeat(40), ["src/settings.json"]);

  assert.deepEqual(result, { checked: 1, deferred: 0, failures: [] });
});

test("fast screen blocks malformed source and redacts private paths", (context) => {
  const { root, commit } = createRepository();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "private"));
  writeFileSync(join(root, "private", "settings.json"), '{"enabled":true}\n');
  writeFileSync(join(root, "private", "broken.ts"), "const enabled: boolean = true;\n");
  const base = commit();
  writeFileSync(join(root, "private", "settings.json"), '{"enabled":}\n');
  writeFileSync(join(root, "private", "broken.ts"), "const enabled: boolean = ;\n");
  const head = commit();

  const result = screenChangedFiles(root, base, head);
  assert.equal(result.failures.length, 2);
  assert.ok(result.failures.every((failure) => failure.reason === "syntax"));
  const message = describeFastScreenFailure(result.failures[0]!, true);
  assert.match(message, /private path redacted/);
  assert.equal(message.includes("settings.json"), false);
  assert.match(describeFastScreenFailure(result.failures[0]!, false), /settings\.json/);
});

test("the central generated engine status SVG retains digest-bound safe XML screening", (t) => {
  const { root, commit } = createRepository();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = "docs/assets/engine-status.svg";
  mkdirSync(join(root, "docs", "assets"), { recursive: true });
  assert.equal(fastScreenParser(path), "xml");
  assert.equal(fastScreenParser("docs/assets/other.svg"), undefined);
  // Test the safe static vocabulary and the ownership header; even a freshly
  // digest-bearing malicious payload must be rejected, not merely a bad digest.
  const write = (body: string) => {
    const digest = createHash("sha256").update(body).digest("hex");
    writeFileSync(
      join(root, path),
      `<!-- action-worker engine-status ${digest} -->\n${body}`,
    );
  };
  const wrap = (body: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="660" height="449">${body}</svg>\n`;
  write(
    wrap(
      '<style>svg{fill:#1f2328}@media(prefers-color-scheme:dark){svg{fill:#f0f6fc}}</style><circle cx="15" cy="15" r="10" fill="none" stroke="#3178c6"/>',
    ),
  );
  const head = commit();
  assert.deepEqual(
    screenChangedFiles(root, "0".repeat(40), head, [path]).failures,
    [],
  );
  writeFileSync(join(root, path), wrap("<rect/>"));
  assert.equal(
    screenChangedFiles(root, "0".repeat(40), head, [path]).failures[0]?.reason,
    "syntax",
  );
  for (const malicious of [
    "<script>bad()</script>",
    '<image href="https://example.invalid/file.svg"/>',
    '<rect onclick="bad()" width="1"/>',
    "<foreignObject/>",
    "<style>svg{fill:url(https://example.invalid/file)}</style>",
    '<style>@import "https://example.invalid/file"</style>',
    "<g>", // invalid XML
  ]) {
    write(wrap(malicious));
    assert.equal(
      screenChangedFiles(root, "0".repeat(40), head, [path]).failures[0]
        ?.reason,
      "syntax",
    );
  }
});

test("the exact README architecture SVG is screened as passive XML", (t) => {
  const { root, commit } = createRepository();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = "docs/assets/architecture.svg";
  mkdirSync(join(root, "docs", "assets"), { recursive: true });
  assert.equal(fastScreenParser(path), "xml");
  assert.equal(fastScreenParser("docs/assets/unreviewed.svg"), undefined);
  assert.equal(fastScreenParser("src/architecture.svg"), undefined);
  const wrap = (body: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 1050" role="img" aria-labelledby="title desc">${body}</svg>\n`;
  const write = (source: string) => writeFileSync(join(root, path), source);
  write(wrap(`<title id="title">Architecture</title><desc id="desc">职责边界</desc>
    <!-- documented brand asset -->
    <style>svg{font-family:system-ui,"Segoe UI",sans-serif}
      .card{fill:#FFFFFF;stroke:#005A9C}
      @media (prefers-color-scheme:dark){.card{fill:#111B2A}}</style>
    <g><rect class="card" x="10" y="10" width="80" height="40" rx="4"/>
    <path d="M10 50 H40 V80" stroke="#005A9C" fill="none"/>
    <text x="30" y="30" font-size="14">Delta</text></g>`));
  const head = commit();
  const screen = () => screenChangedFiles(root, "0".repeat(40), head, [path]);
  assert.deepEqual(screen(), { checked: 1, deferred: 0, failures: [] });
  const maliciousBody = [
    "<script>bad()</script>",
    '<animate attributeName="href"/>',
    "<foreignObject/>",
    '<image href="https://example.invalid/image.svg"/>',
    '<a href="https://example.invalid/"><rect/></a>',
    '<use href="#shape"/>',
    '<rect onclick="bad()"/>',
    '<rect style="fill:red"/>',
    '<rect fill="url(https://example.invalid/asset.svg)"/>',
    '<style>svg{fill:URL(https://example.invalid/asset.svg)}</style>',
    '<style>@import "evil.css";</style>',
    '<style>@font-face{font-family:test;src:"evil"}</style>',
    '<style>svg{fill:image-set("evil")}</style>',
    '<style>svg{fill:u\\72l("evil")}</style>',
    "<g>",
  ];
  for (const body of maliciousBody) {
    write(wrap(body));
    assert.equal(screen().failures[0]?.reason, "syntax", body);
  }
  for (const prefix of [
    '<?xml-stylesheet href="https://example.invalid/evil.css"?>',
    '<!DOCTYPE svg [<!ENTITY remote SYSTEM "https://example.invalid/evil">]>',
  ]) {
    write(prefix + wrap("<rect/>"));
    assert.equal(screen().failures[0]?.reason, "syntax", prefix);
  }
  write(" ".repeat(8 * 1024 * 1024 + 1));
  assert.equal(screen().failures[0]?.reason, "syntax");
  assert.equal(screen().deferred, 0);
});
