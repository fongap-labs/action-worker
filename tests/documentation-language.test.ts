import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { containsHan } from "../scripts/contains-han-characters.ts";
import {
  documentationLanguageViolations,
  engineeringLineViolation,
  localeResourceRoute,
  markdownLinkViolations,
  validateLocalizationResourceChanges,
  validateLocalizationValues,
} from "../scripts/validate-engineering-language.ts";

const run = promisify(execFile);
const productFixtures = /^tests\/packs\//;
const translationCopy = /\.[a-z]{2,3}(?:[-_][a-z0-9]{2,8})?\.md$/i;
const preservedDocument = /(?:^|\/)(?:LICENSE|THIRD_PARTY_NOTICES)(?:\.|$)/i;

async function trackedPaths(): Promise<string[]> {
  const { stdout } = await run("git", ["ls-files"]);
  return stdout.split("\n").filter(Boolean);
}

async function trackedMarkdown(): Promise<string[]> {
  return (await trackedPaths()).filter(
    (path) => /\.(?:md|mdx|markdown)$/i.test(path) && !productFixtures.test(path)
  );
}

test("all maintained Markdown, including agent instructions, uses Simplified Chinese prose", async () => {
  const violations: string[] = [];
  for (const path of await trackedMarkdown()) {
    const content = await readFile(path, "utf8");
    violations.push(
      ...documentationLanguageViolations(path, content).map((message) => `${path}: ${message}`)
    );
  }
  assert.deepEqual(violations, []);
});

test("TypeScript generic types are not mistaken for JSX copy", () => {
  const genericLines = [
    [
      "apps/desktop/src/network-settings.ts",
      "export async function applyDesktopNetworkPreference(): Promise<void> {",
    ],
    [
      "apps/desktop/src/settings-file.ts",
      "const networkPreferenceSchema: z.ZodType<DesktopNetworkPreference> = z.discriminatedUnion('mode', [])",
    ],
    [
      "packages/client/ui-settings-general/src/client/DesktopNetworkRow.tsx",
      "select(preference: DesktopNetworkPreference): Promise<boolean>",
    ],
    [
      "packages/client/ui-settings-general/src/client/DesktopNetworkRow.tsx",
      "PropsRuntime<'settings.general.item'> & PropsLocale<'settings'>",
    ],
  ] as const;
  for (const [path, line] of genericLines) {
    assert.equal(engineeringLineViolation(path, line), null, `${path}: ${line}`);
  }
  assert.equal(
    engineeringLineViolation(
      "packages/client/ui-example/src/Component.tsx",
      "return <div>Network settings</div>"
    ),
    "User-facing copy must come from the zh-CN or en-US localization resources."
  );
  assert.equal(
    engineeringLineViolation(
      "packages/client/ui-example/src/Component.tsx",
      "return <div className={css.root} />"
    ),
    null
  );
  assert.equal(
    engineeringLineViolation(
      "packages/client/ui-example/src/Component.tsx",
      "return <div>{t('settings.title')}</div>"
    ),
    null
  );
  const jsxLines = [
    [
      "packages/client/ui-settings-general/src/client/DesktopNetworkRow.tsx",
      "return <div className={css.root} aria-label={t('desktop.network.title')}>",
    ],
    [
      "packages/client/ui-settings-general/src/client/DesktopNetworkRow.tsx",
      '<Menu open={isOpen} onClose={() => { setIsOpen(false) }} portal align="end"',
    ],
    [
      "packages/client/ui-settings-general/src/client/DesktopNetworkRow.tsx",
      "{state.hasFailed && <div role=\"alert\">{t('desktop.network.error')}</div>}",
    ],
    [
      "packages/client/ui-settings-general/src/client/DesktopNetworkRow.tsx",
      "return <input aria-label={label} />",
    ],
  ] as const;
  for (const [path, line] of jsxLines) {
    assert.equal(engineeringLineViolation(path, line), null, `${path}: ${line}`);
  }
  assert.equal(
    engineeringLineViolation(
      "packages/client/ui-example/src/Component.tsx",
      'return <input aria-label="Network proxy" />'
    ),
    "User-facing copy must come from the zh-CN or en-US localization resources."
  );
});

