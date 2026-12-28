
import { assert, test } from '#kit/harness.mjs';
import { targetPath } from '#kit/target.mjs';
import { join } from 'node:path';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { renderModels } from '#target/src/dashboard/model-status-view.ts';
import { THEME_CSS } from '#target/src/dashboard/theme.ts';
const fullAccounting = THEME_CSS.includes('.activity-summary');
import { getCachedDashboardStats, usageSection, __resetDashboardCacheForTests } from '#target/src/dashboard/usage-view.ts';
import {
  __resetUsageBufferForTests,
  flushUsageBuffer,
  loadUpstreamModels,
  persistTokenUsage,
  persistUpstreamAttemptUsage,
  queryAllModelsTtftPercentiles,
  queryRecentModelEvidence,
} from '#target/src/observability/token-usage-store.ts';

function database() {
  const db = new DatabaseSync(':memory:');
  const migrationDir = targetPath('migrations');
  for (const name of readdirSync(migrationDir).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(migrationDir, name), 'utf8'));
  }
  let batches = 0;
  const d1 = {
    prepare(sql) {
      const statement = db.prepare(sql);
      const bound = (args) => ({
        bind: (...values) => bound(values),
        run: async () => ({ success: true, meta: { changes: Number(statement.run(...args).changes) } }),
        all: async () => ({ results: statement.all(...args) }),
        first: async () => statement.get(...args) ?? null,
      });
      return bound([]);
    },
    async batch(statements) {
      batches++;
      db.exec('BEGIN');
      try {
        const out = [];
        for (const statement of statements) out.push(await statement.run());
        db.exec('COMMIT');
        return out;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return { db, d1, batches: () => batches };
}

function reset() {
  __resetUsageBufferForTests();
  __resetDashboardCacheForTests();
}

test('the first delivered event is flushed while later events remain buffered', async () => {
  reset();
  const { db, d1, batches } = database();
  const now = Date.now();
  const env = { TOKEN_STATS_DB: d1, AIG_TOKEN_D1_SAMPLE_PCT: '0' };
  await persistTokenUsage(env, { prompt_tokens: 1 }, now, 'Air', 200);
  assert.equal(batches(), 1);
  await persistTokenUsage(env, { prompt_tokens: 1 }, now, 'Air', 200);
  assert.equal(batches(), 1);
  await flushUsageBuffer();
  db.close();
});

test('TTFT and success evidence are persisted and rendered when token detail sampling is disabled', async () => {
  reset();
  const { db, d1 } = database();
  const now = Date.now();
  const env = { TOKEN_STATS_DB: d1, AIG_TOKEN_D1_SAMPLE_PCT: '0' };
  await persistTokenUsage(env, { prompt_tokens: 11, completion_tokens: 4 }, now, ' Code-Max ', 600);
  for (let i = 0; i < 19; i++) await persistTokenUsage(env, null, now, 'code-max', 600);
  await flushUsageBuffer();
  const row = db.prepare('SELECT * FROM token_usage_model_hourly').get();
  assert.equal(row.model, 'code-max');
  assert.equal(row.requests, 20);
  assert.equal(row.usage_reports, 1);
  assert.equal(row.usage_missing, 19);
  assert.equal(row.successful_ttft_count, 20);
  assert.equal(row.ttft_b2, 20);
  assert.equal(row.upstream_attempts, fullAccounting ? 20 : 0);
  assert.equal(row.upstream_total_tokens, fullAccounting ? 15 : 0);
  const global = db.prepare("SELECT * FROM token_usage_totals WHERE scope = 'global'").get();
  assert.equal(global.upstream_attempts, 20);
  assert.equal(global.upstream_total_tokens, 15);
  assert.deepEqual((await loadUpstreamModels(env, 7, now)).rows, fullAccounting ? [{ model: 'code-max', total: 15, requests: 20 }] : []);
  const result = await queryAllModelsTtftPercentiles(env, undefined, now);
  assert.equal(result.available, true);
  assert.deepEqual(result.ttft.get('code-max'), {
    available: true,
    p50: 1000,
    p95: 1000,
    p99: null,
    sampleCount: 20,
    p50Insufficient: false,
    p95Insufficient: false,
    p99Insufficient: true,
  });
  assert.ok((await queryRecentModelEvidence(env, undefined, now)).has('code-max'));
  const html = renderModels({ models: [{ id: 'Code-Max', status: 'available' }] }, result.ttft).html;
  assert.match(html, /≤1s/);
  if (fullAccounting) {
    assert.match(html, /class="mr-samples">20<\/td>/);
    assert.match(html, /class="mr-p50-val"[^>]*>≤1s<\/td>/);
    assert.doesNotMatch(html, /P99/);
  } else if (THEME_CSS.includes('.model-table{')) {
    assert.match(html, /class="mr-samples">20<\/td>/);
    assert.match(html, /class="mr-p50-val"[^>]*>≤1s<\/td>/);
    assert.doesNotMatch(html, /P99/);
  } else {
    assert.match(html, />20<\/div>/);
  }
  const usageHtml = await usageSection(env, now);
  assert.ok(!usageHtml.includes('D1 已持久化'));
  assert.ok(!usageHtml.includes('统计批次在约'));
  assert.ok(!usageHtml.includes('Worker 无法读取账户级'));
  db.close();
});

test('mixed sampling keeps sampled model token totals separate from unsampled success evidence', async () => {
  reset();
  const { db, d1 } = database();
  const now = Date.now();
  const env = { TOKEN_STATS_DB: d1, AIG_TOKEN_D1_SAMPLE_PCT: '50' };
  const original = Math.random;
  try {
    Math.random = () => 0.1;
    await persistTokenUsage(env, { prompt_tokens: 10, completion_tokens: 2 }, now, 'Air', 200);
    Math.random = () => 0.9;
    await persistTokenUsage(env, { prompt_tokens: 20, completion_tokens: 4 }, now, 'AIR', 1200);
    await flushUsageBuffer();
  } finally {
    Math.random = original;
  }
  const row = db.prepare('SELECT * FROM token_usage_model_hourly').get();
  assert.equal(row.requests, 2);
  assert.equal(row.successful_ttft_count, 2);
  assert.equal(row.total_tokens, fullAccounting ? 36 : 12);
  assert.equal(row.upstream_total_tokens, fullAccounting ? 36 : 12);
  assert.equal(row.upstream_attempts, fullAccounting ? 2 : 1);
  const global = db.prepare("SELECT * FROM token_usage_totals WHERE scope = 'global'").get();
  assert.equal(global.upstream_total_tokens, 36);
  assert.equal(global.upstream_attempts, 2);
  db.close();
});

test('a failed first flush retains TTFT increments and retries after the throttle window', async () => {
  reset();
  const { db, d1 } = database();
  const initialNow = Date.now();
  const env = { TOKEN_STATS_DB: d1, AIG_TOKEN_D1_SAMPLE_PCT: '0' };
  const batch = d1.batch.bind(d1);
  const originalNow = Date.now;
  let attempts = 0;
  d1.batch = async (statements) => {
    attempts++;
    if (attempts === 1) throw new Error('temporary failure');
    return batch(statements);
  };
  try {
    Date.now = () => initialNow;
    await assert.rejects(persistTokenUsage(env, null, initialNow, 'Air', 200), /temporary failure/);
    await persistTokenUsage(env, null, initialNow, 'Air', 200);
    assert.equal(attempts, 1, 'the failed batch is not retried on every request');
    Date.now = () => initialNow + 5 * 60_000;
    await persistTokenUsage(env, null, initialNow, 'Air', 200);
    const result = await queryAllModelsTtftPercentiles(env, undefined, initialNow);
    assert.equal(result.ttft.get('air').sampleCount, 3);
    assert.equal(db.prepare("SELECT requests FROM token_usage_totals WHERE scope = 'global'").get().requests, 3);
    assert.equal(attempts, 2);
  } finally {
    Date.now = originalNow;
    db.close();
  }
});

test('failed upstream attempts never create successful TTFT evidence', async () => {
  reset();
  const { db, d1 } = database();
  const now = Date.now();
  const env = { TOKEN_STATS_DB: d1, AIG_TOKEN_D1_SAMPLE_PCT: '100' };
  await persistUpstreamAttemptUsage(env, { prompt_tokens: 8 }, now, 'Pro');
  await flushUsageBuffer();
  assert.equal((await queryRecentModelEvidence(env, undefined, now)).size, 0);
  assert.equal((await queryAllModelsTtftPercentiles(env, undefined, now)).ttft.get('pro').sampleCount, 0);
  db.close();
});

test('a TTFT query failure is distinguished from an empty result', async () => {
  reset();
  const env = { TOKEN_STATS_DB: { prepare() { throw new Error('read failed'); } }, AIG_LOG_LEVEL: 'none' };
  const stats = await getCachedDashboardStats(env, Date.now());
  assert.equal(stats.ttft, null);
  const html = renderModels({ models: [{ id: 'Air', status: 'no_record' }] }, stats.ttft).html;
  assert.ok(html.includes('TTFT 统计暂不可用'));
  assert.ok(!html.includes('暂无 TTFT 样本'));
});

test('full model accounting reconciles both delivered and undelivered attempts and refuses incomplete history', async () => {
  if (!fullAccounting) {
    // Old product versions retain the sampled accounting contract until the gateway PR merges.
    assert.ok(THEME_CSS.includes('.summary-bar') || !['--brand:#2458CC;', '--brand:#005A9C;'].some((value) => THEME_CSS.includes(value)));
    return;
  }
  reset();
  const { db, d1 } = database();
  const now = Date.now();
  const env = { TOKEN_STATS_DB: d1, AIG_TOKEN_D1_SAMPLE_PCT: '1', AIG_COST_GUARDS: 'true' };
  for (const [model, amount] of [['Alpha', 400], ['Beta', 300], ['Gamma', 200], ['Delta', 100]]) {
    await persistTokenUsage(env, { prompt_tokens: amount }, now, model);
    await persistUpstreamAttemptUsage(env, { prompt_tokens: 10 }, now, model);
  }
  await flushUsageBuffer();
  const html = await usageSection(env, now);
  assert.match(html, /Alpha<\/div>/i);
  assert.match(html, /Beta<\/div>/i);
  assert.match(html, /Gamma<\/div>/i);
  assert.equal((html.match(/class="model-rank-row"/g) || []).length, 3);
  assert.match(html, /39\.4%/);
  assert.doesNotMatch(html, /抽样/);
  db.exec("DELETE FROM token_usage_model_hourly WHERE model = 'delta'");
  __resetDashboardCacheForTests();
  const incomplete = await usageSection(env, now);
  assert.match(incomplete, /历史模型明细尚不完整/);
  assert.doesNotMatch(incomplete, /class="model-rank-row"/);
  db.close();
});

test('the transition ranks only the latest contiguous reconciled hours and restores the seven-day scope', async () => {
  const usageStore = await import('#target/src/observability/token-usage-store.ts');
  if (typeof usageStore.loadReconciledDashboardModelUsage !== 'function') {
    // The preceding renderer intentionally refuses to rank an incomplete seven-day window.
    assert.ok(THEME_CSS.includes('.activity-summary'));
    return;
  }
  reset();
  if (existsSync(targetPath('src', 'dashboard', 'palette.ts'))) {
    const { BRAND_COLOR } = await import('#target/src/dashboard/theme.ts');
    const { createDashboardPalette } = await import('#target/src/dashboard/palette.ts');
    const palette = createDashboardPalette(BRAND_COLOR);
    for (const mode of ['light', 'dark']) {
      const css = mode === 'light' ? THEME_CSS.split(':root[data-theme')[0] : THEME_CSS.split(':root[data-theme')[1].split('*{')[0];
      assert.ok(css.includes(`--composition-input:${palette[mode].compositionInput};--composition-output:${palette[mode].compositionOutput};`));
    }
  } else {
    assert.ok(THEME_CSS.includes(THEME_CSS.includes('--code:var(--brand-soft);')
      ? '--composition-input:#99BDD7;--composition-output:#D99A0D;'
      : '--composition-input:#9AB8FF;--composition-output:#D99A0D;'));
  }
  assert.match(THEME_CSS, /\.composition-input,\.metric-dot\.input\{background:var\(--composition-input\)\}/);
  assert.match(THEME_CSS, /\.composition-output,\.metric-dot\.output\{background:var\(--composition-output\)\}/);
  assert.doesNotMatch(THEME_CSS, /\.composition-metric\.metric-left strong\{color:/);
  const { db, d1 } = database();
  let reconciliationReads = 0;
  const prepare = d1.prepare.bind(d1);
  d1.prepare = (sql) => {
    if (sql.includes('WITH model_hours AS')) reconciliationReads++;
    return prepare(sql);
  };
  const hour = 3600_000;
  const now = Date.UTC(2026, 11, 26, 6, 30);
  const env = { TOKEN_STATS_DB: d1 };
  await persistTokenUsage(env, { prompt_tokens: 99_999 }, now - 72 * hour, 'old-complete');
  await persistTokenUsage(env, { prompt_tokens: 50_000 }, now - 25 * hour, 'old-sample');
  for (const [model, tokens] of [['Alpha', 400], ['Beta', 300], ['Gamma', 200], ['Delta', 100]]) {
    await persistTokenUsage(env, { prompt_tokens: tokens }, now - 2 * hour, model);
    await persistUpstreamAttemptUsage(env, { prompt_tokens: 10 }, now, model);
  }
  await flushUsageBuffer();
  db.exec("UPDATE token_usage_model_hourly SET upstream_total_tokens=1, upstream_attempts=0 WHERE model='old-sample'");
  const transition = await usageSection(env, now);
  assert.match(transition, /模型使用 · 近 1 天<\/h3>/);
  assert.match(transition, /class="stat-value" title="151,039"/);
  assert.match(transition, /class="badge activity-summary" title="6 次请求 · 151,039 Token"/);
  assert.equal((transition.match(/class="model-rank-row"/g) || []).length, 3);
  assert.match(transition, /Alpha<\/div>/i);
  assert.match(transition, /39\.4%/);
  assert.doesNotMatch(transition, /old-sample|old-complete|历史模型明细尚不完整/);
  assert.equal(reconciliationReads, 1, 'one bounded fallback read during incomplete coverage');
  await usageSection(env, now);
  assert.equal(reconciliationReads, 1, 'the fallback shares the existing dashboard cache');
  // A newer gap cannot be hidden by older valid rows. It leaves no complete suffix.
  db.exec("DELETE FROM token_usage_model_hourly WHERE model='delta' AND hour='2026-12-26T06:00:00Z'");
  __resetDashboardCacheForTests();
  const blocked = await usageSection(env, now);
  assert.match(blocked, /历史模型明细尚不完整/);
  assert.doesNotMatch(blocked, /class="model-rank-row"/);
  // After the previous gap has rolled out, the ordinary seven-day rank returns.
  db.exec("DELETE FROM token_usage_hourly WHERE hour < '2026-12-26T00:00:00Z'");
  db.exec("DELETE FROM token_usage_model_hourly WHERE hour < '2026-12-26T00:00:00Z'");
  await persistUpstreamAttemptUsage(env, { prompt_tokens: 10 }, now + 8 * 24 * hour, 'Alpha');
  await flushUsageBuffer();
  __resetDashboardCacheForTests();
  const complete = await usageSection(env, now + 8 * 24 * hour);
  assert.match(complete, /模型使用 · 近 7 天<\/h3>/);
  assert.match(complete, /Alpha<\/div>/i);
  assert.equal(reconciliationReads, 2, 'normal seven-day accounting does not require the fallback query');
  db.close();
});
