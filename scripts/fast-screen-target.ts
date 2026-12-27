import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { parseDocument as parseYamlDocument } from "yaml";
import { CliError, handleError, isMain, parseJson } from "./runtime-command.ts";
import { sharedChangeSet } from "./shared-change-set.ts";

const require = createRequire(import.meta.url);
let yamlParser: typeof parseYamlDocument | null | undefined;

function loadYamlDocument(source: string): ReturnType<typeof parseYamlDocument> | null {
  if (yamlParser === undefined) {
    try {
      const module = require("yaml") as { parseDocument?: typeof parseYamlDocument };
      yamlParser = typeof module.parseDocument === "function" ? module.parseDocument : null;
    } catch {
      yamlParser = null;
    }
  }
  return yamlParser ? yamlParser(source) : null;
}

const shaPattern = /^[0-9a-f]{40}$/;
const maxFileBytes = 8 * 1024 * 1024;
const engineStatusSvg = "docs/assets/engine-status.svg";
export const architectureSvg = "docs/assets/architecture.svg";

function isPassiveSvgPath(path: string): boolean {
  return path === engineStatusSvg || path === architectureSvg;
}
// The package entry is a Node script on every platform; .bin/tsc is a POSIX shim.
const tscScript = resolve(dirname(fileURLToPath(import.meta.url)), "../node_modules/typescript/bin/tsc");

export type FastScreenParser =
  | "javascript"
  | "typescript"
  | "json"
  | "jsonc"
  | "yaml"
  | "toml"
  | "python"
  | "shell"
  | "go"
  | "xml"
  | "powershell";

export type FastScreenFailure = {
  path: string;
  parser: FastScreenParser;
  reason: "syntax" | "invalid-utf8" | "parser-unavailable" | "read-error" | "unsafe-path";
};

export type FastScreenResult = {
  checked: number;
  deferred: number;
  failures: FastScreenFailure[];
};

function isJsoncPath(path: string): boolean {
  const name = path.split("/").at(-1)?.toLowerCase() ?? "";
  return (name.startsWith("tsconfig.") || name.startsWith("jsconfig.")) && name.endsWith(".json");
}

export function fastScreenParser(path: string): FastScreenParser | undefined {
  const extension = extname(path).toLowerCase();
  if ([".js", ".mjs", ".cjs"].includes(extension)) return "javascript";
  if ([".ts", ".tsx", ".mts", ".cts", ".jsx"].includes(extension)) return "typescript";
  if (extension === ".json") return isJsoncPath(path) ? "jsonc" : "json";
  if (extension === ".jsonc") return "jsonc";
  if ([".yaml", ".yml"].includes(extension)) return "yaml";
  if (extension === ".toml") return "toml";
  if (extension === ".py") return "python";
  if ([".sh", ".bash"].includes(extension)) return "shell";
  if (extension === ".go") return "go";
  if (extension === ".xml" || isPassiveSvgPath(path)) return "xml";
  if (extension === ".ps1") return "powershell";
  return undefined;
}

export function isDeferredFastScreenPath(path: string): boolean {
  return extname(path).toLowerCase() === ".rs";
}

export function isValidJsonc(source: string): boolean {
  const input = source.replace(/^\uFEFF/, "");
  let output = "";
  let isInString = false;
  let isEscaped = false;
  let isLineComment = false;
  let isBlockComment = false;

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!;
    const next = input[index + 1];
    if (isLineComment) {
      if (char === "\n" || char === "\r") {
        isLineComment = false;
        output += char;
      } else output += " ";
    } else if (isBlockComment) {
      if (char === "*" && next === "/") {
        output += "  ";
        index += 1;
        isBlockComment = false;
      } else output += char === "\n" || char === "\r" ? char : " ";
    } else if (isInString) {
      output += char;
      if (isEscaped) isEscaped = false;
      else if (char === "\\") isEscaped = true;
      else if (char === '"') isInString = false;
    } else if (char === '"') {
      isInString = true;
      output += char;
    } else if (char === "/" && next === "/") {
      isLineComment = true;
      output += "  ";
      index += 1;
    } else if (char === "/" && next === "*") {
      isBlockComment = true;
      output += "  ";
      index += 1;
    } else output += char;
  }
  if (isBlockComment) return false;

  let clean = "";
  isInString = false;
  isEscaped = false;
  for (let index = 0; index < output.length; index += 1) {
    const char = output[index]!;
    if (isInString) {
      clean += char;
      if (isEscaped) isEscaped = false;
      else if (char === "\\") isEscaped = true;
      else if (char === '"') isInString = false;
    } else if (char === '"') {
      isInString = true;
      clean += char;
    } else if (char === ",") {
      let next = index + 1;
      while (/\s/.test(output[next] ?? "")) next += 1;
      if (output[next] !== "}" && output[next] !== "]") clean += char;
    } else clean += char;
  }

  try {
    JSON.parse(clean);
    return true;
  } catch {
    return false;
  }
}