test("engineering language checks classify content by path and executable use", () => {
  const makeNonEnglishSample = (...codePoints: number[]) => String.fromCodePoint(...codePoints);
  const catalogDescription = makeNonEnglishSample(
    0x63d2,
    0x4ef6,
    0x76ee,
    0x5f55,
    0x8bf4,
    0x660e,
    0x7531,
    0x7ef4,
    0x62a4,
    0x8005,
    0x586b,
    0x5199,
    0x3002
  );
  const loggerReference =
    "ctx.logger " +
    makeNonEnglishSample(0x4e0e) +
    " logging.info " +
    makeNonEnglishSample(
      0x662f,
      0x76ee,
      0x5f55,
      0x8bb0,
      0x5f55,
      0x7684,
      0x65e5,
      0x5fd7,
      0x63a5,
      0x53e3,
      0x3002
    );
  const regexSample = makeNonEnglishSample(0x4e2d, 0x6587, 0x6837, 0x672c);
  const configurationKey = makeNonEnglishSample(0x4e2d, 0x6587, 0x952e);
  const userLabel = makeNonEnglishSample(0x8bbe, 0x7f6e, 0x540d, 0x79f0);
  const diagnosticMessage = makeNonEnglishSample(0x4e2d, 0x6587, 0x8bca, 0x65ad, 0x6d88, 0x606f);
  const testTitle = makeNonEnglishSample(0x4e2d, 0x6587, 0x6d4b, 0x8bd5, 0x6807, 0x9898);

  assert.equal(
    engineeringLineViolation(
      "scripts/gen-cordis-catalog.ts",
      `const entry = { description: "${catalogDescription}" };`
    ),
    null
  );
  assert.equal(
    engineeringLineViolation("scripts/api-catalog.ts", `const note = "${loggerReference}";`),
    null
  );
  assert.equal(
    engineeringLineViolation(
      "packages/util/official-bundles/src/catalog.generated.ts",
      `const entry = { description: "${catalogDescription}" };`
    ),
    null
  );
  assert.equal(
    engineeringLineViolation(
      "packages/extensions/cordis-client-runner/src/client/api-catalog.ts",
      `const entry = { description: "${catalogDescription}" };`
    ),
    null
  );
  assert.equal(
    engineeringLineViolation(
      "scripts/verify-doc.ts",
      `const hasUnsupportedText = /${regexSample}/u.test(value);`
    ),
    null
  );
  assert.equal(
    engineeringLineViolation("src/view.tsx", `const pattern = /${regexSample}/;`),
    "Engineering identifiers and comments must use English."
  );
  assert.equal(
    engineeringLineViolation(
      "scripts/gen-config-catalog.ts",
      `const example = '${JSON.stringify({ [configurationKey]: "value" })}';`
    ),
    null
  );
  assert.equal(
    engineeringLineViolation(
      "config/settings.json",
      `${JSON.stringify(configurationKey)}: "value",`
    ),
    "Configuration keys must use English."
  );
  assert.equal(
    engineeringLineViolation(
      "packages/client/ui-example/src/client/Item.tsx",
      `const field = { label: "${userLabel}" };`
    ),
    "User-facing copy must come from the zh-CN or en-US localization resources."
  );
  assert.equal(
    engineeringLineViolation("scripts/diagnostics.ts", `logger.warn("${diagnosticMessage}");`),
    "Logs, errors, and test descriptions must use English."
  );
  assert.equal(
    engineeringLineViolation("scripts/diagnostics.test.ts", `test("${testTitle}", () => {});`),
    "Logs, errors, and test descriptions must use English."
  );
  assert.equal(
    engineeringLineViolation(
      "scripts/diagnostics.test.ts",
      "test(" + String.fromCharCode(96) + testTitle + String.fromCharCode(96) + ", () => {});"
    ),
    "Logs, errors, and test descriptions must use English."
  );

  const englishEngineeringText: Array<[string, string]> = [
    [
      "packages/client/ui-user-questions/tests/QuestionReplyView.client.spec.tsx",
      "it('names answered batches in Chinese', () => {",
    ],
    [
      "scripts/cordis-config-files.spec.ts",
      "it('finds the Cordis Loader YAML files in the repository', () => {",
    ],
    ["scripts/doc-standard.spec.ts", "it('keeps a single canonical Chinese README', () => {"],
    [
      "scripts/gen-config-catalog.spec.ts",
      "it('renders Chinese prose around generated package data', () => {",
    ],
    [
      "scripts/verify-locale-metadata.spec.ts",
      "it('checks locale resources under a package source directory', () => {",
    ],
    [
      "scripts/verify-upgrade-guides.spec.ts",
      "it('accepts a guide with multiple entries for a release candidate version', () => {",
    ],
    ["scripts/persistence-changes.ts", 'throw new Error("entry heading must match its record id")'],
    [
      "scripts/persistence-changes.ts",
      'throw new Error("records must be ordered newest first; id follows previous")',
    ],
    [
      "scripts/release/families.ts",
      "throw new Error(`${member.name} did not include an upgrade guide changelog in its package`)",
    ],
    [
      "scripts/verify-upgrade-guides.ts",
      "/** Validate the versioned upgrade-guide changelog and additions since a base commit. */",
    ],
  ];
  for (const [path, line] of englishEngineeringText) {
    assert.equal(engineeringLineViolation(path, line), null, line);
  }
  assert.equal(
    engineeringLineViolation(
      "scripts/diagnostics.ts",
      'throw new Error("Ce paragraphe décrit les règles de maintenance du dépôt et le processus de publication.");'
    ),
    "Logs, errors, and test descriptions must use English."
  );
  assert.equal(
    engineeringLineViolation(
      "scripts/diagnostics.test.ts",
      'test("Este párrafo describe las reglas de mantenimiento del repositorio.", () => {});'
    ),
    "Logs, errors, and test descriptions must use English."
  );
});
test("maintained Markdown links resolve within the repository", async () => {
  const tracked = new Set(await trackedPaths());
  const violations: string[] = [];
  for (const path of await trackedMarkdown()) {
    if (preservedDocument.test(path)) continue;
    const content = await readFile(path, "utf8");
    violations.push(...markdownLinkViolations(path, content, tracked));
  }
  assert.deepEqual(violations, []);
});

