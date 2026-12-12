import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { containsHan } from "./contains-han-characters.ts";
import { detectNaturalLanguage } from "./detect-natural-language.ts";
import { readSharedChangeSet } from "./prepare-change-set.ts";
import {
  appendLines,
  CliError,
  handleError,
  isMain,
  runCommand,
  runText,
  runTextLines,
} from "./runtime-command.ts";
import {
  resolveEngineeringDiffBase,
  SOURCE_IMPORT_BASELINES,
  type SourceImportBaseline,
} from "./source-import-baselines.ts";
import { shouldUseTrustedChangeSet } from "./trusted-change-set.ts";

const MARKDOWN = /\.md$/i;
const HUMAN_DOCUMENT = /\.(?:md|mdx|markdown)$/i;
const CONTENT_FILE = /\.(?:txt|csv|tsv)$/i;
const LOCALIZATION_DIRECTORY = /(^|\/)(?:i18n|locales?|translations?|messages)(\/|$)/i;
const WORKFLOW = /^\.github\/workflows\/.*\.ya?ml$/i;
const STRUCTURED_CONFIGURATION = /\.(?:json|ya?ml|toml|ini|properties)$/i;
const NON_UI_COPY_DATA_PATH =
  /(?:^|\/)(?:scripts|tests?|__tests__|fixtures|expected|snapshots?|golden|baselines?|vendor|third_party|third-party|output|node_modules)(?:\/|$)|(?:^|\/)(?:api-catalog|catalog(?:\.generated)?)\.[cm]?[jt]sx?$|\.(?:spec|test)\.[cm]?[jt]sx?$/i;
