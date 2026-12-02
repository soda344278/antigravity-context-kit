import assert from 'node:assert/strict';
import test from 'node:test';
import { performPluginUpdate } from '../sidecars/panel/backend/plugin-updater.mjs';

test('skips both manual and automatic upstream plugin updates', async () => {
  const expected = { updated: false, skipped: true, reason: 'custom_bundle_updater_disabled' };
  assert.deepEqual(await performPluginUpdate(), expected);
  assert.deepEqual(await performPluginUpdate({ isAuto: true }), expected);
});
