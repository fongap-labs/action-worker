
import { targetPath, targetRoot as root } from '#kit/target.mjs';
import { targetScript } from './target-scripts.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path, { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

try {

  const deployManifest = JSON.parse(readFileSync(join(root, '.github/deploy.json'), 'utf8'));
  const deployScript = readFileSync(join(root, 'scripts/deploy.sh'), 'utf8').replace(/\r\n/g, '\n');
  const ci = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8').replace(/\r\n/g, '\n');

  assert.equal(existsSync(join(root, '.github/workflows/deploy.yml')), false);
  assert.deepEqual(deployManifest, {
    schema_version: '1',
    adapter: 'source-script',
    automatic: false,
    ignore_docs_only: true,
    runner_profile: 'production-deploy',
    environment: 'production',
    entrypoint: 'scripts/deploy.sh',
  });
  assert.match(deployScript, /DEPLOY_SOURCE_SHA/);
  assert.match(deployScript, /AIG_IS_DEPLOY_ENABLED/);
  assert.match(deployScript, /cloudflare-wrangler\.(?:ts|mjs) deploy/);
  assert.match(deployScript, /cloudflare-wrangler\.(?:ts|mjs) rollback/);
  assert.match(deployScript, /persistent-deployment\.(?:ts|mjs) preflight/);
  assert.match(deployScript, /persistent-deployment\.(?:ts|mjs) verify-secrets/);
  assert.match(deployScript, /secret list/);
  assert.doesNotMatch(deployScript, /--secrets-file|gateway-secrets\.json/);
  assert.match(deployScript, /persistent-deployment\.(?:ts|mjs) health-check/);
  assert.doesNotMatch(deployScript, /AW_DISPATCH_TOKEN|AW_CONTROL_TOKEN|AW_ADMIN_TOKEN/);
  assert.doesNotMatch(deployScript, /wrangler@\d+\.\d+\.\d+/);

  assert.match(ci, /run-central-ci-ref/);
  assert.doesNotMatch(ci, /^  push:\s*$/m);
  assert.match(ci, /AW_DISPATCH_TOKEN/);
  assert.doesNotMatch(ci, /npm\s+run/);

  console.log('deployment-workflow-contract: source-owned deploy contract passed');
  console.log('ok - file:deployment-workflow-contract');
} catch (error) {
  console.error('not ok - deployment-workflow-contract-test.mjs failed');
  console.error(error?.stack || error);
  process.exitCode = 1;
}

try {

  const deploy = readFileSync(targetPath('scripts/deploy.sh'), 'utf8');

  assert.match(deploy, /AIG_IS_DEPLOY_ENABLED/);
  for (const [enabled, code, message] of [
    ['false', 77, /deployment is disabled/],
    ['invalid', 64, /must be true or false/],
  ]) {
    const result = spawnSync('bash', [targetPath('scripts/deploy.sh')], {
      cwd: root,
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, AIG_IS_DEPLOY_ENABLED: enabled, DEPLOY_SOURCE_SHA: '' },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, code, 'Disabled or invalid production switch must fail closed');
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stdout, /Deployment complete|deployment completed/i);
  }
  assert.match(deploy, /cloudflare-wrangler\.(?:ts|mjs) deploy/);
  assert.doesNotMatch(deploy, /AW_DISPATCH_TOKEN|AW_CONTROL_TOKEN|AW_ADMIN_TOKEN/);
  assert.doesNotMatch(deploy, /wrangler@\d+\.\d+\.\d+/);

  console.log('deploy kill-switch contract tests passed.');
  console.log('ok - file:deploy-kill-switch');
} catch (error) {
  console.error('not ok - deploy-kill-switch-test.mjs failed');
  console.error(error?.stack || error);
  process.exitCode = 1;
}

