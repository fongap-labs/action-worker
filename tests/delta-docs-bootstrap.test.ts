import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { deltaCleanRootTreeSha } from "../scripts/delta-clean-root.ts";
import {
  parseDocsTree,
  pinnedPrivateCallerBlobSha,
  verifyDeltaDocsBootstrap,
  verifyDeltaDocsTree,
  verifyDeltaDocsTrustAnchor,
  verifyPrivateDocsTrees,
} from "../scripts/delta-docs-bootstrap.ts";

const paths = ["AGENTS.md", "CHANGELOG.md", "CLAUDE.md", "LICENSE", "README.md"];
const entries = paths.map((path) => ({
  mode: "100644",
  type: "blob",
  sha: "a".repeat(40),
  path,
}));
const additions = ["A\tAGENTS.md", "A\tCHANGELOG.md", "A\tCLAUDE.md", "M\tREADME.md"];

test("Delta docs control checkout is pinned to the PR base or main head", () => {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  assert.doesNotThrow(() =>
    verifyDeltaDocsTrustAnchor(base, base, head, "83", deltaCleanRootTreeSha)
  );
  assert.doesNotThrow(() =>
    verifyDeltaDocsTrustAnchor(head, base, head, "0", deltaCleanRootTreeSha)
  );
  assert.throws(
    () => verifyDeltaDocsTrustAnchor(base, base, head, "0", deltaCleanRootTreeSha),
    /control checkout/
  );
  assert.throws(
    () => verifyDeltaDocsTrustAnchor(head, base, head, "83", deltaCleanRootTreeSha),
    /control checkout/
  );
  assert.throws(
    () => verifyDeltaDocsTrustAnchor(base, base, head, "", deltaCleanRootTreeSha),
    /PR identity/
  );
  assert.throws(
    () => verifyDeltaDocsTrustAnchor(base, base, head, "-1", deltaCleanRootTreeSha),
    /PR identity/
  );
  assert.throws(
    () => verifyDeltaDocsTrustAnchor(head, base, head, "0", "c".repeat(40)),
    /trusted root/
  );
});

test("Delta docs-only root bootstrap validates exact regular files and safe document changes", () => {
  assert.doesNotThrow(() => verifyDeltaDocsTree(entries, additions));
  assert.deepEqual(
    parseDocsTree(
      entries.map((entry) => `${entry.mode} ${entry.type} ${entry.sha}\t${entry.path}\0`).join("")
    ),
    entries
  );
});

test("docs bootstrap cannot silently accept executable code, extra files or symlinks", () => {
  for (const forbidden of [
    { mode: "100644", type: "blob", sha: "b".repeat(40), path: "src/index.ts" },
    { mode: "100755", type: "blob", sha: "b".repeat(40), path: "AGENTS.md" },
    { mode: "120000", type: "blob", sha: "b".repeat(40), path: "CLAUDE.md" },
    { mode: "100644", type: "tree", sha: "b".repeat(40), path: "CHANGELOG.md" },
  ]) {
    const modified = entries.filter((entry) => entry.path !== forbidden.path);
    modified.push(forbidden);
    assert.throws(() => verifyDeltaDocsTree(modified, additions));
  }
  assert.throws(() => verifyDeltaDocsTree(entries.slice(1), additions), /missing/);
  assert.throws(() => verifyDeltaDocsTree([...entries, entries[0]!], additions), /regular/);
  assert.throws(() => parseDocsTree("100644 blob aaaa\tREADME.md"), /incomplete/);
});

test("docs bootstrap rejects code, license modifications, deletion and empty diffs", () => {
  for (const changes of [
    ["A\tsrc/index.ts"],
    ["M\tLICENSE"],
    ["D\tAGENTS.md"],
    ["R100\tREADME.md"],
    ["A\t.github/execution-manifest.json"],
    [],
  ]) {
    assert.throws(() => verifyDeltaDocsTree(entries, changes), /allowlist/);
  }
});

test("docs bootstrap never executes for another repository or a private target", () => {
  assert.throws(
    () => verifyDeltaDocsBootstrap("/unavailable", "/unavailable", "a".repeat(40), "b".repeat(40)),
    /restricted/
  );
});

