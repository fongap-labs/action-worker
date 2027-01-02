/** Trusted, short Delta performance smoke. Workloads use synthetic data only. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'

const load = relative => import(pathToFileURL(resolve(relative)).href)
const samples = []
const sample = (name, begun, counters) => {
  const elapsedMs = Math.round((performance.now() - begun) * 100) / 100
  assert.ok(Number.isFinite(elapsedMs) && elapsedMs >= 0, name + ': invalid elapsed time')
  samples.push({ name, elapsedMs, ...counters })
}
const memory = () => process.memoryUsage().heapUsed

const coreEntry = 'packages/delta-core/src/index.mjs'
const runtimeEntry = 'packages/delta-runtime/src/index.mjs'
const adapterEntry = 'packages/delta-adapter-dsh/src/index.mjs'
for (const entry of [coreEntry, runtimeEntry, adapterEntry]) {
  assert.ok(existsSync(resolve(entry)), `Delta product module is missing after build: ${entry}`)
}

// Synthetic product event validation throughput on the shared contract boundary.
const { CONTRACT_VERSION, ProductSecurity, operationHashOf, validateProductEvent } = await load(coreEntry)
{
  const eventCount = 20_000
  const beforeHeap = memory()
  const begun = performance.now()
  for (let seq = 1; seq <= eventCount; seq += 1) {
    const event = validateProductEvent({
      contractVersion: CONTRACT_VERSION,
      sessionId: 'perf-session',
      eventId: `event-${seq}`,
      seq,
      type: 'run.state',
      payload: { runId: 'perf-run', state: 'running' },
      occurredAt: '2027-01-01T00:00:00.000Z',
    })
    assert.equal(event.seq, seq)
  }
  assert.throws(() => validateProductEvent({
    contractVersion: CONTRACT_VERSION,
    sessionId: 'perf-session',
    eventId: 'invalid-event',
    seq: 1,
    type: 'run.state',
    payload: { runId: 'perf-run', state: 'unknown' },
    occurredAt: '2027-01-01T00:00:00.000Z',
  }))
  sample('product-event-validation-20000', begun, {
    events: eventCount,
    heapDeltaBytes: memory() - beforeHeap,
  })
}

// Synthetic one-time approval grant lifecycle; no Host subprocess or user data.
{
  const grantCount = 2_000
  const security = new ProductSecurity({ now: () => 1_000 })
  const beforeHeap = memory()
  const begun = performance.now()
  for (let index = 0; index < grantCount; index += 1) {
    const requestId = `perf-approval-${index}`
    const runId = `perf-run-${index}`
    const operationHash = operationHashOf({
      toolName: 'write',
      target: `synthetic-${index}`,
      arguments: { index },
    })
    security.registerApproval({
      requestId,
      approvalId: `approval-${index}`,
      runId,
      operationHash,
      expiresAt: 2_000,
    })
    const decision = security.decide(requestId, 'allow_once', { operationHash })
    assert.equal(decision.accepted, true)
    assert.equal(security.verifyGrant({ grantId: decision.grantId, requestId, runId, operationHash }), true)
    assert.equal(security.verifyGrant({ grantId: decision.grantId, requestId, runId, operationHash }), false)
  }
  sample('approval-grant-lifecycle-2000', begun, {
    grants: grantCount,
    heapDeltaBytes: memory() - beforeHeap,
  })
}

// Cold startup measures the current generated product modules in an isolated process.
{
  const source = [
    'import assert from "node:assert/strict"',
    'import { performance } from "node:perf_hooks"',
    'import { pathToFileURL } from "node:url"',
    'import { resolve } from "node:path"',
    'const started = performance.now()',
    'const core = await import(pathToFileURL(resolve("packages/delta-core/src/index.mjs")).href)',
    'const runtime = await import(pathToFileURL(resolve("packages/delta-runtime/src/index.mjs")).href)',
    'const adapter = await import(pathToFileURL(resolve("packages/delta-adapter-dsh/src/index.mjs")).href)',
    'assert.equal(typeof core.ProductCore, "function")',
    'assert.equal(typeof runtime.startHeadlessProduct, "function")',
    'assert.equal(typeof adapter.DshAcpAdapter, "function")',
    'process.stdout.write(JSON.stringify({ importMs: Math.round((performance.now()-started)*100)/100 }))',
  ].join('\n')
  const begun = performance.now()
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 15000, maxBuffer: 8192,
  })
  assert.equal(child.status, 0, `Delta product cold-import smoke failed: ${child.error?.message ?? child.stderr}`)
  const report = JSON.parse(child.stdout)
  assert.ok(Number.isFinite(report.importMs) && report.importMs >= 0)
  sample('delta-product-cold-module-load', begun, { importMs: report.importMs })
}

console.log(JSON.stringify({
  suite: 'delta-performance-smoke', version: 1, node: process.version,
  platform: process.platform, arch: process.arch, runnerImage: process.env.ImageOS ?? null,
  scope: 'measurement-only except integrity and boundedness assertions',
  cases: samples,
}))