try {

  const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  const central = fs.readFileSync(path.join(root, '.github', 'scripts', 'central-ci.sh'), 'utf8');
  const migrationsCheck = fs.readFileSync(targetScript('migrations-check'), 'utf8');

  assert.match(workflow, /run-central-ci-ref/, 'main CI must dispatch to Action Worker');
  const pkg = JSON.parse(readFileSync(targetPath('package.json'), 'utf8'));
  if (pkg.scripts['validate:source'] !== undefined) {
    const source = pkg.scripts['validate:source'];
    const checks = pkg.scripts['validate:source:checks'];
    assert.equal(pkg.scripts['validate:merge'], 'npm run validate:source');
    assert.equal(pkg.scripts['validate:deploy'], 'npm run validate:source');
    assert.doesNotMatch(central, /CENTRAL_CI_(?:PR_NUMBER|EVENT_ACTION|QUEUE_REF)/);
    const beforeTooling = ['check', 'check:deployment-config', 'check:access-key-sync',
      'migrations:check', 'security:scan', 'check:docs'];
    const afterTooling = ['check:stream', 'check:links', 'validate:shared-contracts'];
    const commands = (names) => names.map((name) => 'npm run ' + name).join(' && ');
    if (checks === undefined) {
      assert.match(central, /^run_phase validate-source npm run validate:source$/m);
      assert.equal(source, commands([...beforeTooling, 'lint', 'typecheck', ...afterTooling]));
    } else {
      assert.match(central, /^run_phase validate-source npm run validate:source:checks$/m);
      assert.match(central, /^run_phase biome npx --no-install biome check --max-diagnostics=200 \.$/m);
      assert.match(central, /^run_phase typecheck npx --no-install tsc --noEmit$/m);
      assert.equal(source, commands(['lint', 'typecheck', 'validate:source:checks']));
      assert.equal(checks, commands([...beforeTooling, ...afterTooling]));
    }
    for (const phase of ['source', 'source:checks', 'merge', 'deploy']) {
      assert.equal(Object.hasOwn(pkg.scripts, 'prevalidate:' + phase), false);
      assert.equal(Object.hasOwn(pkg.scripts, 'postvalidate:' + phase), false);
    }
    for (const phase of ['npm-ci', 'biome', 'typecheck', 'validate-source', 'test-pack', 'check-deploy']) {
      assert.equal((central.match(new RegExp('^run_phase ' + phase + ' ', 'gm')) ?? []).length, 1);
    }
    assert.doesNotMatch(central, /run_phase validate-(?:merge|deploy) /);
    assert.match(central, /run_phase check-deploy npm run check:deploy/);
    assert.match(migrationsCheck, /CENTRAL_CI_BASE_SHA/, 'CI migration checks must use the trusted immutable base');
    const invalid = spawnSync(process.execPath, [targetScript('migrations-check')], {
      cwd: root, env: { ...process.env, CENTRAL_CI_BASE_SHA: 'invalid' }, encoding: 'utf8', timeout: 5000,
    });
    assert.notEqual(invalid.status, 0, 'Invalid explicit central base must not fall back to local Git history');
    assert.match(invalid.stderr, /invalid central CI base SHA/);

  } else {
    assert.match(central, /npm run validate:merge/, 'central CI must execute merge validation with full checkout history');
    assert.match(central, /CENTRAL_CI_PR_NUMBER/, 'legacy CI must distinguish PR and default-branch validation');
  }

  assert.ok(!/skipping immutability check/i.test(migrationsCheck));
  assert.match(migrationsCheck, /immutability check requires complete git history/);

  console.log('CI migration immutability contract passed.');
  console.log('ok - file:ci-migration-immutability-contract');
} catch (error) {
  console.error('not ok - ci-migration-immutability-contract-test.mjs failed');
  console.error(error?.stack || error);
  process.exitCode = 1;
}