const REGEX_PREFIX_KEYWORDS = new Set([
  "await",
  "case",
  "delete",
  "do",
  "else",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);
// Minified third-party bundles are not authored engineering text; their built-in strings (for example
// a charting library's Chinese locale) cannot be changed by the repository that vendors them.
const MINIFIED_BUNDLE = /\.min\.(?:js|css)$/i;
// In an HTML template the text between tags is user-facing copy; template comments stay English.
const HTML_TEMPLATE = /\.(?:html?|htm)$/i;
const HUGO_COMMENT_OPEN = /\{\{-?\s*\/\*/;
const HUGO_COMMENT_CLOSE = /\*\/\s*-?\}\}/;
const HTML_COMMENT_OPEN = "<!--";
const HTML_COMMENT_CLOSE = "-->";
const CONFIG_KEY =
  /(?:["'][^"']*[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF][^"']*["']\s*:)|(?:^|\s)[^:#"'\s]*[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF][^:#"']*\s*:/u;
// Quoted object keys are engineering identifiers; quoted string values (including
// human-facing CHANGELOG fixtures) are not configuration keys.
const QUOTED_CONFIG_KEY = /["'][^"']*[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF][^"']*["']\s*:/u;
const DOCUMENT_TRANSLATION_SUFFIX = /\.[a-z]{2,3}(?:[-_][a-z0-9]{2,8})?(?=\.md$)/i;
const LOCALE_DIRECTORY = /^(?:i18n|locale|locales|translation|translations|messages)$/i;
const LOCALE_TAG = /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})?$/i;
const NON_LOCALE_DIRECTORY = new Set([
  "src",
  "lib",
  "bin",
  "test",
  "tests",
  "fixtures",
  "expected",
]);
const LOCALE_FILE =
  /^(?:(?<stem>.+)\.)?(?<locale>[a-z]{2,3}(?:[-_][a-z0-9]{2,8})?)(?<marker>\.i18n)?\.(?<extension>json|ya?ml|toml|[cm]?[jt]sx?|po|pot|properties|arb|xml|strings|xcstrings|ftl|resx|ini|xlf|xliff)$/i;
const SUPPORTED_LOCALES = new Set(["en-US", "zh-CN"]);
const LOCALE_ALIASES = new Map([
  ["en", "en-US"],
  ["zh", "zh-CN"],
]);
const PRESERVED_DOCUMENT_PATH =
  /^(?:tests\/packs\/|tests\/fixtures\/|vendor\/|third_party\/|third-party\/|output\/)|(?:^|\/)(?:LICENSE|THIRD_PARTY_NOTICES)(?:\.|$)|(?:^|\/)tests\/(?:.*\/)?(?:expected|snapshots?|golden|baselines?)(?:\/|$)|(?:^|\/)tests\/.*\.expected\.md$/i;

export type LocaleResourceRoute = {
  canonicalPath: string;
  extension: string;
  identity: string;
  locale: string;
};

export { containsHan, detectNaturalLanguage };

function isHumanDocumentPath(path: string): boolean {
  return (
    HUMAN_DOCUMENT.test(path) &&
    !PRESERVED_DOCUMENT_PATH.test(path) &&
    !/(?:^|\/)node_modules\//i.test(path)
  );
}

function markdownWithoutFencedCode(content: string): string {
  let fence: { character: string; length: number } | null = null;
  return content
    .split(/\r?\n/)
    .map((line) => {
      if (fence) {
        const closing = new RegExp(`^\\s*${fence.character}{${fence.length},}\\s*$`);
        if (closing.test(line)) fence = null;
        return "";
      }
      const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
      if (marker) {
        fence = { character: marker[0] ?? "`", length: marker.length };
        return "";
      }
      return line;
    })
    .join("\n");
}

function markdownTableCells(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) return null;

  const cells: string[] = [];
  let current = "";
  let codeDelimiterLength = 0;

  for (let index = 0; index < trimmed.length; index += 1) {
    const character = trimmed[index] ?? "";
    if (character === "\\" && index + 1 < trimmed.length) {
      current += character + (trimmed[index + 1] ?? "");
      index += 1;
      continue;
    }
    if (character === "`") {
      let delimiterLength = 1;
      while (trimmed[index + delimiterLength] === "`") delimiterLength += 1;
      if (codeDelimiterLength === 0) codeDelimiterLength = delimiterLength;
      else if (delimiterLength === codeDelimiterLength) codeDelimiterLength = 0;
      current += "`".repeat(delimiterLength);
      index += delimiterLength - 1;
      continue;
    }
    if (character === "|" && codeDelimiterLength === 0) {
      cells.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  cells.push(current);

  if (cells.length < 4 || cells[0]?.trim() !== "" || cells.at(-1)?.trim() !== "") return null;
  return cells.slice(1, -1);
}

function markdownProseLine(line: string): string {
  return line
    .replace(/`[^`]*`/g, " ")
    .replace(/!?\[([^\]]*)\]\((?:<([^>]+)>|[^)\s]+)(?:\s+[^)]*)?\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, "")
    .replace(/[|*_~]/g, " ")
    .trim();
}

function markdownProse(content: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let isInHtmlComment = false;

  const flush = () => {
    if (current.length > 0) blocks.push(current.join(" "));
    current = [];
  };

  for (const raw of markdownWithoutFencedCode(content).split(/\r?\n/)) {
    let line = raw;
    if (isInHtmlComment) {
      const end = line.indexOf("-->");
      if (end < 0) continue;
      line = line.slice(end + 3);
      isInHtmlComment = false;
    }
    while (line.includes("<!--")) {
      const start = line.indexOf("<!--");
      const end = line.indexOf("-->", start + 4);
      if (end < 0) {
        line = line.slice(0, start);
        isInHtmlComment = true;
        break;
      }
      line = line.slice(0, start) + line.slice(end + 3);
    }

    const trimmed = line.trim();
    if (!trimmed || /^\[[^\]]+\]:\s/.test(trimmed)) {
      flush();
      continue;
    }
    if (/^#{1,6}\s+@[\w.-]+\/[\w./-]+\s*$/u.test(trimmed)) {
      flush();
      continue;
    }

    const tableCells = markdownTableCells(trimmed);
    if (tableCells) {
      flush();
      if (!tableCells.every((cell) => /^\s*:?-{3,}:?\s*$/.test(cell))) {
        for (const cell of tableCells) {
          const prose = markdownProseLine(cell);
          if (prose) blocks.push(prose);
        }
      }
      continue;
    }

    line = markdownProseLine(line);
    if (line) current.push(line);
    else flush();
  }
  flush();
  return blocks;
}

function changelogUnreleasedContent(content: string): string {
  const section = /^##\s+\[Unreleased\]\s*$/im.exec(content);
  if (!section) return "";
  const start = section.index + section[0].length;
  const nextSection = /^##\s+/m.exec(content.slice(start));
  return content.slice(start, nextSection ? start + nextSection.index : undefined);
}

function markdownDocumentContent(content: string): string {
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!match) return content;

  let metadata: unknown;
  try {
    metadata = parseYaml(match[1] ?? "");
  } catch {
    return content;
  }
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return content;

  const fields = metadata as Record<string, unknown>;
  const visibleCopy = ["title", "description", "summary", "caption", "alt"]
    .map((field) => fields[field])
    .filter((value): value is string => typeof value === "string");
  return [...visibleCopy, content.slice(match[0].length)].join("\n");
}

export function documentationLanguageViolations(path: string, content: string): string[] {
  if (!isHumanDocumentPath(path)) return [];
  const failures: string[] = [];
  if (DOCUMENT_TRANSLATION_SUFFIX.test(path)) {
    failures.push(
      `${path}: Maintained documentation must not be duplicated as per-language Markdown files.`
    );
  }
  const activeContent = /(?:^|\/)CHANGELOG\.md$/i.test(path)
    ? changelogUnreleasedContent(content)
    : markdownDocumentContent(content);
  for (const block of markdownProse(activeContent)) {
    const detected = detectNaturalLanguage(block);
    if (detected && detected !== "cmn") {
      failures.push(
        `${path}: Human-facing documentation must use Simplified Chinese; detected ${detected}.`
      );
    }
  }
  return [...new Set(failures)];
}

function localeSegmentIndex(path: string): number {
  const parts = path.split("/");
  return parts.findIndex((part, index) => LOCALE_DIRECTORY.test(part) && index < parts.length - 1);
}

export function localeResourceRoute(path: string): LocaleResourceRoute | null {
  const parts = path.split("/");
  const directoryIndex = localeSegmentIndex(path);
  if (directoryIndex < 0) return null;

  const fileName = parts.at(-1) ?? "";
  const fileMatch = LOCALE_FILE.exec(fileName);
  if (fileMatch?.groups) {
    const rawLocale = fileMatch.groups.locale ?? "";
    const normalizedLocale = rawLocale.replace("_", "-");
    const locale = LOCALE_ALIASES.get(normalizedLocale.toLowerCase()) ?? normalizedLocale;
    const prefix = parts.slice(0, -1).join("/");
    const stem = fileMatch.groups.stem ? `${fileMatch.groups.stem}.` : "";
    const marker = fileMatch.groups.marker ?? "";
    const identity = `${prefix}/${stem}{locale}${marker}.${fileMatch.groups.extension}`;
    return {
      // `en` and `zh` are established locale-module protocol keys in some
      // managed packages; retain their file names while validating them as
      // the only two supported locale resource sets.
      canonicalPath:
        LOCALE_ALIASES.has(normalizedLocale.toLowerCase()) || rawLocale === normalizedLocale
          ? path
          : path.replace(rawLocale, normalizedLocale),
      extension: (fileMatch.groups.extension ?? "").toLowerCase(),
      identity,
      locale,
    };
  }

  for (let index = directoryIndex + 1; index < parts.length - 1; index += 1) {
    const rawLocale = parts[index] ?? "";
    if (!LOCALE_TAG.test(rawLocale) || NON_LOCALE_DIRECTORY.has(rawLocale.toLowerCase())) continue;
    const normalizedLocale = rawLocale.replace("_", "-");
    const locale = LOCALE_ALIASES.get(normalizedLocale.toLowerCase()) ?? normalizedLocale;
    const identityParts = [...parts];
    identityParts[index] = "{locale}";
    return {
      canonicalPath:
        LOCALE_ALIASES.has(normalizedLocale.toLowerCase()) || rawLocale === normalizedLocale
          ? path
          : path.replace(rawLocale, normalizedLocale),
      extension: (fileName.split(".").at(-1) ?? "").toLowerCase(),
      identity: identityParts.join("/"),
      locale,
    };
  }
  return null;
}

function flattenResource(
  value: unknown,
  prefix = "",
  keys: string[] = [],
  strings: string[] = [],
  values = new Map<string, string>()
): { keys: string[]; strings: string[]; values: Map<string, string> } {
  if (typeof value === "string") {
    keys.push(prefix);
    strings.push(value);
    values.set(prefix, value);
    return { keys, strings, values };
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      flattenResource(item, `${prefix}[${index}]`, keys, strings, values);
    });
    if (value.length === 0) keys.push(prefix);
    return { keys, strings, values };
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) keys.push(prefix);
    for (const [key, item] of entries) {
      flattenResource(item, prefix ? `${prefix}.${key}` : key, keys, strings, values);
    }
    return { keys, strings, values };
  }
  keys.push(prefix);
  return { keys, strings, values };
}

function findTypeScriptObjectEnd(content: string, openingIndex: number): number {
  let depth = 0;
  let quote = "";
  let isEscaped = false;
  for (let index = openingIndex; index < content.length; index += 1) {
    const character = content[index] ?? "";
    const nextCharacter = content[index + 1] ?? "";
    if (quote) {
      if (isEscaped) isEscaped = false;
      else if (character === "\\") isEscaped = true;
      else if (character === quote) quote = "";
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      quote = character;
      continue;
    }
    if (character === "/" && nextCharacter === "/") {
      const newline = content.indexOf("\n", index + 2);
      index = newline === -1 ? content.length : newline;
      continue;
    }
    if (character === "/" && nextCharacter === "*") {
      const close = content.indexOf("*/", index + 2);
      if (close === -1) throw new Error("Unterminated TypeScript comment.");
      index = close + 1;
      continue;
    }
    if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  throw new Error("Unterminated TypeScript localization object.");
}

function normalizeTypeScriptObject(content: string): string {
  let uncommented = "";
  let quote = "";
  let isEscaped = false;
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index] ?? "";
    const nextCharacter = content[index + 1] ?? "";
    if (quote) {
      uncommented += character;
      if (isEscaped) isEscaped = false;
      else if (character === "\\") isEscaped = true;
      else if (character === quote) quote = "";
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      quote = character;
      uncommented += character;
      continue;
    }
    if (character === "/" && nextCharacter === "/") {
      const newline = content.indexOf("\n", index + 2);
      if (newline === -1) break;
      uncommented += "\n";
      index = newline;
      continue;
    }
    if (character === "/" && nextCharacter === "*") {
      const close = content.indexOf("*/", index + 2);
      if (close === -1) throw new Error("Unterminated TypeScript comment.");
      const comment = content.slice(index, close + 2);
      uncommented += comment.replace(/[^\r\n]/g, " ");
      index = close + 1;
      continue;
    }
    uncommented += character;
  }

  let normalized = "";
  quote = "";
  isEscaped = false;
  for (let index = 0; index < uncommented.length; index += 1) {
    const character = uncommented[index] ?? "";
    if (quote) {
      normalized += character;
      if (isEscaped) isEscaped = false;
      else if (character === "\\") isEscaped = true;
      else if (character === quote) quote = "";
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      quote = character;
      normalized += character;
      continue;
    }
    if (character === ",") {
      let next = index + 1;
      while (/\s/.test(uncommented[next] ?? "")) next += 1;
      if (uncommented[next] === "}" || uncommented[next] === "]") continue;
    }
    normalized += character;
  }
  return normalized;
}

function parseTypeScriptLocaleResource(path: string, content: string): unknown {
  const exportedObjects = [
    ...content.matchAll(/\bexport\s+const\s+[A-Za-z_$][\w$]*(?:\s*:[^=]+)?\s*=\s*\{/g),
  ];
  if (exportedObjects.length !== 1) {
    throw new Error(`Expected one exported localization object: ${path}`);
  }
  const declaration = exportedObjects[0];
  const openingIndex = (declaration?.index ?? -1) + (declaration?.[0].lastIndexOf("{") ?? -1);
  if (openingIndex < 0) throw new Error(`Missing localization object: ${path}`);
  const closingIndex = findTypeScriptObjectEnd(content, openingIndex);
  const parsed = JSON.parse(
    normalizeTypeScriptObject(content.slice(openingIndex, closingIndex + 1))
  );
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Localization resource must export an object: ${path}`);
  }
  return parsed;
}