test("the verified fallback is only reachable when the trusted execution manifest is absent", () => {
  const executor = readFileSync("scripts/execute-linux-ci.ts", "utf8");
  assert.match(executor, /!existsSync\(manifestPath\)/);
  assert.match(executor, /verifyDeltaDocsBootstrap\(targetRoot, controlRoot, base, head, shard\)/);
});

test("docs-only Delta bootstrap permits only the exact pinned bridge template", () => {
  const trusted = "b".repeat(40);
  const bridge = {
    mode: "100644",
    type: "blob",
    sha: trusted,
    path: ".github/workflows/notify-action-worker.yml",
  };
  assert.doesNotThrow(() => verifyDeltaDocsTree([...entries, bridge], additions, trusted));
  assert.doesNotThrow(() =>
    verifyDeltaDocsTree(
      [...entries, bridge],
      ["M\t.github/workflows/notify-action-worker.yml"],
      trusted
    )
  );
  assert.throws(() => verifyDeltaDocsTree([...entries, bridge], additions, "c".repeat(40)));
  assert.throws(() =>
    verifyDeltaDocsTree([...entries, { ...bridge, mode: "100755" }], additions, trusted)
  );
});

test("private docs CI permits only an exact approved bridge template refresh", () => {
  const previousBridgeSha = "d".repeat(40);
  const trustedBridgeSha = "c".repeat(40);
  const path = ".github/workflows/notify-action-worker.yml";
  const previousBridge = { mode: "100644", type: "blob", sha: previousBridgeSha, path };
  const trustedBridge = { mode: "100644", type: "blob", sha: trustedBridgeSha, path };
  const base = [...entries, previousBridge];
  const head = [...entries, trustedBridge];
  const changes = [`M\t${path}`, "M\tCHANGELOG.md"];

  assert.doesNotThrow(() =>
    verifyPrivateDocsTrees(
      base,
      head,
      changes,
      trustedBridgeSha,
      false,
      "",
      [],
      [],
      [previousBridgeSha]
    )
  );
  assert.throws(() => verifyPrivateDocsTrees(base, head, changes, trustedBridgeSha, false));
  assert.throws(() =>
    verifyPrivateDocsTrees(
      base,
      head,
      changes,
      "e".repeat(40),
      false,
      "",
      [],
      [],
      [previousBridgeSha]
    )
  );
  assert.throws(() =>
    verifyPrivateDocsTrees(
      base,
      base,
      changes,
      trustedBridgeSha,
      false,
      "",
      [],
      [],
      [previousBridgeSha]
    )
  );
});

test("private docs bootstrap verifies both trees and never accepts source or bridge changes", () => {
  const trusted = "b".repeat(40);
  const bridge = {
    mode: "100644",
    type: "blob",
    sha: trusted,
    path: ".github/workflows/notify-action-worker.yml",
  };
  const base = [
    ...entries.filter((entry) => ["README.md", "CHANGELOG.md"].includes(entry.path)),
    bridge,
  ];
  const head = [...entries, bridge];
  const changes = ["A\tAGENTS.md", "A\tCLAUDE.md", "A\tLICENSE", "M\tREADME.md", "M\tCHANGELOG.md"];
  assert.doesNotThrow(() => verifyPrivateDocsTrees(base, head, changes, trusted, false));
  assert.doesNotThrow(() => verifyPrivateDocsTrees(head, head, [], trusted, true));
  for (const path of ["src/index.ts", ".github/execution-manifest.json"]) {
    const source = { ...entries[0]!, path };
    assert.throws(() => verifyPrivateDocsTrees([...base, source], head, changes, trusted, false));
    assert.throws(() => verifyPrivateDocsTrees(base, [...head, source], changes, trusted, false));
  }
  assert.throws(() => verifyPrivateDocsTrees(base, head, [], trusted, false));
  assert.throws(() => verifyPrivateDocsTrees(base, head, ["M\tLICENSE"], trusted, false));
  assert.throws(() =>
    verifyPrivateDocsTrees(
      base,
      head,
      ["M\t.github/workflows/notify-action-worker.yml"],
      trusted,
      false
    )
  );
  assert.throws(() => verifyPrivateDocsTrees(base, head, changes, "c".repeat(40), false));
});