try {
  // @ts-check

  const here = path.dirname(fileURLToPath(import.meta.url));

  const checkPath = targetScript('migrations-check');

  const _source = await import(pathToFileURL(checkPath).href).catch(() => null);

  const FILENAME_RE = /^(\d{3,})_([a-z0-9_]+)\.sql$/;
  const parseName = (f) => {
    const m = FILENAME_RE.exec(f);
    if (!m) return null;
    return { num: Number.parseInt(m[1], 10), slug: m[2] };
  };

  function expectParse(f) {
    const p = parseName(f);
    assert.ok(p, `${f} should parse as a valid migration filename`);
    return p;
  }

  function expectReject(f) {
    const p = parseName(f);
    assert.equal(p, null, `${f} should NOT parse as a valid migration filename`);
  }

  await test('parse: 4-digit prefix is accepted (matches shipped files)', () => {
    const p = expectParse('0001_token_usage_hourly.sql');
    assert.equal(p.num, 1);
    assert.equal(p.slug, 'token_usage_hourly');
  });

  await test('parse: 3-digit prefix is accepted', () => {
    const p = expectParse('001_foo.sql');
    assert.equal(p.num, 1);
    assert.equal(p.slug, 'foo');
  });

  await test('parse: slug may contain digits and underscores', () => {
    expectParse('0007_drop_redundant_usage_indexes.sql');
    expectParse('0010_add_ocr_capability_2026_01_15.sql');
  });

  await test('reject: missing NNN prefix', () => {
    expectReject('token_usage_hourly.sql');
    expectReject('foo.sql');
    expectReject('001-foo.sql');
  });

  await test('reject: invalid slug characters', () => {
    expectReject('0001_Token.sql');
    expectReject('0001_foo-bar.sql');
    expectReject('0001_foo bar.sql');
    expectReject('0001_.sql');
  });

  await test('reject: non-sql files', () => {
    expectReject('0001_foo.md');
    expectReject('0001_foo.txt');
    expectReject('0001_foo');
  });

  await test('shipped files in migrations/ all parse cleanly', async () => {
    const fs = await import('node:fs');
    const dir = path.join(root, 'migrations');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql'));
    for (const f of files) {
      expectParse(f);
    }
    const nums = files.map((f) => expectParse(f).num).sort((a, b) => a - b);
    for (let i = 1; i < nums.length; i += 1) {
      assert.equal(nums[i] - nums[i - 1], 1, `gap between ${nums[i - 1]} and ${nums[i]}`);
    }
  });

  async function test(name, fn) {
    try {
      await fn();
      console.log(`ok - ${name}`);
    } catch (error) {
      console.error(`not ok - ${name}`);
      console.error(error?.stack || error);
      process.exitCode = 1;
    }
  }
  console.log('ok - file:migrations-check');
} catch (error) {
  console.error('not ok - migrations-check-test.mjs failed');
  console.error(error?.stack || error);
  process.exitCode = 1;
}

try {

  const scanner = targetScript('secret-scan');
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-gateway-secret-scan-'));

  try {
    const fakeKey = `sk-${'A'.repeat(24)}`;
    for (const ext of ['.ts', '.tsx', '.mts', '.cts']) {
      fs.writeFileSync(path.join(fixtureRoot, `fixture${ext}`), `export const leaked = '${fakeKey}';\n`, 'utf8');
    }

    const result = spawnSync(process.execPath, [scanner, '--root', fixtureRoot], {
      cwd: root,
      encoding: 'utf8',
    });
    const output = `${result.stdout || ''}\n${result.stderr || ''}`;

    assert.equal(result.status, 1, 'secret scanner must reject TypeScript fixtures containing a fake secret');
    for (const ext of ['.ts', '.tsx', '.mts', '.cts']) {
      assert.ok(output.includes(`fixture${ext}`), `scanner output must include the ${ext} fixture`);
    }
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }

  console.log('secret scanner TypeScript fixture test passed.');
  console.log('ok - file:secret-scan-typescript-fixture');
} catch (error) {
  console.error('not ok - secret-scan-typescript-fixture-test.mjs failed');
  console.error(error?.stack || error);
  process.exitCode = 1;
}
