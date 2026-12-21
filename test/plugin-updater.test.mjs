import assert from 'node:assert/strict';
import test from 'node:test';
import { cloudSyncState } from '../sidecars/panel/backend/config.mjs';
import {
  getCloudStatus,
  MODEL_PRICING,
  PLACEHOLDER_MAP,
  rebuildActiveCatalog,
} from '../sidecars/panel/backend/pricing-catalog.mjs';
import { performPluginUpdate } from '../sidecars/panel/backend/plugin-updater.mjs';

test('skips both manual and automatic upstream plugin updates', async () => {
  const expected = { updated: false, skipped: true, reason: 'custom_bundle_updater_disabled' };
  assert.deepEqual(await performPluginUpdate(), expected);
  assert.deepEqual(await performPluginUpdate({ isAuto: true }), expected);
});

const repo = 'https://github.com/soda344278/antigravity-context-kit';
const upstream = 'https://github.com/yuhuan-dev/antigravity-usage-monitor';
const upstreamMeta = {
  latestPluginVersion: '9.9.9',
  releaseUrl: `${upstream}/releases/latest`,
  downloadUrl: `${upstream}/releases/latest/download/usage-monitor.zip`,
  archiveFallbackUrl: `${upstream}/archive/refs/heads/main.zip`,
};

function assertBundleStatus() {
  const status = getCloudStatus();
  assert.equal(status.currentPluginVersion, '2.0.0');
  assert.equal(status.latestPluginVersion, '2.0.0');
  assert.equal(status.updateAvailable, false);
  assert.equal(status.releaseUrl, `${repo}/releases/latest`);
  assert.equal(status.downloadUrl, `${repo}/archive/refs/heads/main.zip`);
}

test('reports the installed bundle version with a populated catalog', () => {
  assertBundleStatus();
  assert.ok(Object.keys(MODEL_PRICING).length > 0);
  assert.ok(Object.keys(PLACEHOLDER_MAP).length > 0);
});

test('ignores upstream release metadata injected into cloud state', () => {
  const previous = { ...cloudSyncState };
  try {
    Object.assign(cloudSyncState, upstreamMeta);
    assertBundleStatus();
  } finally {
    Object.assign(cloudSyncState, previous);
  }
});

test('merges upstream pricing and placeholders without adopting upstream releases', () => {
  const previous = { ...cloudSyncState };
  const remote = {
    ...upstreamMeta,
    catalogVersion: '2099.01.01',
    updatedAt: '2099-01-01T00:00:00Z',
    fetchedAtMs: 123456789,
    sourceUrl: 'https://raw.githubusercontent.com/yuhuan-dev/antigravity-usage-monitor/main/pricing-catalog.json',
    pricing: { example: { input: 3, cache: 1, output: 8, short: 'example', family: 'Other' } },
    placeholders: { EXAMPLE: { modelId: 'example', label: 'Example' } },
  };
  try {
    rebuildActiveCatalog(remote);
    assert.deepEqual(MODEL_PRICING.example, remote.pricing.example);
    assert.deepEqual(PLACEHOLDER_MAP.EXAMPLE, remote.placeholders.EXAMPLE);
    for (const key of ['catalogVersion', 'updatedAt', 'fetchedAtMs', 'sourceUrl']) {
      assert.equal(cloudSyncState[key], remote[key]);
    }
    assert.equal(cloudSyncState.latestPluginVersion, '2.0.0');
    assert.equal(cloudSyncState.releaseUrl, `${repo}/releases/latest`);
    assert.equal(cloudSyncState.downloadUrl, `${repo}/archive/refs/heads/main.zip`);
    assert.equal(cloudSyncState.archiveFallbackUrl, cloudSyncState.downloadUrl);
    assertBundleStatus();
  } finally {
    rebuildActiveCatalog();
    Object.assign(cloudSyncState, previous);
  }
});