function run(command: string, args: string[], source: string): boolean | null {
  const result = spawnSync(command, args, {
    input: source,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error && "code" in result.error && result.error.code === "ENOENT") return null;
  return !result.error && result.status === 0;
}

function checkSource(path: string, parser: FastScreenParser, source: string): boolean | null {
  if (parser === "jsonc") return isValidJsonc(source);
  if (parser === "json") {
    try {
      JSON.parse(source);
      return true;
    } catch {
      return false;
    }
  }
  if (parser === "javascript") {
    return run(
      "node",
      ["--check", ...(extname(path) === ".cjs" ? [] : ["--input-type=module"]), "-"],
      source
    );
  }
  if (parser === "yaml") {
    const document = loadYamlDocument(source);
    return document === null ? null : document.errors.length === 0;
  }
  if (parser === "toml")
    return run("python3", ["-c", "import sys,tomllib; tomllib.loads(sys.stdin.read())"], source);
  if (parser === "python")
    return run("python3", ["-c", "import ast,sys; ast.parse(sys.stdin.read())"], source);
  if (parser === "shell") return run("bash", ["-n"], source);
  if (parser === "go") return run("gofmt", ["-e"], source);
  if (parser === "xml" && isPassiveSvgPath(path)) {
    // Only the two named README assets use the passive profile. The generated
    // engine card retains its digest and narrower vocabulary.
    const validator = String.raw`import sys,re,hashlib,xml.etree.ElementTree as ET
data=sys.stdin.read()
engine=sys.argv[1]=="engine"
if engine:
 header,sep,body=data.partition("\n")
 if not sep or header != "<!-- action-worker engine-status "+hashlib.sha256(body.encode("utf-8")).hexdigest()+" -->": sys.exit(1)
 if re.search(r"<!|<\?",body): sys.exit(1)
else:
 body=data
 # XML comments are permitted, but DTDs, entities, CDATA and PIs are not.
 if re.search(r"<!(?!--)|<\?",body): sys.exit(1)
root=ET.fromstring(body)
ns="{http://www.w3.org/2000/svg}"
if root.tag != ns+"svg": sys.exit(1)
allowed={"svg":{"width","height","viewBox","role","aria-label"},"style":set(),"rect":{"class","x","y","width","height","rx","fill"},"circle":{"cx","cy","r","fill","stroke","stroke-width","pathLength","stroke-dasharray","transform"},"text":{"x","y","font-size","font-weight","text-anchor","class","textLength","lengthAdjust"}}
if not engine:
 # Static geometric and accessibility elements; no foreign objects, links,
 # animation, scripts, images, filters or inline style/event attributes.
 allowed["svg"].update({"aria-labelledby","aria-describedby"})
 for kind in ("title","desc"): allowed[kind]={"id"}
 common={"class","fill","stroke","stroke-width","stroke-dasharray","stroke-linecap","stroke-linejoin","opacity","transform"}
 for kind,attrs in {"rect":{"x","y","width","height","rx","ry"},"circle":{"cx","cy","r"},"ellipse":{"cx","cy","rx","ry"},"line":{"x1","y1","x2","y2"},"path":{"d"},"polyline":{"points"},"polygon":{"points"},"g":set()}.items():
  allowed[kind]=common|attrs
 allowed["text"].update(common|{"font-family","dominant-baseline","dy","dx","fill"})
 allowed["tspan"]=allowed["text"]
for el in root.iter():
 if not el.tag.startswith(ns): sys.exit(1)
 kind=el.tag[len(ns):]
 if kind not in allowed or not set(el.attrib)<=allowed[kind]: sys.exit(1)
 for key,value in el.attrib.items():
  if re.search(r"url\s*\(|javascript|expression|\\",value,re.I): sys.exit(1)
  if key in {"fill","stroke"} and not re.fullmatch(r"none|#[0-9a-fA-F]{6}" if engine else r"none|currentColor|#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6}",value): sys.exit(1)
 if kind=="style":
  css=el.text or ""
  if engine:
   rest=css.replace("@media(prefers-color-scheme:dark)","")
   if not re.fullmatch(r"[a-zA-Z0-9#.,{}():;_ -]+",rest): sys.exit(1)
  else:
   if len(el): sys.exit(1)
   rest=re.sub(r"@media\s*\(\s*prefers-color-scheme\s*:\s*(?:dark|light)\s*\)","",css)
   # Only literal CSS: no remaining at-rules, functions, escapes, comments,
   # URL-bearing syntax or external resource loading.
   if not re.fullmatch(r"[a-zA-Z0-9#.,{}:;_ \"'\t\r\n-]+",rest): sys.exit(1)
  if re.search(r"url\s*\(|import|expression|javascript",rest,re.I): sys.exit(1)
`;
    return run(process.platform === "win32" ? "python" : "python3", ["-c", validator, path === engineStatusSvg ? "engine" : "architecture"], source);
  }
  if (parser === "xml") {
    return run(
      "python3",
      ["-c", "import sys,xml.etree.ElementTree as ET; ET.fromstring(sys.stdin.read())"],
      source
    );
  }
  if (parser === "powershell") {
    return run(
      "pwsh",
      [
        "-NoProfile",
        "-Command",
        "$text = [Console]::In.ReadToEnd(); $tokens = $null; $errors = $null; [System.Management.Automation.Language.Parser]::ParseInput($text, [ref]$tokens, [ref]$errors) > $null; if ($errors.Count -gt 0) { exit 1 }",
      ],
      source
    );
  }
  return null;
}

function checkTypeScript(
  root: string,
  files: string[]
): { unavailable: boolean; invalid: string[] } {
  const result = spawnSync(
    process.execPath,
    [
      tscScript,
      "--noEmit",
      "--noCheck",
      "--noResolve",
      "--ignoreConfig",
      "--skipLibCheck",
      "--pretty",
      "false",
      "--target",
      "ESNext",
      "--module",
      "NodeNext",
      "--jsx",
      "preserve",
      "--allowJs",
      ...files,
    ],
    { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, windowsHide: true }
  );
  if (result.error) return { unavailable: true, invalid: [] };

  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const codes = [...output.matchAll(/(?:error TS|\[)(\d{4,5})\]?/g)].map((match) =>
    Number(match[1])
  );
  const hasSyntaxErrors = codes.some(
    (code) => (code >= 1000 && code < 2000) || (code >= 17000 && code < 18000)
  );
  if (hasSyntaxErrors) {
    const normalized = output.replaceAll("\\", "/");
    const invalid = files.filter((file) => normalized.includes(file.replaceAll("\\", "/")));
    return { unavailable: false, invalid: invalid.length > 0 ? invalid : [files[0]!] };
  }
  if (codes.length > 0 || result.status !== 0) return { unavailable: true, invalid: [] };
  return { unavailable: false, invalid: [] };
}

export function screenChangedFiles(
  targetRoot: string,
  baseSha: string,
  headSha: string,
  sharedPaths?: readonly string[]
): FastScreenResult {
  if (!shaPattern.test(baseSha) || !shaPattern.test(headSha)) {
    throw new CliError("Fast screen requires full base and head commit SHAs.", 64);
  }

  let root: string;
  try {
    root = realpathSync(targetRoot);
  } catch {
    throw new CliError("Fast screen target checkout is unavailable.", 65);
  }

  let paths: string[];
  if (sharedPaths !== undefined) {
    paths = [...sharedPaths];
  } else {
    const diff = spawnSync(
      "git",
      [
        "diff",
        "--no-ext-diff",
        "--no-renames",
        "--name-only",
        "-z",
        "--diff-filter=ACMRT",
        baseSha,
        headSha,
        "--",
      ],
      { cwd: root, encoding: "buffer", maxBuffer: 16 * 1024 * 1024, windowsHide: true }
    );
    if (diff.error || diff.status !== 0 || !Buffer.isBuffer(diff.stdout)) {
      throw new CliError("Fast screen could not resolve the changed file set.", 65);
    }
    paths = diff.stdout.toString("utf8").split("\0").filter(Boolean);
  }

  const result: FastScreenResult = { checked: 0, deferred: 0, failures: [] };
  const typeScriptFiles: string[] = [];

  for (const path of paths) {
    const parser = fastScreenParser(path);
    if (!parser) {
      if (isDeferredFastScreenPath(path)) result.deferred += 1;
      continue;
    }
    const file = resolve(root, path);
    const relativePath = relative(root, file);
    if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${sep}`)) {
      result.failures.push({ path, parser, reason: "unsafe-path" });
      continue;
    }

    let source: string;
    try {
      const stat = lstatSync(file);
      if (!stat.isFile()) {
        if (isPassiveSvgPath(path)) result.failures.push({ path, parser, reason: "unsafe-path" });
        continue;
      }
      if (isPassiveSvgPath(path) && realpathSync(file) !== file) {
        result.failures.push({ path, parser, reason: "unsafe-path" });
        continue;
      }
      if (stat.size > maxFileBytes) {
        if (isPassiveSvgPath(path)) result.failures.push({ path, parser, reason: "syntax" });
        else result.deferred += 1;
        continue;
      }
      const bytes = readFileSync(file);
      source = bytes.toString("utf8");
      if (!Buffer.from(source, "utf8").equals(bytes)) {
        result.failures.push({ path, parser, reason: "invalid-utf8" });
        continue;
      }
    } catch {
      result.failures.push({ path, parser, reason: "read-error" });
      continue;
    }

    result.checked += 1;
    if (parser === "typescript") {
      typeScriptFiles.push(file);
      continue;
    }
    const valid = checkSource(path, parser, source);
    if (valid === null && (parser === "go" || parser === "powershell")) result.deferred += 1;
    else if (valid === null) result.failures.push({ path, parser, reason: "parser-unavailable" });
    else if (!valid) result.failures.push({ path, parser, reason: "syntax" });
  }

  if (typeScriptFiles.length > 0) {
    const checked = checkTypeScript(root, typeScriptFiles);
    if (checked.unavailable) {
      result.failures.push({
        path: typeScriptFiles[0]!,
        parser: "typescript",
        reason: "parser-unavailable",
      });
    } else {
      for (const file of checked.invalid) {
        result.failures.push({
          path: relative(root, file).split(sep).join("/"),
          parser: "typescript",
          reason: "syntax",
        });
      }
    }
  }
  return result;
}

export function describeFastScreenFailure(failure: FastScreenFailure, isPrivate: boolean): string {
  const label = failure.parser.toUpperCase();
  if (isPrivate)
    return `Fast screen rejected ${label} input (${failure.reason}); private path redacted.`;
  return `Fast screen rejected ${label} input at ${JSON.stringify(failure.path)} (${failure.reason}).`;
}

function main(): void {
  const [targetRoot = "", baseSha = "", headSha = "", targetPrivate = ""] = process.argv.slice(2);
  if (
    !targetRoot ||
    !shaPattern.test(baseSha) ||
    !shaPattern.test(headSha) ||
    !["true", "false"].includes(targetPrivate)
  ) {
    throw new CliError(
      "Usage: fast-screen-target.ts <target-root> <base-sha> <head-sha> <true|false>",
      64
    );
  }

  const sharedPath = process.env.AW_SHARED_CHANGE_SET;
  const sharedPaths = sharedPath
    ? sharedChangeSet(
        parseJson(readFileSync(sharedPath, "utf8"), "::error::Invalid shared change set.", 65)
      ).acmrt_paths
    : undefined;
  const result = screenChangedFiles(targetRoot, baseSha, headSha, sharedPaths);
  for (const failure of result.failures) {
    console.error(describeFastScreenFailure(failure, targetPrivate === "true"));
  }
  if (result.failures.length > 0) {
    throw new CliError(
      `Fast screen failed: ${result.failures.length} basic source error(s); detailed validation was not started.`,
      1
    );
  }
  console.log(
    `Fast screen passed: ${result.checked} changed file(s) parsed; ${result.deferred} deferred to detailed validation.`
  );
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    handleError(error);
  }
}
