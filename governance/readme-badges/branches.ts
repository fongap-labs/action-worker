import { filesAt, git } from "./languages.ts";
export type Ref = { name: string; sha: string };
export type Decision = [
  | "DEFAULT"
  | "TASK"
  | "STATE"
  | "ARCHIVED"
  | "CI_ONLY"
  | "MIRROR"
  | "PRODUCT"
  | "UNKNOWN",
  string,
];
export type Pull = {
  number?: number;
  updated_at?: string;
  state?: string;
  title?: string;
  merged_at?: string;
  head: { ref: string; sha?: string; repo?: { full_name: string } };
  base: { ref: string };
};

export const rulesVersion = "products-v4";
export function preliminary(
  name: string,
  base: string,
  ciOnlyBranches: ReadonlySet<string> = new Set(),
): Decision | null {
  if (name === base) return ["DEFAULT", "GitHub default_branch"];
  if (ciOnlyBranches.has(name))
    return ["CI_ONLY", "central governed branch policy: ci_only"];
  if (
    /^(aw-state|gh-pages|cache|artifacts?|deployments?|dist|automation-state)(\/|$)/i.test(
      name,
    )
  )
    return ["STATE", "automation or deployment ref"];
  if (
    /^(feat(ure)?|fix|bugfix|hotfix|refactor|chore|docs?|tests?|ci|build|perf|style|maintenance|dependabot|renovate|revert|security|task|patch|aw-readme)(\/|$)/i.test(
      name,
    )
  )
    return ["TASK", "task prefix"];
  if (/^(legacy|archive[d]?|frozen|history)(\/|$)/i.test(name))
    return ["ARCHIVED", "historical prefix"];
  if (/^engine\//i.test(name))
    return ["MIRROR", "upstream mirror ref"];
  return null;
}
function project(dir: string, sha: string) {
  const paths = filesAt(dir, sha).map((f) => f.path);
  const manifests = paths.filter((p) =>
    /^(?:[^/]+\/){0,2}(?:package\.json|Cargo\.toml|go\.mod|pyproject\.toml|pom\.xml|settings\.gradle(?:\.kts)?|[^/]+\.csproj|Package\.swift|pubspec\.yaml|CMakeLists\.txt)$/.test(
      p,
    ),
  );
  const sources = paths.filter(
    (p) =>
      /(^|\/)(src|apps|packages|core|lib|cmd|crates|app|internal|runtime)\/.+\.[a-z]+$/i.test(
        p,
      ) &&
      !/(?:^|\/)(?:vendor|node_modules|docs)\/|\.(?:md|json|txt|ya?ml)$/i.test(
        p,
      ),
  );
  const releases = paths.filter((p) =>
    /^\.github\/workflows\/.*(?:publish|release).*\.ya?ml$/.test(p),
  );
  return { manifests, sources, releases };
}
export function classify(
  dir: string,
  base: Ref,
  branch: Ref,
  prs: Pull[],
): Decision {
  const pr = prs.find(
    (p) =>
      p.state === "open" &&
      p.base.ref === base.name &&
      p.head.ref === branch.name &&
      p.head.sha === branch.sha,
  );
  const task =
    pr &&
    /^(?:chore|fix|feat|refactor|docs|test|ci|build|perf|revert)(?:\([^)]+\))?!?:/i.test(
      pr.title ?? "",
    );
  const info = project(dir, branch.sha);
  const evidence = [
    `manifest=${info.manifests[0] ?? "-"}`,
    `source paths=${info.sources.length}`,
    `PR=${pr?.number ?? "-"}`,
  ];
  if (git(dir, ["rev-parse", "--is-shallow-repository"]).trim() !== "false")
    return ["UNKNOWN", "incomplete history"];
  let ancestor: string | null = null;
  try {
    ancestor = git(dir, ["merge-base", base.sha, branch.sha]).trim();
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("status" in error) ||
      error.status !== 1 ||
      ("stderr" in error && error.stderr)
    )
      throw error;
    ancestor = null;
  }
  evidence.push(`merge-base=${ancestor ?? "none (complete Git history)"}`);
  const independent = info.manifests.length && info.sources.length;
  if (!ancestor && independent) return ["PRODUCT", evidence.join(", ")];
  if (ancestor && independent && ancestor !== branch.sha) {
    const parent = project(dir, base.sha);
    const releases = info.releases.filter((p) => !parent.releases.includes(p));
    const merged = prs.filter(
      (p) =>
        p.merged_at && p.base.ref === branch.name && p.head.ref !== base.name,
    );
    const newManifest = info.manifests.find(
      (p) => !parent.manifests.includes(p),
    );
    if (
      newManifest &&
      releases.length &&
      merged.length >= 2 &&
      info.sources.some((p) => !parent.sources.includes(p))
    )
      return [
        "PRODUCT",
        `${evidence.join(", ")}, independent ${newManifest}, ${releases[0]}, merged PRs ${merged.map((p) => p.number)}`,
      ];
  }
  if (
    task &&
    ancestor &&
    !prs.some((p) => p.merged_at && p.base.ref === branch.name) &&
    !git(dir, ["diff", "--name-only", ancestor, branch.sha])
      .split("\n")
      .some((p) => info.manifests.includes(p) || info.releases.includes(p))
  )
    return [
      "TASK",
      `${evidence.join(", ")}, conventional task PR without product configuration changes`,
    ];
  return [
    "UNKNOWN",
    `${evidence.join(", ")}, insufficient independent maintenance evidence`,
  ];
}