test("maintained documents have no per-language translation copies", async () => {
  const copies = (await trackedMarkdown()).filter((path) => translationCopy.test(path));
  assert.deepEqual(copies, []);
});

test("maintained documents contain no exact duplicate files", async () => {
  const owners = new Map<string, string>();
  const duplicates: string[] = [];
  for (const path of await trackedMarkdown()) {
    if (preservedDocument.test(path)) continue;
    const content = await readFile(path, "utf8");
    const digest = createHash("sha256").update(content).digest("hex");
    const previous = owners.get(digest);
    if (previous) duplicates.push(`${previous} duplicates ${path}`);
    else owners.set(digest, path);
  }
  assert.deepEqual(duplicates, []);
});

test("the documentation classifier ignores fenced code and detects other natural languages", () => {
  const codeSample = [
    "# 治理说明",
    "维护规则使用直白的简体中文表达。",
    "",
    "```text",
    "This English sample is an example inside a code fence.",
    "```",
    "",
    "````text",
    "```",
    "This English sample remains inside a longer code fence.",
    "````",
  ].join("\n");
  assert.deepEqual(documentationLanguageViolations("docs/sample.md", codeSample), []);
  const expectedOutputPath = "apps/web/tests/expected/additional-locales/fr.expected.md";
  assert.deepEqual(
    documentationLanguageViolations(
      expectedOutputPath,
      "This snapshot preserves rendered test output from an unsupported locale."
    ),
    []
  );
  assert.deepEqual(
    markdownLinkViolations(expectedOutputPath, "[fixture](missing-output.png)", new Set()),
    []
  );

  for (const sentence of [
    "This paragraph describes the repository maintenance requirements and release process.",
    "Este párrafo describe las reglas de mantenimiento del repositorio y el proceso de publicación.",
    "Ce paragraphe décrit les règles de maintenance du dépôt et le processus de publication.",
    "この段落ではリポジトリの保守規則とリリース手順について説明します。",
    "이 문단은 저장소 유지 관리 규칙과 릴리스 절차를 설명합니다.",
  ]) {
    assert.ok(
      documentationLanguageViolations("docs/sample.md", `# 说明\n\n${sentence}`).length > 0,
      `expected a language violation for: ${sentence}`
    );
  }
  const englishProseViolations = documentationLanguageViolations(
    "docs/sample.md",
    "# 说明\n\nThis paragraph describes the repository maintenance requirements and release process."
  );
  assert.ok(
    englishProseViolations.every((message) => message.includes("docs/sample.md")),
    "documentation diagnostics should identify the affected path"
  );
});

