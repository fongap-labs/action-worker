import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyPrivateDocsMigration } from "../scripts/private-docs-transfer.ts";

const bridge = ".github/workflows/notify-action-worker.yml";
const caller = ".github/workflows/private-source-ci.yml";

test("private governance migration preserves target changes and requires a bridge upgrade", () => {
  const ancestor = new Map([
    ["AGENTS.md", "# Agent\n"],
    ["README.md", "# Readme\n"],
    ["CLAUDE.md", "# Claude\n"],
    ["LICENSE", "License\n"],
    ["CHANGELOG.md", "# 更新日志\n\n## [Unreleased]\n\n- 维护: 初始化。\n"],
    [bridge, "on:\n  push:\n"],
    [caller, "previous caller\n"],
  ]);
  const base = new Map(ancestor);
  const source = new Map(ancestor);
  source.set("AGENTS.md", "# New agent\n");
  source.set(
    "CHANGELOG.md",
    "# 更新日志\n\n## [Unreleased]\n\n- 维护: 更新。\n\n- 维护: 初始化。\n"
  );
  source.set(bridge, "on:\n  workflow_run:\njobs:\n  private-ci-completed:\n");
  source.set(caller, "current caller\n");
  assert.doesNotThrow(() => verifyPrivateDocsMigration(base, source, ancestor));
  const targetEdit = new Map(base);
  targetEdit.set("AGENTS.md", "# Independent target edit\n");
  assert.throws(
    () => verifyPrivateDocsMigration(targetEdit, source, ancestor),
    /exact approved snapshot/
  );
  const lostLog = new Map(source);
  lostLog.set("CHANGELOG.md", "# 更新日志\n\n## [Unreleased]\n");
  assert.throws(
    () => verifyPrivateDocsMigration(base, lostLog, ancestor),
    /exact approved snapshot/
  );
  const downgraded = new Map(source);
  downgraded.set(bridge, "on:\n  push:\n  pull_request_target:\n");
  assert.throws(
    () => verifyPrivateDocsMigration(base, downgraded, ancestor),
    /exact approved snapshot/
  );
});