type ParsedLocaleResource = {
  keys: string[];
  strings: string[];
  values: Map<string, string>;
};

function parseLocaleResource(path: string, content: string): ParsedLocaleResource {
  const extension = (path.split(".").at(-1) ?? "").toLowerCase();
  const parsed =
    extension === "json"
      ? JSON.parse(content)
      : extension === "yaml" || extension === "yml"
        ? parseYaml(content)
        : extension === "toml"
          ? parseToml(content)
          : extension === "ts"
            ? parseTypeScriptLocaleResource(path, content)
            : null;
  if (parsed === null) throw new Error(`Unsupported localization resource format: ${path}`);
  const flattened = flattenResource(parsed);
  return {
    keys: [...new Set(flattened.keys)].sort(),
    strings: flattened.strings,
    values: flattened.values,
  };
}

export function validateLocalizationValues(
  path: string,
  content: string,
  route: LocaleResourceRoute
): string[] {
  let resource: ParsedLocaleResource;
  try {
    resource = parseLocaleResource(path, content);
  } catch {
    return [`Localization resource is invalid or uses an unsupported format: ${path}.`];
  }
  return localizationValueViolations(resource, route);
}

function localizationValueViolations(
  resource: ParsedLocaleResource,
  route: LocaleResourceRoute,
  previousValues?: ReadonlyMap<string, string>
): string[] {
  const expectedLanguage = route.locale === "zh-CN" ? "cmn" : "eng";
  return [...resource.values].flatMap(([key, value], index) => {
    if (previousValues?.get(key) === value) return [];
    const detected = detectNaturalLanguage(value);
    return detected && detected !== expectedLanguage
      ? [`Localization string ${index + 1} must use ${route.locale}; detected ${detected}.`]
      : [];
  });
}