test("Markdown front matter checks visible copy and ignores machine metadata", () => {
  const redirectPage = [
    "---",
    "layout: false",
    "head:",
    "  - meta http-equiv: refresh",
    '    content: "0; url=./guide/quickstart"',
    "---",
    "# DeepSeek Harness",
  ].join("\n");
  assert.deepEqual(documentationLanguageViolations("docs/user/index.md", redirectPage), []);

  const visibleDescription = [
    "---",
    'description: "This paragraph describes the repository maintenance requirements and release process."',
    'kind: "guide"',
    "---",
    "# 使用指南",
  ].join("\n");
  assert.ok(documentationLanguageViolations("docs/sample.md", visibleDescription).length > 0);
});

test("Markdown tables are classified by cell and package headings stay technical", () => {
  const technicalTable = [
    "| Root Type | Category | SHA-256 | Parsed Type |",
    "|---|---|---|---|",
    "| `SessionHeader` | header | `abc` | `HeaderLine` |",
    "| `SessionEventEnvelope` | envelope | `abc` | `union (3 variants)` |",
    "| `event:assistant/message` | event | `abc` | `AssistantMessage` |",
    "| `event:tool/call` | event | `abc` | `ToolCall` |",
  ].join("\n");
  assert.deepEqual(
    documentationLanguageViolations("docs/generated-catalog.md", technicalTable),
    []
  );

  const proseTable = [
    "| Setting | Description |",
    "|---|---|",
    "| `retryPolicy` | This setting retries failed requests after a temporary network error. |",
  ].join("\n");
  assert.ok(documentationLanguageViolations("docs/example.md", proseTable).length > 0);
  assert.deepEqual(
    documentationLanguageViolations(
      "packages/client/config/README.md",
      "# @deepseek-ai/dsh-client-config"
    ),
    []
  );
});

test("changelogs validate Unreleased prose and preserve published history", () => {
  const content = [
    "# 更新日志",
    "",
    "## [Unreleased]",
    "",
    "本次维护说明使用简体中文。",
    "",
    "## 1.0.0",
    "",
    "This released history remains unchanged.",
  ].join("\n");
  assert.deepEqual(documentationLanguageViolations("CHANGELOG.md", content), []);
  assert.ok(
    documentationLanguageViolations(
      "projects/app/CHANGELOG.md",
      content.replace("本次维护说明使用简体中文。", "This current maintenance note is in English.")
    ).length > 0
  );
  assert.deepEqual(
    documentationLanguageViolations(
      "CHANGELOG.md",
      "# 更新日志\n\n## 1.0.0\n\nReleased English history."
    ),
    []
  );
});

