
import { assert, beforeEach, test } from '#kit/harness.mjs';
import worker from '#target/src/index.ts';
import { preflight } from '#target/scripts/github-deployment-config.ts';
import { AGENT_KEY, AIR_KEY, MAX_KEY, makeEnv, resetCaches } from './hardening-fixtures.mjs';

beforeEach(resetCaches);

const get = (path, key, env) =>
  worker.fetch(new Request(`https://gateway.example.com${path}`, { headers: { authorization: `Bearer ${key}` } }), env, {});

test('without the variable only MAX and ULTRA keys read diagnostics', async () => {
  const env = makeEnv({ AIG_ACCESS_KEY_ULTRA: 'ultra-test-key', AIG_ACCESS_MODELS_ULTRA: '*' });
  for (const path of ['/health', '/metrics']) {
    assert.equal((await get(path, MAX_KEY, env)).status, 200, path);
    assert.equal((await get(path, 'ultra-test-key', env)).status, 200, path);
    assert.equal((await get(path, AIR_KEY, env)).status, 403, path);
    assert.equal((await get(path, AGENT_KEY, env)).status, 403, path);
  }
});

test('"*" lets every valid key read diagnostics', async () => {
  const env = makeEnv({ AIG_DIAGNOSTICS_GROUPS: '*' });
  for (const path of ['/health', '/metrics']) {
    assert.equal((await get(path, AIR_KEY, env)).status, 200, path);
    assert.equal((await get(path, AGENT_KEY, env)).status, 200, path);
  }
  assert.equal((await get('/health', 'wrong-key', env)).status, 401);
});

test('with the variable only the named groups read diagnostics', async () => {
  const env = makeEnv({ AIG_DIAGNOSTICS_GROUPS: 'AGENT' });
  for (const path of ['/health', '/metrics']) {
    assert.equal((await get(path, AIR_KEY, env)).status, 403, path);
    assert.equal((await get(path, AGENT_KEY, env)).status, 200, path);
  }
  assert.equal((await get('/health', 'wrong-key', env)).status, 401);
});

test('group names are case-insensitive and may be listed together', async () => {
  const env = makeEnv({ AIG_DIAGNOSTICS_GROUPS: ' air , agent ' });
  assert.equal((await get('/metrics', AIR_KEY, env)).status, 200);
  assert.equal((await get('/metrics', AGENT_KEY, env)).status, 200);
});

test('the model list stays open to every key', async () => {
  const env = makeEnv({ AIG_DIAGNOSTICS_GROUPS: 'AGENT' });
  assert.equal((await get('/v1/models', AIR_KEY, env)).status, 200);
});

const deployEnv = (extra) => ({
  CLOUDFLARE_ACCOUNT_ID: 'account',
  CLOUDFLARE_API_TOKEN: 'token',
  AIG_PUBLIC_URL: 'https://gateway.example.com',
  AIG_TIER1_NODES_01: JSON.stringify([{ id: 'n1', provider: 'mock', base_url: 'https://n1.example.com/v1', models: { m: 'up' } }]),
  AIG_TIER1_CREDENTIALS_01: JSON.stringify({ n1: 'upstream-key' }),
  AIG_GENERATION_AUTH_KEY: 'generation-test-key-0123456789abcdef',
  AIG_INFERENCE_AUTH_KEY: 'inference-test-key-0123456789abcdef',
  AIG_PERCEPTION_AUTH_KEY: 'perception-test-key-0123456789abcdef',
  AIG_AFFINITY_KV_ID: 'kv-id',
  ...extra,
});
test('deployment preflight does not require a dedicated health secret', () => {
  const env = deployEnv({
    AIG_ACCESS_KEY_AIR: 'k',
    AIG_DIAGNOSTICS_GROUPS: 'MAX',
  });
  assert.ok(!('AIG_DEPLOY_HEALTH_KEY' in env));
  assert.deepEqual(preflight(env).errors, []);
});
