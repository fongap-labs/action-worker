from __future__ import annotations

import subprocess

import pytest
from kit_target import target_root


def test_workspace_instruction_reads_share_baseline_and_reconciliation_budgets() -> None:
    target = target_root()
    package = target.joinpath("packages/context/agent-instructions/src")
    if not package.joinpath("files.ts").is_file():
        pytest.skip("Delta has not introduced workspace instruction loading")

    script = """
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const targetRoot = process.argv[1];
const loadModule = (path) => import(pathToFileURL(path).href);
const [{ loadBaselineInstructionSet }, { reconcileInstructionContext }, { resolveConfig }] = await Promise.all([
  loadModule(join(targetRoot, 'packages/context/agent-instructions/src/files.ts')),
  loadModule(join(targetRoot, 'packages/context/agent-instructions/src/state.ts')),
  loadModule(join(targetRoot, 'packages/context/agent-instructions/src/config.ts')),
]);

function makeFileSystem(root, entries, readTargets) {
  return {
    async resolve(path) {
      const absolutePath = resolve(path);
      return { targetKey: absolutePath, displayPath: absolutePath };
    },
    async stat(target) {
      const entry = entries.get(target.targetKey);
      if (entry === undefined) return undefined;
      return {
        type: entry.type,
        version: 'version:' + target.targetKey,
        ...(entry.size === undefined ? {} : { size: entry.size }),
      };
    },
    async streamText(target) {
      readTargets.push(target.targetKey);
      const entry = entries.get(target.targetKey);
      return (async function* () {
        yield entry.content;
      })();
    },
  };
}

const baselineRoot = resolve('/virtual/baseline-budget');
const baselineReads = [];
const baselineFileSystem = makeFileSystem(baselineRoot, new Map([
  [join(baselineRoot, '.git'), { type: 'directory' }],
  [join(baselineRoot, 'AGENTS.md'), { type: 'file', content: 'base' }],
  [join(baselineRoot, 'CLAUDE.md'), { type: 'file', content: 'next', size: 4 }],
]), baselineReads);
const baseline = await loadBaselineInstructionSet({
  cwd: baselineRoot,
  dshHome: join(baselineRoot, 'user-home'),
  agentsHome: join(baselineRoot, 'agents-home'),
  maxBytes: 65_536,
  maxSourceBytes: 128,
  maxSourceBatchBytes: 6,
  instructionFileCandidates: ['AGENTS.md', 'CLAUDE.md'],
  localInstructionFileCandidates: [],
}, baselineFileSystem);
assert.ok(baseline);
assert.match(baseline.rendered.text, /base/u);
assert.doesNotMatch(baseline.rendered.text, /next/u);
assert.deepEqual(baselineReads, [join(baselineRoot, 'AGENTS.md')]);

const reconciliationRoot = resolve('/virtual/reconciliation-budget');
process.env.DSH_HOME = join(reconciliationRoot, 'user-home');
process.env.DSH_AGENTS_HOME = join(reconciliationRoot, 'agents-home');
const reconciliationReads = [];
const reconciliationFileSystem = makeFileSystem(reconciliationRoot, new Map([
  [join(reconciliationRoot, '.git'), { type: 'directory' }],
  [join(reconciliationRoot, 'AGENTS.md'), { type: 'file', content: 'root' }],
  [join(reconciliationRoot, 'nested', 'AGENTS.md'), { type: 'file', content: 'leaf', size: 4 }],
]), reconciliationReads);
const resolvedConfig = resolveConfig({
  maxBytes: 65_536,
  maxSourceBytes: 128,
  maxSourceBatchBytes: 6,
  instructionFileCandidates: ['AGENTS.md'],
  localInstructionFileCandidates: [],
});
assert.equal(resolvedConfig.maxSourceBatchBytes, 6);
const session = { surface: { nodes: [] }, eventAt: () => undefined };
const reconciliation = await reconcileInstructionContext(
  { session },
  resolvedConfig,
  new WeakMap(),
  reconciliationFileSystem,
  {
    cwd: reconciliationRoot,
    projectRoot: reconciliationRoot,
    authorityMessages: [],
    scopeMessages: [],
    touchedPaths: [join(reconciliationRoot, 'nested', 'file.ts')],
    includeBaselineScopes: true,
  },
);
assert.ok(reconciliation);
assert.deepEqual(reconciliationReads, [join(reconciliationRoot, 'AGENTS.md')]);
"""

    run = subprocess.run(
        ["node", "--experimental-strip-types", "--input-type=module", "-e", script, str(target)],
        cwd=target,
        capture_output=True,
        text=True,
        timeout=45,
        check=False,
    )
    assert run.returncode == 0, (
        "Delta instruction source budget regression failed: "
        f"stdout={run.stdout[-1000:]} stderr={run.stderr[-2000:]}"
    )