test("only en-US and zh-CN localization files are accepted and values match their locale", () => {
  const en = localeResourceRoute("src/i18n/en-US.json");
  const zh = localeResourceRoute("src/i18n/zh-CN.json");
  const legacyEn = localeResourceRoute("packages/client/locale/en.json");
  const legacyZh = localeResourceRoute("packages/client/locale/zh.json");
  const sourceModule = localeResourceRoute("packages/client/locale/src/client/LanguageRow.tsx");
  const fr = localeResourceRoute("src/i18n/fr.json");
  assert.equal(en?.locale, "en-US");
  assert.equal(zh?.locale, "zh-CN");
  assert.equal(legacyEn?.locale, "en-US");
  assert.equal(legacyZh?.locale, "zh-CN");
  assert.equal(legacyEn?.canonicalPath, "packages/client/locale/en.json");
  assert.equal(legacyZh?.canonicalPath, "packages/client/locale/zh.json");
  assert.equal(sourceModule, null);
  assert.equal(fr?.locale, "fr");
  assert.ok(en);
  assert.ok(zh);
  assert.ok(legacyEn);
  assert.ok(legacyZh);
  assert.ok(fr);
  assert.deepEqual(
    validateLocalizationValues(
      "src/i18n/en-US.json",
      JSON.stringify({
        message: "This setting keeps the selected interface language across sessions.",
      }),
      en
    ),
    []
  );
  assert.deepEqual(
    validateLocalizationValues(
      "src/i18n/zh-CN.json",
      JSON.stringify({ message: "用户可以自主选择界面语言，并在再次打开应用后继续使用该选择。" }),
      zh
    ),
    []
  );
  assert.ok(
    validateLocalizationValues(
      "src/i18n/fr.json",
      JSON.stringify({
        message: "Bonjour, cette phrase décrit les réglages de langue de l’interface utilisateur.",
      }),
      fr
    ).length > 0
  );
  assert.deepEqual(
    validateLocalizationValues(
      "packages/client/locale/en.json",
      JSON.stringify({
        message: "This setting keeps the selected interface language across sessions.",
      }),
      legacyEn
    ),
    []
  );
  assert.deepEqual(
    validateLocalizationValues(
      "packages/client/locale/zh.json",
      JSON.stringify({ message: "保留用户选择的界面语言，并在以后重新打开应用时继续使用该设置。" }),
      legacyZh
    ),
    []
  );
});

test("all existing localization resource sets follow the repository language policy", async () => {
  const paths = (await trackedPaths()).filter((path) => localeResourceRoute(path) !== null);
  const { stdout } = await run("git", ["rev-parse", "HEAD"]);
  const failures = await validateLocalizationResourceChanges(paths, stdout.trim(), process.cwd());
  assert.deepEqual(failures, []);
});

test("relative Markdown links are checked while URLs and fenced examples are preserved", () => {
  const tracked = new Set(["README.md", "docs/guide.md"]);
  assert.deepEqual(
    markdownLinkViolations(
      "docs/guide.md",
      "[根目录](../README.md) [外部](https://example.com)\n\n```md\n[示例](missing.md)\n```",
      tracked
    ),
    []
  );
  assert.ok(markdownLinkViolations("docs/guide.md", "[失效](missing.md)", tracked).length > 0);
  assert.deepEqual(
    markdownLinkViolations(
      "docs/guide.md",
      "[决策][proposal]\n\n[proposal]: proposals/",
      new Set(["docs/guide.md", "docs/proposals/decision.md"])
    ),
    []
  );
  assert.ok(
    markdownLinkViolations("docs/guide.md", "[失效][missing]\n\n[missing]: missing.md", tracked)
      .length > 0
  );
});