async function previousLocalizationValues(
  base: string | undefined,
  path: string,
  root: string
): Promise<ReadonlyMap<string, string> | undefined> {
  if (!base) return undefined;
  try {
    const content = await runText("git", ["show", `${base}:${path}`], { cwd: root });
    return parseLocaleResource(path, content).values;
  } catch {
    return undefined;
  }
}

function resourceKeyShape(resource: { keys: string[]; strings: string[] }): string {
  return JSON.stringify(resource.keys);
}

export async function validateLocalizationResourceChanges(
  changedPaths: readonly string[],
  head: string,
  root: string,
  base?: string
): Promise<string[]> {
  const routes = changedPaths.flatMap((path) => {
    const route = localeResourceRoute(path);
    return route ? [{ path, route }] : [];
  });
  if (routes.length === 0) return [];

  const tree = await runText("git", ["ls-tree", "-r", "--name-only", head], { cwd: root });
  const trackedPaths = new Set(tree.split("\n").filter(Boolean));
  const routeByIdentity = new Map<string, Array<{ path: string; route: LocaleResourceRoute }>>();
  for (const path of trackedPaths) {
    const route = localeResourceRoute(path);
    if (!route) continue;
    const entries = routeByIdentity.get(route.identity) ?? [];
    entries.push({ path, route });
    routeByIdentity.set(route.identity, entries);
  }

  const failures: string[] = [];
  const inspected = new Set<string>();
  for (const { path, route } of routes) {
    if (inspected.has(route.identity)) continue;
    inspected.add(route.identity);
    const peers = routeByIdentity.get(route.identity) ?? [];
    const languages = new Set(peers.map((entry) => entry.route.locale));
    if (
      trackedPaths.has(path) &&
      (!SUPPORTED_LOCALES.has(route.locale) || route.canonicalPath !== path)
    ) {
      failures.push(`${path}: localization resources must use the en-US or zh-CN locale ID.`);
      continue;
    }
    if (peers.length === 0) continue;
    const unexpected = [...languages].filter((language) => !SUPPORTED_LOCALES.has(language));
    if (unexpected.length > 0) {
      failures.push(`${path}: unsupported locale resources remain for ${unexpected.join(", ")}.`);
      continue;
    }
    if (languages.size !== SUPPORTED_LOCALES.size) {
      failures.push(`${path}: both en-US and zh-CN resources must be present.`);
      continue;
    }
    const enPath = peers.find((entry) => entry.route.locale === "en-US")?.path;
    const zhPath = peers.find((entry) => entry.route.locale === "zh-CN")?.path;
    if (!enPath || !zhPath) {
      failures.push(`${path}: both en-US and zh-CN resources must be present.`);
      continue;
    }
    let enText: string;
    let zhText: string;
    try {
      [enText, zhText] = await Promise.all([
        runText("git", ["show", `${head}:${enPath}`], { cwd: root }),
        runText("git", ["show", `${head}:${zhPath}`], { cwd: root }),
      ]);
    } catch {
      failures.push(`${path}: localization resources must be readable from the checked commit.`);
      continue;
    }
    let enResource: ParsedLocaleResource;
    let zhResource: ParsedLocaleResource;
    try {
      enResource = parseLocaleResource(enPath, enText);
      zhResource = parseLocaleResource(zhPath, zhText);
    } catch {
      failures.push(`${path}: localization resource syntax or format is invalid.`);
      continue;
    }
    if (resourceKeyShape(enResource) !== resourceKeyShape(zhResource)) {
      failures.push(`${path}: en-US and zh-CN resources must have matching keys.`);
    }
    const [previousEnValues, previousZhValues] = await Promise.all([
      previousLocalizationValues(base, enPath, root),
      previousLocalizationValues(base, zhPath, root),
    ]);
    failures.push(
      ...localizationValueViolations(
        enResource,
        peers.find((entry) => entry.path === enPath)?.route as LocaleResourceRoute,
        previousEnValues
      )
    );
    failures.push(
      ...localizationValueViolations(
        zhResource,
        peers.find((entry) => entry.path === zhPath)?.route as LocaleResourceRoute,
        previousZhValues
      )
    );
  }
  return failures;
}

