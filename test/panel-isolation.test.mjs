import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('panel telemetry uses Antigravity quotas without a local Codex CLI installation', async t => {
  const dir = mkdtempSync(fileURLToPath(new URL('./.panel-isolation-', import.meta.url)));
  let flushTrajectoryCacheNow;
  t.after(() => {
    // Flush pending writes before the backend's exit hook can recreate the test ledger.
    flushTrajectoryCacheNow?.();
    rmSync(dir, { recursive: true, force: true });
  });
  const env = {
    ANTIGRAVITY_GEMINI_DIR: dir,
    ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
    USAGE_MONITOR_APP_DATA_DIR: join(dir, 'host'),
    USAGE_MONITOR_DATA_DIR: join(dir, 'panel'),
    CODEX_HOME: join(dir, 'absent'),
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }

  const resetTime = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const model = (modelId, remainingFraction) => ({
    modelId,
    modelOrAlias: { model: modelId },
    label: modelId,
    quotaInfo: { remainingFraction, resetTime },
  });
  const clientModelConfigs = [model('gemini-4-neon', 0.75), model('claude-sonnet', 0.5)];
  t.mock.method(globalThis, 'fetch', async url => {
    const { origin, pathname } = new URL(url);
    if (origin !== 'http://test.invalid') throw new Error(`Unexpected fetch origin: ${origin}`);
    const body = pathname.endsWith('/GetUserStatus')
      ? { userStatus: { cascadeModelConfigData: { clientModelConfigs } } }
      : {};
    return new Response(JSON.stringify(body));
  });

  const { dispatchBridgeApiRequest } = await import('../sidecars/panel/backend/api-actions.mjs');
  ({ flushTrajectoryCacheNow } = await import('../sidecars/panel/backend/config.mjs'));
  const response = await dispatchBridgeApiRequest('/api/telemetry', 'GET', { stepDetails: 'display' });
  assert.equal(response.status, 200);
  const payload = JSON.parse(response.body);
  assert.equal(Object.hasOwn(payload, 'codexCli'), false);
  assert.equal(payload.quotas.pools.find(pool => pool.poolKey === 'Gemini')?.remainingPct, 75);
  assert.equal(payload.quotas.pools.find(pool => pool.poolKey === 'Claude & GPT')?.remainingPct, 50);
});

test('panel and floating window assets contain no Codex CLI card', () => {
  for (const asset of ['app.js', 'styles.css', 'backend/window-bridge.mjs']) {
    const source = readFileSync(new URL(`../sidecars/panel/${asset}`, import.meta.url), 'utf8');
    assert.equal(/codex[-_\s]?cli/i.test(source), false, asset);
  }
});