test("native private docs CI permits only the exact unchanged approved caller", () => {
  const bridgeSha = "b".repeat(40);
  const callerSha = "c".repeat(40);
  const bridge = {
    mode: "100644",
    type: "blob",
    sha: bridgeSha,
    path: ".github/workflows/notify-action-worker.yml",
  };
  const caller = {
    mode: "100644",
    type: "blob",
    sha: callerSha,
    path: ".github/workflows/private-source-ci.yml",
  };
  const tree = [...entries, bridge, caller];
  const changes = ["M\tAGENTS.md", "M\tCHANGELOG.md"];
  assert.doesNotThrow(() =>
    verifyPrivateDocsTrees(tree, tree, changes, bridgeSha, false, callerSha)
  );
  assert.throws(() => verifyPrivateDocsTrees(tree, tree, changes, bridgeSha, false));
  assert.throws(() =>
    verifyPrivateDocsTrees(tree, tree, changes, bridgeSha, false, "d".repeat(40))
  );
  assert.throws(() =>
    verifyPrivateDocsTrees(tree, [...entries, bridge], changes, bridgeSha, false, callerSha)
  );
  assert.throws(() =>
    verifyPrivateDocsTrees(
      tree,
      [...tree, { ...entries[0]!, path: "src/index.ts" }],
      changes,
      bridgeSha,
      false,
      callerSha
    )
  );
  assert.throws(() =>
    verifyPrivateDocsTrees(
      tree,
      tree,
      ["M\t.github/workflows/private-source-ci.yml"],
      bridgeSha,
      false,
      callerSha
    )
  );
});

test("native private docs CI permits only an exact approved caller update", () => {
  const bridgeSha = "b".repeat(40);
  const previousCallerSha = "d".repeat(40);
  const trustedCallerSha = "c".repeat(40);
  const bridge = {
    mode: "100644",
    type: "blob",
    sha: bridgeSha,
    path: ".github/workflows/notify-action-worker.yml",
  };
  const path = ".github/workflows/private-source-ci.yml";
  const previousCaller = { mode: "100644", type: "blob", sha: previousCallerSha, path };
  const trustedCaller = { mode: "100644", type: "blob", sha: trustedCallerSha, path };
  const base = [...entries, bridge, previousCaller];
  const head = [...entries, bridge, trustedCaller];
  const changes = [`M\t${path}`, "M\tCHANGELOG.md"];

  assert.doesNotThrow(() =>
    verifyPrivateDocsTrees(base, head, changes, bridgeSha, false, trustedCallerSha, [
      previousCallerSha,
    ])
  );
  assert.throws(() =>
    verifyPrivateDocsTrees(base, head, changes, bridgeSha, false, trustedCallerSha)
  );
  assert.throws(() =>
    verifyPrivateDocsTrees(base, head, changes, bridgeSha, false, "e".repeat(40), [
      previousCallerSha,
    ])
  );
});