function markdownLinkTargets(content: string): string[] {
  const text = markdownWithoutFencedCode(content)
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/`[^`]*`/g, "");
  const targets: string[] = [];
  const pattern = /!?\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+[^)]*)?\)/g;
  for (const match of text.matchAll(pattern)) {
    const target = match[1] ?? match[2];
    if (target) targets.push(target);
  }
  const referencePattern = /^\s*\[[^\]]+\]:\s*(?:<([^>]+)>|(\S+))/gm;
  for (const match of text.matchAll(referencePattern)) {
    const target = match[1] ?? match[2];
    if (target) targets.push(target);
  }
  return targets;
}

export function markdownLinkViolations(
  sourcePath: string,
  content: string,
  trackedPaths: ReadonlySet<string>
): string[] {
  if (!isHumanDocumentPath(sourcePath)) return [];
  const failures: string[] = [];
  for (const rawTarget of markdownLinkTargets(content)) {
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(rawTarget) || rawTarget.startsWith("#")) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawTarget);
    } catch {
      failures.push(`${sourcePath}: malformed relative Markdown link: ${rawTarget}.`);
      continue;
    }
    const target = decoded.split(/[?#]/, 1)[0] ?? "";
    if (!target) continue;
    const candidate = posix
      .normalize(
        target.startsWith("/") ? target.slice(1) : posix.join(posix.dirname(sourcePath), target)
      )
      .replace(/\/$/, "");
    const possiblePaths = [candidate, `${candidate}.md`, `${candidate}/README.md`];
    const isTracked =
      possiblePaths.some((path) => trackedPaths.has(path)) ||
      [...trackedPaths].some((path) => path.startsWith(`${candidate}/`));
    if (!isTracked) failures.push(`${sourcePath}: broken relative Markdown link: ${rawTarget}.`);
  }
  return failures;
}

async function readCommitFile(head: string, path: string, root: string): Promise<string> {
  return runText("git", ["show", `${head}:${path}`], { cwd: root });
}

function hasNonEnglishEngineeringProse(value: string): boolean {
  if (/^\s*[A-Za-z]{3,}ed\s+(?:a|an|the|no)\b/i.test(value)) return false;
  // Short ASCII phrases do not contain enough evidence for reliable language identification.
  // Keep script and accented-language checks while avoiding false positives for English errors.
  if (/^[\x20-\x7E]*$/.test(value)) {
    const words = value.match(/[A-Za-z]{2,}/g) ?? [];
    const letters = value.match(/[A-Za-z]/g) ?? [];
    if (words.length < 8 || letters.length < 64) return false;
  }
  const detected = detectNaturalLanguage(value, { englishConfidenceThreshold: 0.75 });
  return Boolean(detected && detected !== "eng");
}

function staticUiCopy(line: string): boolean {
  // TypeScript generic arguments such as Promise<void> are not JSX tags.
  const markupSource = line
    .replace(/\b[A-Za-z_$][\w$]*<(?!\/)[^<>]*>/g, (match, offset, source) =>
      /<\/?[A-Za-z][^>]*>\s*$/.test(source.slice(0, offset)) ? match : " "
    )
    .replace(/=>/g, " ");
  const hasMarkup = /<\/?[A-Za-z][^>]*>/u.test(markupSource);
  const markupText = markupSource.replace(/^[\s\S]*?(?=<\/?[A-Za-z])/u, " ");
  const copy = hasMarkup
    ? markupText
        .replace(/<!--[\s\S]*?-->/g, " ")
        .replace(/\{\{[\s\S]*?\}\}/g, " ")
        .replace(/<%[\s\S]*?%>/g, " ")
        .replace(/<[^>]*>/g, " ")
        .replace(/\{([^{}]*)\}/g, (_match, expression: string) => {
          const value = expression.trim();
          if (/\b(?:t|i18n|translate|formatMessage)\s*\(/i.test(value)) return " ";
          return /^(['"])[\s\S]*\1$/.test(value) ? value.slice(1, -1) : " ";
        })
    : "";
  if (/[\p{L}\p{Script=Han}]/u.test(copy)) return true;
  const visibleAttribute =
    /\b(?:alt|aria-label|description|errorMessage|helperText|label|placeholder|title|tooltip|value)\s*=\s*(?:"([^"]+)"|'([^']+)'|\{\s*(['"])([\s\S]*?)\3\s*\})/gi;
  for (const match of line.matchAll(visibleAttribute)) {
    const expression = match[4]?.trim();
    if (expression !== undefined && !/^(['"])[\s\S]*\1$/.test(expression)) continue;
    const value = expression === undefined ? (match[1] ?? match[2] ?? "") : expression.slice(1, -1);
    if (/[\p{L}\p{Script=Han}]/u.test(value)) return true;
  }
  return false;
}

function staticUiFieldCopy(path: string, line: string): boolean {
  if (NON_UI_COPY_DATA_PATH.test(path)) return false;
  const field =
    /\b(?:ariaLabel|buttonText|copy|description|emptyText|errorMessage|helperText|label|message|placeholder|text|title|tooltip|value)\w*\s*(?::|=)\s*(?:"([^"]+)"|'([^']+)'|\{\s*(['"])([\s\S]*?)\3\s*\})/i.exec(
      line
    );
  const value = field?.[1] ?? field?.[2] ?? field?.[4] ?? "";
  return /[\p{L}\p{Script=Han}]/u.test(value);
}

function userInterfaceCode(path: string): boolean {
  const localizationModule =
    LOCALIZATION_DIRECTORY.test(path) &&
    localeResourceRoute(path) === null &&
    /\.[cm]?[jt]sx?$/i.test(path);
  return (
    (localizationModule ||
      /\.(?:html?|jsx|tsx|vue|svelte)$/i.test(path) ||
      (/(?:^|\/)(?:ui|views?|components?|screens?|pages?|frontend|web|desktop|mobile)(?:\/|$)/i.test(
        path
      ) &&
        /\.[cm]?[jt]sx?$/i.test(path))) &&
    !/(?:^|\/)(?:tests?|__tests__|fixtures|expected)\//i.test(path) &&
    !/\.(?:spec|test)\.[cm]?[jt]sx?$/i.test(path)
  );
}

function stripQuotedStrings(line: string): string {
  return line
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/`(?:\\.|[^`\\])*`/g, "``");
}