test("localization changes keep supported resource pairs complete and allow obsolete locale removal", async () => {
  const root = await mkdtemp(join(tmpdir(), "localization-resources-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
  try {
    git("init", "-q");
    git("config", "user.email", "test@invalid");
    git("config", "user.name", "test");
    const directory = join(root, "src", "i18n");
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "en-US.json"),
      JSON.stringify({
        message: "Keep the selected interface language across future application sessions.",
      })
    );
    await writeFile(
      join(directory, "zh-CN.json"),
      JSON.stringify({ message: "保留用户选择的界面语言，并在以后重新打开应用时继续使用该设置。" })
    );
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    let head = git("rev-parse", "HEAD").trim();
    assert.deepEqual(
      await validateLocalizationResourceChanges(
        ["src/i18n/en-US.json", "src/i18n/zh-CN.json"],
        head,
        root
      ),
      []
    );

    await writeFile(
      join(directory, "fr.json"),
      JSON.stringify({ message: "Sélectionnez la langue de l’interface et conservez ce choix." })
    );
    git("add", "-A");
    git("commit", "-q", "-m", "add unsupported locale");
    head = git("rev-parse", "HEAD").trim();
    assert.ok(
      (await validateLocalizationResourceChanges(["src/i18n/fr.json"], head, root)).some(
        (failure) => failure.includes("en-US or zh-CN")
      )
    );

    await rm(join(directory, "fr.json"));
    git("add", "-A");
    git("commit", "-q", "-m", "remove unsupported locale");
    head = git("rev-parse", "HEAD").trim();
    assert.deepEqual(
      await validateLocalizationResourceChanges(["src/i18n/fr.json"], head, root),
      []
    );

    await rm(join(directory, "zh-CN.json"));
    git("add", "-A");
    git("commit", "-q", "-m", "remove required locale");
    head = git("rev-parse", "HEAD").trim();
    assert.ok(
      (await validateLocalizationResourceChanges(["src/i18n/zh-CN.json"], head, root)).some(
        (failure) => failure.includes("both en-US and zh-CN resources")
      )
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("human governance documents use Chinese-only headings", async () => {
  const violations: string[] = [];
  const paths = (await trackedMarkdown()).filter(
    (path) =>
      path.startsWith("docs/") || ["README.md", "SECURITY.md", "CONTRIBUTING.md"].includes(path)
  );
  for (const path of paths) {
    const lines = (await readFile(path, "utf8")).split("\n");
    let inFence = false;
    lines.forEach((line, index) => {
      if (line.trimStart().startsWith("```")) {
        inFence = !inFence;
        return;
      }
      if (inFence || !/^#{1,3} /.test(line)) return;
      const normalized = line.replace(/^#{1,3} (?:\d+(?:\.\d+)*\.\s*)?/, "");
      if (!/\p{Script=Han}/u.test(normalized) || /[A-Za-z]/.test(normalized)) {
        violations.push(`${path}:${index + 1}: ${line}`);
      }
    });
  }
  assert.deepEqual(violations, [], "all governance titles and headings must be Chinese");
});

test("authoritative governance rules use short Chinese summaries and paired examples", async () => {
  const files = [
    "docs/00_GOVERNANCE_OVERVIEW.md",
    "docs/01_SHARED_GOVERNANCE.md",
    "docs/02_REPOSITORY_GOVERNANCE.md",
    "docs/03_NAMING_CONVENTIONS.md",
    "docs/04_CHANGELOG_CONVENTIONS.md",
    "docs/05_INTEGRATION_GUIDE.md",
    "docs/GOVERNANCE_CHANGE_CHECKLIST.md",
  ];
  const violations: string[] = [];
  for (const path of files) {
    const lines = (await readFile(path, "utf8")).split("\n");
    let fenced = false;
    let chapter = "";
    let body: string[] = [];
    const verify = () => {
      if (!chapter) return;
      const first = body.find((line) => line.trim() !== "");
      if (!first || [...first].length > 20 || !containsHan(first)) {
        violations.push(`${path}: ${chapter}: summary must be Chinese and at most 20 characters`);
      }
      const wrong = body.indexOf("### ❌ 错误做法 / 反面教材");
      const right = body.indexOf("### ✅ 正确做法 / 规范范例");
      if (
        wrong < 0 ||
        right <= wrong ||
        !body.slice(wrong + 1, right).some((line) => line.startsWith("```")) ||
        !body.slice(right + 1).some((line) => line.startsWith("```"))
      ) {
        violations.push(`${path}: ${chapter}: missing contrasting code examples`);
      }
    };
    for (const line of lines) {
      if (line.startsWith("```")) fenced = !fenced;
      if (!fenced && /^## \d+\. /.test(line)) {
        verify();
        chapter = line;
        body = [];
      } else if (chapter) {
        body.push(line);
      }
    }
    verify();
  }
  assert.deepEqual(violations, []);
});
