import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { handoffPath, readJson, statePath, updateConfig, writeJson } from '../src/config.mjs';
import { runHook } from '../src/hook-runner.mjs';

const conversationId = 'source';
const testDir = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(testDir, '..');

function fixture(t, config = {}) {
  const dir = mkdtempSync(join(testDir, '.hook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  const transcriptPath = join(dir, 'transcript.jsonl');
  const input = { hookEventName: 'PreInvocation', conversationId, transcriptPath, cwd: dir, modelName: 'example' };
  const path = statePath(dataDir, conversationId);
  updateConfig(dataDir, { defaultContextLimit: 100, ...config });
  return {
    dir, dataDir, transcriptPath, input, path,
    run: (patch, env = {}) => runHook({ ...input, ...patch }, { env, dataDir, usageData: join(dir, 'usage') }),
    state: () => readJson(path, null),
    append: (...records) => appendFileSync(transcriptPath, records.map(record => JSON.stringify(record)).join('\n') + '\n'),
  };
}

function planner(step_index, input_tokens, model) {
  return { type: 'PLANNER_RESPONSE', step_index, input_tokens, model };
}

function injected(result, usage) {
  const systemMessage = result.injectSteps?.[0]?.systemMessage?.systemMessage;
  assert.deepEqual(result, { injectSteps: [{ systemMessage: { systemMessage } }] });
  assert.ok(systemMessage.includes(usage));
  return systemMessage;
}

test('warns at the warning boundary once and escalates once at the handoff boundary', t => {
  const f = fixture(t, { modelLimitOverrides: { 'planner-model': 200 } });
  f.append(planner(1, 149, 'planner-model'));
  assert.deepEqual(f.run(), {});
  f.append(planner(2, 150, 'planner-model'));
  assert.match(injected(f.run(), '75.0% (150/200 tokens)'), /Continue the current task/);
  assert.deepEqual(f.run({ hookEventName: 'PostInvocation' }), {});
  f.append(planner(3, 170, 'planner-model'));
  assert.match(injected(f.run({ hookEventName: 'PostInvocation' }), '85.0% (170/200 tokens)'),
    /handoff_create_continuation with conversationId "source"/);
  assert.deepEqual(f.run(), {});
  const { cwd, transcriptPath, usedTokens, limitTokens, limitSource, usagePct, requestedMode, stepIndex } = f.state();
  assert.deepEqual({ cwd, transcriptPath, usedTokens, limitTokens, limitSource, usagePct, requestedMode, stepIndex }, {
    cwd: f.dir, transcriptPath: f.transcriptPath, usedTokens: 170, limitTokens: 200,
    limitSource: 'config', usagePct: 85, requestedMode: 'auto', stepIndex: 3,
  });
});

test('uses Stop only for idle handoff and respects continuation and termination guards', t => {
  const f = fixture(t);
  const stop = { hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL' };
  f.append(planner(1, 75));
  assert.deepEqual(f.run(stop), {});
  assert.match(injected(f.run(), '75.0% (75/100 tokens)'), /Continue the current task/);
  f.append(planner(2, 90));
  assert.deepEqual(f.run({ ...stop, terminationReason: 'ERROR' }), {});
  assert.deepEqual(f.run({ ...stop, continuationActive: true }), {});
  assert.equal(f.state().stepIndex, 1);
  const result = f.run(stop);
  assert.deepEqual(Object.keys(result).sort(), ['decision', 'reason']);
  assert.equal(result.decision, 'continue');
  assert.match(result.reason, /90\.0%.*Follow the context-handoff skill now/);
  assert.deepEqual(f.run(stop), {});
});

test('falls back once on idle Stop after an invocation handoff request', t => {
  const f = fixture(t);
  const stop = { hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL' };
  f.append(planner(1, 85));
  assert.match(injected(f.run(), '85.0% (85/100 tokens)'), /create a continuation/);
  assert.deepEqual(f.run({ hookEventName: 'PostInvocation' }), {});
  assert.equal(f.state().invocationRequestedMode, 'auto');
  assert.equal(f.state().stopRequestedMode, undefined);
  const result = f.run(stop);
  assert.equal(result.decision, 'continue');
  assert.match(result.reason, /85\.0%.*create a continuation/);
  assert.equal(f.state().stopRequestedMode, 'auto');
  assert.equal(f.state().requestedMode, 'auto');
  f.append(planner(2, 90));
  assert.deepEqual(f.run(stop), {});
  assert.deepEqual(f.run(), {});

  f.append(planner(3, 80));
  assert.deepEqual(f.run(stop), {});
  assert.equal(f.state().invocationRequestedMode, null);
  assert.equal(f.state().stopRequestedMode, null);
  f.append(planner(4, 90));
  assert.equal(f.run(stop).decision, 'continue');
  assert.match(injected(f.run(), '90.0% (90/100 tokens)'), /create a continuation/);
});

test('supports auto, confirm, and off, and rearms when usage drops', t => {
  const f = fixture(t);
  f.append(planner(1, 90));
  assert.match(injected(f.run(), '90.0% (90/100 tokens)'), /create a continuation/);
  updateConfig(f.dataDir, { mode: 'confirm' });
  assert.match(injected(f.run(), '90.0% (90/100 tokens)'), /explicit confirmation.*confirmed: true/);
  assert.deepEqual(f.run(), {});
  f.append(planner(2, 60));
  assert.deepEqual(f.run(), {});
  f.append(planner(3, 76));
  assert.match(injected(f.run(), '76.0% (76/100 tokens)'), /Continue the current task/);
  f.append(planner(4, 91));
  assert.match(injected(f.run(), '91.0% (91/100 tokens)'), /explicit confirmation/);
  updateConfig(f.dataDir, { mode: 'off' });
  f.append(planner(5, 99));
  assert.deepEqual(f.run(), {});
  assert.equal(f.state().warned, false);
  assert.equal(f.state().requestedMode, null);
  assert.equal(f.state().stepIndex, 4);
  updateConfig(f.dataDir, { mode: 'auto' });
  assert.match(injected(f.run(), '99.0% (99/100 tokens)'), /create a continuation/);
});

test('rearms after checkpoints, step rollback, and transcript replacement', t => {
  const f = fixture(t);
  const handoff = expected => assert.match(injected(f.run(), expected), /create a continuation/);
  f.append(planner(5, 90));
  handoff('90.0% (90/100 tokens)');
  f.append({ type: 'CHECKPOINT', step_index: 6 });
  assert.deepEqual(f.run(), {});
  assert.equal(f.state().usedTokens, null);
  assert.equal(f.state().usagePct, null);
  assert.equal(f.state().requestedMode, null);
  f.append(planner(7, 91));
  handoff('91.0% (91/100 tokens)');
  f.append({ type: 'CHECKPOINT', step_index: 8 }, planner(9, 92));
  handoff('92.0% (92/100 tokens)');
  assert.deepEqual(f.run(), {});
  writeFileSync(f.transcriptPath, JSON.stringify(planner(1, 93)));
  handoff('93.0% (93/100 tokens)');
  const replacement = join(f.dir, 'replacement.jsonl');
  writeFileSync(replacement, JSON.stringify(planner(1, 94)));
  assert.match(injected(f.run({ transcriptPath: replacement }), '94.0% (94/100 tokens)'), /create a continuation/);
  assert.equal(f.state().transcriptPath, replacement);
});

test('uses remembered transcript metadata and accepts only a matching shell project', t => {
  const f = fixture(t);
  f.append(planner(1, 60));
  assert.deepEqual(f.run(undefined, {
    ANTIGRAVITY_CONVERSATION_ID: 'different', ANTIGRAVITY_PROJECT_ID: 'wrong',
  }), {});
  assert.equal(f.state().projectId, undefined);
  assert.deepEqual(f.run(undefined, {
    ANTIGRAVITY_CONVERSATION_ID: conversationId, ANTIGRAVITY_PROJECT_ID: 'expected',
  }), {});
  f.append(planner(2, 80));
  assert.match(injected(f.run({ transcriptPath: undefined, modelName: undefined, cwd: undefined }),
    '80.0% (80/100 tokens)'), /Continue the current task/);
  assert.equal(f.state().projectId, 'expected');
  assert.equal(f.state().modelName, 'example');
});

test('does not request a handoff at the chain limit or if a handoff already exists', t => {
  const f = fixture(t, { maxChainDepth: 2 });
  f.append(planner(1, 95));
  writeJson(join(f.dataDir, 'lineage.json'), { [conversationId]: { parentId: 'prior', depth: 2 } });
  assert.deepEqual(f.run(), {});
  updateConfig(f.dataDir, { maxChainDepth: 3 });
  writeJson(handoffPath(f.dataDir, conversationId), { status: 'pending' });
  assert.deepEqual(f.run(), {});
  assert.deepEqual(f.run({ hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL' }), {});
  assert.equal(f.state().usagePct, 95);
  assert.equal(f.state().requestedMode, undefined);
});

test('a held lock, unknown event, or missing ID leaves state untouched', t => {
  const f = fixture(t);
  f.append(planner(1, 90));
  assert.deepEqual(f.run({ hookEventName: 'Other' }), {});
  assert.deepEqual(f.run({ conversationId: undefined }), {});
  const lock = f.path + '.lock';
  mkdirSync(lock, { recursive: true });
  assert.deepEqual(f.run(), {});
  assert.equal(f.state(), null);
  assert.ok(existsSync(lock));
  assert.throws(() => f.run({ conversationId: '../outside' }), /Invalid or missing conversation ID/);
});

test('context-hook CLI emits one clean JSON line for valid, BOM-prefixed, and malformed stdin', t => {
  const f = fixture(t, { modelLimitOverrides: { example: 100 } });
  f.append(planner(1, 75));
  const invoke = input => {
    const result = spawnSync(process.execPath, ['scripts/context-hook.mjs'], {
      cwd: pluginRoot, env: { PLUGIN_DATA: f.dataDir, USERPROFILE: f.dir, HOME: f.dir },
      input, encoding: 'utf8', timeout: 5000, windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /^[^\r\n]+\n$/);
    return JSON.parse(result.stdout);
  };
  assert.match(injected(invoke('\uFEFF' + JSON.stringify(f.input)), '75.0% (75/100 tokens)'),
    /Continue the current task/);
  assert.deepEqual(invoke(JSON.stringify(f.input)), {});
  assert.deepEqual(invoke('{broken'), {});
});