function stripCodeLiterals(line: string, shouldStripRegularExpressions = true): string {
  let result = "";
  let index = 0;
  let previousToken = "";
  let previousSignificant = "";

  while (index < line.length) {
    const character = line[index] ?? "";
    const nextCharacter = line[index + 1] ?? "";

    if (character === "/" && (nextCharacter === "/" || nextCharacter === "*")) {
      result += line.slice(index);
      break;
    }

    if (character === "'" || character === '"' || character.charCodeAt(0) === 96) {
      let cursor = index + 1;
      while (cursor < line.length) {
        if (line[cursor] === "\\") {
          cursor += 2;
          continue;
        }
        if (line[cursor] === character) {
          cursor += 1;
          break;
        }
        cursor += 1;
      }
      result += " ";
      index = cursor;
      previousToken = "literal";
      previousSignificant = "x";
      continue;
    }

    const canStartRegularExpression =
      previousSignificant === "" ||
      /[([{,:;=!?&|+*%^~<>-]/.test(previousSignificant) ||
      REGEX_PREFIX_KEYWORDS.has(previousToken);
    if (character === "/" && canStartRegularExpression && shouldStripRegularExpressions) {
      let cursor = index + 1;
      let isInCharacterClass = false;
      let isEscaped = false;
      while (cursor < line.length) {
        const current = line[cursor] ?? "";
        if (isEscaped) {
          isEscaped = false;
        } else if (current === "\\") {
          isEscaped = true;
        } else if (current === "[" && !isInCharacterClass) {
          isInCharacterClass = true;
        } else if (current === "]" && isInCharacterClass) {
          isInCharacterClass = false;
        } else if (current === "/" && !isInCharacterClass) {
          cursor += 1;
          while (/[a-z]/i.test(line[cursor] ?? "")) cursor += 1;
          break;
        } else if (current === "\n" || current === "\r") {
          break;
        }
        cursor += 1;
      }
      if (cursor > index + 1 && line[cursor - 1] !== "\n" && line[cursor - 1] !== "\r") {
        result += " ";
        index = cursor;
        previousToken = "literal";
        previousSignificant = "x";
        continue;
      }
    }

    if (/[A-Za-z_$]/.test(character)) {
      let cursor = index + 1;
      while (/[\w$]/.test(line[cursor] ?? "")) cursor += 1;
      const token = line.slice(index, cursor);
      result += token;
      previousToken = token;
      previousSignificant = token.at(-1) ?? "";
      index = cursor;
      continue;
    }

    result += /\s/.test(character) ? " " : character;
    if (!/\s/.test(character)) {
      previousToken = "";
      previousSignificant = character;
    }
    index += 1;
  }
  return result;
}

function hasConfigurationKeyViolation(path: string, line: string): boolean {
  const isSourceCode = /\.[cm]?[jt]sx?$/i.test(path);
  if (NON_UI_COPY_DATA_PATH.test(path) || (!isSourceCode && !STRUCTURED_CONFIGURATION.test(path))) {
    return false;
  }
  return QUOTED_CONFIG_KEY.test(line) || CONFIG_KEY.test(stripQuotedStrings(line));
}

function quotedStringValues(line: string): string[] {
  return [...line.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g)].map((match) =>
    (match[0] ?? "").slice(1, -1)
  );
}

function engineeringCommentText(path: string, line: string): string {
  const source = stripQuotedStrings(line);
  const extension = (path.split(".").at(-1) ?? "").toLowerCase();
  if (["js", "jsx", "ts", "tsx", "mjs", "cjs", "mts", "cts", "css", "scss"].includes(extension)) {
    return [...source.matchAll(/\/\*.*?(?:\*\/|$)|\/\/.*$/g)]
      .map((match) => match[0].replace(/^\/\*|^\/\/|\*\/$/g, ""))
      .join(" ");
  }
  if (["py", "rb", "sh", "bash", "yml", "yaml", "toml", "ini", "ps1"].includes(extension)) {
    return /^\s*#.*$/.exec(source)?.[0].replace(/^\s*#/, "") ?? "";
  }
  if (["sql", "lua"].includes(extension)) {
    return /--.*$/.exec(source)?.[0].replace(/^--/, "") ?? "";
  }
  return "";
}

function machineTextHasUnsupportedLanguage(line: string): boolean {
  const executable = stripCodeLiterals(line).replace(/\/\*.*?(?:\*\/|$)|\/\/.*$/g, "");
  const outputs =
    /\b(?:console\.(?:log|error|warn|info|debug)\s*\(|(?:[A-Za-z_$][\w$]*\.)*logger\w*(?:\.(?:log|error|warn|info|debug))?\s*\(|log\w*\s*\(|throw\s+new\s+\w*Error\b|new\s+\w*Error\s*\(|raise\s+\w*Error\b|logging\.\w+\s*\(|print\s*\()/i.test(
      executable
    );
  const testCall = /\b(?:describe|it|test)\s*\(/i.test(executable);
  const templateDelimiter = String.fromCharCode(96);
  const testDescriptionPattern = new RegExp(
    "\\b(?:describe|it|test)\\s*\\(\\s*(?:'((?:\\\\.|[^'\\\\])*)'|\\x22((?:\\\\.|[^\\x22\\\\])*)\\x22|" +
      templateDelimiter +
      "((?:\\\\.|[^" +
      templateDelimiter +
      "\\\\])*)" +
      templateDelimiter +
      ")",
    "i"
  );
  const testDescription = testCall ? testDescriptionPattern.exec(line) : null;
  const values = outputs
    ? quotedStringValues(line)
    : testDescription
      ? [testDescription[1] ?? testDescription[2] ?? testDescription[3] ?? ""]
      : [];
  return values.some((value) => containsHan(value) || hasNonEnglishEngineeringProse(value));
}
export type HtmlCommentState = { inComment: false } | { inComment: true; kind: "html" | "hugo" };

const NO_HTML_COMMENT: HtmlCommentState = { inComment: false };

type HtmlCommentScan = { state: HtmlCommentState; commentText: string };

// Collect the comment text one HTML template line carries and the comment state after it, so a
// multi-line `<!-- -->` or `{{/* */}}` block keeps every body line attributed to the comment.
export function scanHtmlComments(state: HtmlCommentState, line: string): HtmlCommentScan {
  let current = state;
  const pieces: string[] = [];
  let index = 0;
  while (index < line.length) {
    if (current.inComment) {
      let closer: { index: number; length: number } | null = null;
      if (current.kind === "hugo") {
        const match = HUGO_COMMENT_CLOSE.exec(line.slice(index));
        closer = match ? { index: match.index, length: match[0].length } : null;
      } else {
        const at = line.indexOf(HTML_COMMENT_CLOSE, index);
        closer = at === -1 ? null : { index: at, length: HTML_COMMENT_CLOSE.length };
      }
      if (!closer) {
        pieces.push(line.slice(index));
        break;
      }
      pieces.push(line.slice(index, index + closer.index));
      index += closer.index + closer.length;
      current = NO_HTML_COMMENT;
      continue;
    }
    const htmlOpen = line.indexOf(HTML_COMMENT_OPEN, index);
    const hugoMatch = HUGO_COMMENT_OPEN.exec(line.slice(index));
    const hugoOpen = hugoMatch ? index + hugoMatch.index : -1;
    if (htmlOpen === -1 && hugoOpen === -1) {
      break;
    }
    const hugoMarker = hugoMatch?.[0].length ?? 0;
    const opensHtml = htmlOpen !== -1 && (hugoOpen === -1 || htmlOpen < hugoOpen);
    current = { inComment: true, kind: opensHtml ? "html" : "hugo" };
    index = opensHtml ? htmlOpen + HTML_COMMENT_OPEN.length : hugoOpen + hugoMarker;
  }
  return { state: current, commentText: pieces.join("") };
}

export function engineeringLineViolation(
  path: string,
  line: string,
  templateComments = ""
): string | null {
  const isStaticUiField = staticUiFieldCopy(path, line);
  if (
    MARKDOWN.test(path) ||
    localeResourceRoute(path) !== null ||
    CONTENT_FILE.test(path) ||
    MINIFIED_BUNDLE.test(path)
  ) {
    return null;
  }
  if (HTML_TEMPLATE.test(path)) {
    if (machineTextHasUnsupportedLanguage(line)) {
      return "Logs, errors, and test descriptions must use English.";
    }
    if (userInterfaceCode(path) && staticUiCopy(line)) {
      return "User-facing copy must come from the zh-CN or en-US localization resources.";
    }
    if (containsHan(templateComments) || hasNonEnglishEngineeringProse(templateComments)) {
      return "Engineering identifiers and comments must use English.";
    }
    return null;
  }
  if ((userInterfaceCode(path) && staticUiCopy(line)) || isStaticUiField) {
    return "User-facing copy must come from the zh-CN or en-US localization resources.";
  }
  if (WORKFLOW.test(path)) {
    // GitHub requires these exact existing display names to select the source workflows.
    if (
      (path === ".github/workflows/apply-repository-settings.yml" &&
        line.trim() === 'workflows: ["自动 · 总控调度"]') ||
      (path === ".github/workflows/intake.yml" && line.trim() === 'workflows: ["自动 · PR 分发"]')
    ) {
      return null;
    }
    // The name: field and workflow_dispatch input descriptions are user-facing copy
    // shown in the Actions UI, not engineering identifiers or comments.
    const humanField = /^\s*(?:-\s*)?(name|description)\s*:\s*(.*)$/i.exec(line);
    if (humanField) {
      const value = (humanField[2] ?? "").replace(/^['"]|['"]$/g, "");
      const detected = detectNaturalLanguage(value);
      return detected && detected !== "eng" && detected !== "cmn"
        ? "Workflow names and descriptions must use English or Simplified Chinese."
        : null;
    }
    const workflowSelector = /^\s*workflows\s*:\s*(.*)$/i.exec(line);
    if (workflowSelector) {
      const selector = workflowSelector[1] ?? "";
      const values = quotedStringValues(selector);
      if (
        containsHan(selector) ||
        values.some((value) => containsHan(value) || hasNonEnglishEngineeringProse(value)) ||
        (values.length === 0 && hasNonEnglishEngineeringProse(selector))
      ) {
        return "Workflow engineering text must use English.";
      }
      return null;
    }
    const runField = /^\s*run\s*:\s*(.*)$/i.exec(line);
    if (runField) {
      const command = runField[1] ?? "";
      const output = /\b(?:echo|printf)\s+(?:-e\s+)?(.+)$/i.exec(command)?.[1];
      const values = quotedStringValues(output ?? command);
      if (
        containsHan(output ?? command) ||
        values.some((value) => containsHan(value) || hasNonEnglishEngineeringProse(value)) ||
        (output && values.length === 0 && hasNonEnglishEngineeringProse(output))
      ) {
        return "Workflow engineering text must use English.";
      }
      return null;
    }
    const inlineOutput = /^\s*(?:echo|printf)\s+(?:-e\s+)?(.+)$/i.exec(line)?.[1];
    if (
      inlineOutput &&
      (containsHan(inlineOutput) ||
        quotedStringValues(inlineOutput).some(
          (value) => containsHan(value) || hasNonEnglishEngineeringProse(value)
        ) ||
        (quotedStringValues(inlineOutput).length === 0 &&
          hasNonEnglishEngineeringProse(inlineOutput)))
    ) {
      return "Workflow engineering text must use English.";
    }
    if (QUOTED_CONFIG_KEY.test(line) || CONFIG_KEY.test(stripQuotedStrings(line))) {
      return "Configuration keys must use English.";
    }
    const commentText = engineeringCommentText(path, line);
    if (containsHan(commentText) || hasNonEnglishEngineeringProse(commentText)) {
      return "Workflow engineering comments must use English.";
    }
    return null;
  }
  // DOM snapshots contain rendered user-facing text on indented text nodes.
  if (/\.snap$/i.test(path) && /^\s{2,}[^<>/`{}]+\s*$/u.test(line)) {
    return null;
  }
  // A regex passed to an assertion is expected UI data, not a test description.
  // Remove only the regex literal so adjacent comments remain subject to the gate.
  if (/(?:\.spec|\.test)\.[cm]?[jt]sx?$/i.test(path)) {
    line = line.replace(/(\.toMatch\(\s*)\/(?:\\.|[^/\\])+\/[a-z]*(\s*\))/g, '$1""$2');
  }
  if (hasConfigurationKeyViolation(path, line)) {
    return "Configuration keys must use English.";
  }
  if (machineTextHasUnsupportedLanguage(line)) {
    return "Logs, errors, and test descriptions must use English.";
  }
  const engineeringText = stripCodeLiterals(line, NON_UI_COPY_DATA_PATH.test(path));
  const commentText = engineeringCommentText(path, line);
  if (containsHan(engineeringText) || (commentText && hasNonEnglishEngineeringProse(commentText))) {
    return "Engineering identifiers and comments must use English.";
  }
  return null;
}

const QUOTED_ESCAPES: Record<string, number> = {
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
  '"': 0x22,
  "\\": 0x5c,
};

// Git writes a path with non-ASCII or special characters as a C-style quoted string with octal
// escapes, for example `+++ "b/\350\201\224.md"`; decode it back into the real path.
function unquoteGitPath(quoted: string): string {
  const bytes: number[] = [];
  const inner = quoted.slice(1, -1);
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index] ?? "";
    if (char !== "\\") {
      bytes.push(...Buffer.from(char, "utf8"));
      continue;
    }
    const octal = /^[0-7]{3}/.exec(inner.slice(index + 1, index + 4))?.[0];
    if (octal) {
      bytes.push(Number.parseInt(octal, 8));
      index += 3;
      continue;
    }
    const escaped = inner[index + 1] ?? "";
    bytes.push(QUOTED_ESCAPES[escaped] ?? escaped.charCodeAt(0));
    index += 1;
  }
  return Buffer.from(bytes).toString("utf8");
}

/** Path named by a `+++ ` diff header, or null for `/dev/null` and unrecognised headers. */
export function diffHeaderPath(header: string): string | null {
  if (!header.startsWith("+++ ")) {
    return null;
  }
  const target = header.slice(4).replace(/\t.*$/, "");
  const unquoted = target.startsWith('"') && target.endsWith('"') ? unquoteGitPath(target) : target;
  return unquoted.startsWith("b/") ? unquoted.slice(2) : null;
}

async function approvedWorkflowPaths(head: string, root: string): Promise<Set<string>> {
  const approved = new Set<string>();
  const policyPath = join(dirname(fileURLToPath(import.meta.url)), "../policies/security.json");
  let policy: unknown;
  try {
    policy = JSON.parse(await readFile(policyPath, "utf8"));
  } catch {
    return approved;
  }
  const entries = (policy as { approved_workflows?: unknown })?.approved_workflows;
  if (!Array.isArray(entries)) return approved;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const path = (entry as { path?: unknown }).path;
    const sha256 = (entry as { sha256?: unknown }).sha256;
    if (typeof path !== "string" || typeof sha256 !== "string") continue;
    try {
      const content = (
        await runCommand("git", ["show", `${head}:${path}`], { cwd: root })
      ).toString("utf8");
      const digest = createHash("sha256")
        .update(content.replace(/\r\n/g, "\n"), "utf8")
        .digest("hex");
      if (digest === sha256) approved.add(path);
    } catch {
      // An absent or unreadable workflow is not an approved workflow.
    }
  }
  return approved;
}

export async function validateEngineeringDiff(
  base: string,
  head: string,
  root: string,
  trusted: SourceImportBaseline | readonly SourceImportBaseline[] = SOURCE_IMPORT_BASELINES,
  sharedPaths?: readonly string[]
): Promise<{ files: number; additions: number; failures: number }> {
  let path = "";
  let templateCommentState: HtmlCommentState = NO_HTML_COMMENT;
  let files = 0;
  let additions = 0;
  let failures = 0;
  const seen = new Set<string>();
  const comparisonBase = await resolveEngineeringDiffBase(base, root, trusted);
  const approvedWorkflows = await approvedWorkflowPaths(head, root);
  for await (const raw of runTextLines(
    "git",
    ["diff", "--unified=0", "--diff-filter=ACMR", comparisonBase, head],
    { cwd: root }
  )) {
    if (raw.startsWith("diff --git ")) {
      // A header that is not recognised below must not inherit the previous file's path.
      path = "";
      continue;
    }
    if (raw.startsWith("+++ ")) {
      path = diffHeaderPath(raw) ?? "";
      templateCommentState = NO_HTML_COMMENT;
      if (path && !seen.has(path)) {
        seen.add(path);
        files += 1;
        if (
          /[^\p{ASCII}]/u.test(path) &&
          !PRESERVED_DOCUMENT_PATH.test(path) &&
          !/(?:^|\/)(?:content|fixtures|uploads|user-content)\//i.test(path)
        ) {
          console.log(
            `::error file=${path}::Maintained filenames and directories must use English.`
          );
          failures += 1;
        }
      }
      continue;
    }
    if (!path || !raw.startsWith("+") || raw.startsWith("+++")) {
      continue;
    }
    additions += 1;
    if (approvedWorkflows.has(path)) continue;
    const line = raw.slice(1);
    let templateComments = "";
    if (HTML_TEMPLATE.test(path)) {
      const scanned = scanHtmlComments(templateCommentState, line);
      templateCommentState = scanned.state;
      templateComments = scanned.commentText;
    }
    const violation = engineeringLineViolation(path, line, templateComments);
    if (violation) {
      console.log(`::error file=${path}::${path}: ${violation}`);
      failures += 1;
    }
  }
  const diffText = sharedPaths
    ? undefined
    : await runText(
        "git",
        ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=ACDMR", comparisonBase, head],
        { cwd: root }
      );
  const contentPaths = [
    ...new Set([...seen, ...(sharedPaths ?? diffText?.split("\0").filter(Boolean) ?? [])]),
  ].filter((path) => isHumanDocumentPath(path) || localeResourceRoute(path) !== null);
  if (contentPaths.length > 0) {
    const tree = await runText("git", ["ls-tree", "-r", "--name-only", head], { cwd: root });
    const trackedPaths = new Set(tree.split("\n").filter(Boolean));
    for (const path of contentPaths) {
      if (isHumanDocumentPath(path) && trackedPaths.has(path)) {
        let content: string;
        try {
          content = await readCommitFile(head, path, root);
        } catch {
          console.log(
            `::error file=${path}::Changed documentation must be readable from the checked commit.`
          );
          failures += 1;
          continue;
        }
        for (const violation of documentationLanguageViolations(path, content)) {
          console.log(`::error file=${path}::${violation}`);
          failures += 1;
        }
        for (const violation of markdownLinkViolations(path, content, trackedPaths)) {
          console.log(`::error file=${path}::${violation}`);
          failures += 1;
        }
      }
    }
    for (const violation of await validateLocalizationResourceChanges(
      contentPaths,
      head,
      root,
      comparisonBase
    )) {
      console.log(`::error::${violation}`);
      failures += 1;
    }
  }
  return { files, additions, failures };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 3) {
    throw new CliError(
      "Usage: validate-engineering-language.ts <base-sha> <head-sha> <repo-root>",
      64
    );
  }
  const [base = "", head = "", root = ""] = args;
  const sharedPath = process.env.AW_SHARED_CHANGE_SET;
  const shared =
    sharedPath && shouldUseTrustedChangeSet(base)
      ? await readSharedChangeSet(sharedPath)
      : undefined;
  const result = await validateEngineeringDiff(base, head, root, undefined, shared?.changed_files);
  await appendLines(process.env.GITHUB_STEP_SUMMARY, [
    "## Engineering language",
    "",
    `- Changed files: ${result.files}`,
    `- Added lines: ${result.additions}`,
    `- Violations: ${result.failures}`,
    "",
    "Rule: engineering identifiers, comments, logs, errors, and PR titles use English; maintained Markdown prose uses Simplified Chinese; UI copy uses complete en-US and zh-CN resources; code samples, URLs, user content, third-party material, and legal text are classified separately.",
  ]);
  if (result.failures > 0) {
    process.exit(1);
  }
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