test("private docs main audit accepts only approved caller installation or upgrade", () => {
  const bridgeSha = "b".repeat(40);
  const previousSha = "c".repeat(40);
  const workerSha = "d".repeat(40);
  const template = readFileSync("templates/bridge/private-source-ci.yml", "utf8");
  const caller = template
    .replace(/private-source-ci\.yml@[a-f0-9]{40}/, "private-source-ci.yml@" + workerSha)
    .replace(/action_worker_sha: [a-f0-9]{40}/, "action_worker_sha: " + workerSha);
  const bytes = Buffer.from(caller);
  const currentSha = pinnedPrivateCallerBlobSha(template, "private-source-ci", workerSha);
  assert.equal(
    currentSha,
    createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
  );
  assert.throws(() => pinnedPrivateCallerBlobSha(template, "private-source-ci", "main"));
  const bridge = {
    mode: "100644",
    type: "blob",
    sha: bridgeSha,
    path: ".github/workflows/notify-action-worker.yml",
  };
  const path = ".github/workflows/private-source-ci.yml";
  const before = [...entries, bridge];
  const previous = [...before, { mode: "100644", type: "blob", sha: previousSha, path }];
  const current = [...before, { mode: "100644", type: "blob", sha: currentSha, path }];
  const approved = [previousSha, currentSha];
  assert.doesNotThrow(() =>
    verifyPrivateDocsTrees(before, previous, [`A\t${path}`], bridgeSha, true, "", approved)
  );
  assert.doesNotThrow(() =>
    verifyPrivateDocsTrees(previous, current, [`M\t${path}`], bridgeSha, true, "", approved)
  );
  assert.doesNotThrow(() =>
    verifyPrivateDocsTrees(current, current, [], bridgeSha, true, "", approved)
  );
  assert.throws(() =>
    verifyPrivateDocsTrees(previous, current, [`M\t${path}`], bridgeSha, true, "", [previousSha])
  );
  assert.throws(() =>
    verifyPrivateDocsTrees(previous, current, [`M\t${path}`], bridgeSha, false, "", approved)
  );
  assert.throws(() =>
    verifyPrivateDocsTrees(current, before, [`D\t${path}`], bridgeSha, true, "", approved)
  );
});

test("private docs permit only exact trusted main CI callers without admitting source code", () => {
  const bridgeSha = "b".repeat(40);
  const sourceSha = "c".repeat(40);
  const mainSha = "d".repeat(40);
  const tree = [
    ...entries,
    {
      mode: "100644",
      type: "blob",
      sha: bridgeSha,
      path: ".github/workflows/notify-action-worker.yml",
    },
    {
      mode: "100644",
      type: "blob",
      sha: sourceSha,
      path: ".github/workflows/private-source-ci.yml",
    },
  ];
  const path = ".github/workflows/private-ref-ci.yml";
  const caller = { mode: "100644", type: "blob", sha: mainSha, path };
  const head = [...tree, caller];
  const changes = ["A\t" + path, "M\tCHANGELOG.md"];
  assert.doesNotThrow(() =>
    verifyPrivateDocsTrees(tree, head, changes, bridgeSha, false, sourceSha, [], [mainSha])
  );
  assert.doesNotThrow(() =>
    verifyPrivateDocsTrees(tree, head, changes, bridgeSha, true, "", [sourceSha], [mainSha])
  );
  assert.throws(() => verifyPrivateDocsTrees(tree, head, changes, bridgeSha, false, sourceSha));
  assert.throws(() =>
    verifyPrivateDocsTrees(
      tree,
      [...tree, { ...caller, mode: "120000" }],
      changes,
      bridgeSha,
      false,
      sourceSha,
      [],
      [mainSha]
    )
  );
  assert.throws(() =>
    verifyPrivateDocsTrees(head, tree, ["D\t" + path], bridgeSha, true, "", [sourceSha], [mainSha])
  );
});

test("private docs CI permits adding and editing the repository agent context", () => {
  const bridgeSha = "b".repeat(40);
  const bridge = {
    mode: "100644",
    type: "blob",
    sha: bridgeSha,
    path: ".github/workflows/notify-action-worker.yml",
  };
  const context = {
    mode: "100644",
    type: "blob",
    sha: "c".repeat(40),
    path: "AGENT_CONTEXT.md",
  };
  const base = [...entries, bridge];
  const added = [...base, context];

  assert.doesNotThrow(() =>
    verifyPrivateDocsTrees(
      base,
      added,
      ["A\\tAGENT_CONTEXT.md", "M\\tCHANGELOG.md"],
      bridgeSha,
      false
    )
  );

  const updatedContext = { ...context, sha: "d".repeat(40) };
  assert.doesNotThrow(() =>
    verifyPrivateDocsTrees(
      added,
      [...base, updatedContext],
      ["M\\tAGENT_CONTEXT.md", "M\\tCHANGELOG.md"],
      bridgeSha,
      false
    )
  );
  assert.throws(
    () =>
      verifyPrivateDocsTrees(
        base,
        added,
        ["A\\tsrc/index.ts", "M\\tCHANGELOG.md"],
        bridgeSha,
        false
      ),
    /allowlist/
  );
});
