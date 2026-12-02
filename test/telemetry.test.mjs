import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG } from '../src/config.mjs';
import { runHook } from '../src/hook-runner.mjs';
import { readTranscript, resolveLimit } from '../src/telemetry.mjs';

const testDir = dirname(fileURLToPath(import.meta.url));
const DatabaseSync = (await import('node:sqlite').catch(() => null))?.DatabaseSync;
const sqliteTest = { skip: !DatabaseSync && 'Built-in SQLite unavailable' };

function fixture(t) {
  const dir = mkdtempSync(join(testDir, '.telemetry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function planner(step_index, counters = {}) {
  return JSON.stringify({ type: 'PLANNER_RESPONSE', step_index, model: 'example', ...counters });
}

test('reads the latest planner across chunks, ignoring trailing records and truncated JSON', t => {
  const transcript = join(fixture(t), 'transcript.jsonl');
  const model = '模型';
  writeFileSync(transcript, [
    planner(1, { input_tokens: 9000 }),
    planner(2, {
      model, input_tokens: '100', cache_read_tokens: 20, output_tokens: '3', response_tokens: 999,
      response: '交接'.repeat(40000),
    }),
    JSON.stringify({ type: 'TOOL_RESULT', step_index: 3, input_tokens: 9999 }),
    '{"type":"PLANNER_RESPONSE",',
  ].join('\r\n'));
  assert.deepEqual(readTranscript(transcript), {
    kind: 'planner', stepIndex: 2, usedTokens: 123, model,
  });
});

test('handles a BOM, missing final newline, zero usage, and invalid counters', t => {
  const transcript = join(fixture(t), 'transcript.jsonl');
  const cases = [
    [{ input_tokens: 5, cache_read_tokens: '12', output_tokens: '0', response_tokens: '3' }, 20],
    [{ input_tokens: -1, cache_read_tokens: 1.5, output_tokens: false, response_tokens: '0' }, 0],
    [{ input_tokens: '1e3', cache_read_tokens: -1, output_tokens: null }, null],
  ];
  for (const [counters, expected] of cases) {
    writeFileSync(transcript, '\uFEFF' + planner(0, counters));
    assert.equal(readTranscript(transcript).usedTokens, expected);
  }
});

test('reports a new checkpoint once with post-checkpoint usage and ignores earlier usage after a bare checkpoint', t => {
  const transcript = join(fixture(t), 'transcript.jsonl');
  const records = [
    planner(6, { input_tokens: 900 }),
    JSON.stringify({ type: 'CORTEX_STEP_TYPE_CHECKPOINT', step_index: 7 }),
    planner(8, { input_tokens: 25 }),
    planner(9, { input_tokens: 50 }),
  ];
  writeFileSync(transcript, records.join('\n') + '\n');
  const sample = { kind: 'planner', stepIndex: 9, usedTokens: 50, model: 'example' };
  assert.deepEqual(readTranscript(transcript, 6), { ...sample, checkpointIndex: 7 });
  assert.deepEqual(readTranscript(transcript, 9), sample);
  assert.deepEqual(readTranscript(transcript, 8), sample);

  writeFileSync(transcript, [records[0], '{"type":"CHECKPOINT","step_index":7}', '{}'].join('\n'));
  assert.deepEqual(readTranscript(transcript, 6), { kind: 'checkpoint', checkpointIndex: 7 });
});

test('returns null for absent, empty, or unusable transcripts', t => {
  const transcript = join(fixture(t), 'transcript.jsonl');
  assert.equal(readTranscript(), null);
  assert.equal(readTranscript(transcript), null);
  writeFileSync(transcript, '');
  assert.equal(readTranscript(transcript), null);
  writeFileSync(transcript, 'null\nnot json\n{"type":"USER_INPUT"}\n');
  assert.equal(readTranscript(transcript), null);
});

function writeLedger(dir, rows, steps) {
  const path = join(dir, 'trajectory_store.sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE conversations (
        cascade_id TEXT PRIMARY KEY, lower_id TEXT NOT NULL UNIQUE, updated_at_ms INTEGER, meta_json TEXT
      )
    `);
    const insert = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?)');
    for (const [id, updatedAt, limits] of rows) {
      const meta = typeof limits === 'string' ? limits : JSON.stringify({ _stepFlags: { modelLimits: limits } });
      insert.run(id, id.toLowerCase(), updatedAt, meta);
    }
    if (steps) {
      db.exec(`
        CREATE TABLE steps (
          cascade_id TEXT NOT NULL, pos INTEGER NOT NULL, accounting_json TEXT NOT NULL, detail_json TEXT,
          PRIMARY KEY (cascade_id, pos)
        )
      `);
      const insertStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)');
      for (const [id, pos, accounting, detail] of steps) {
        insertStep.run(id, pos, JSON.stringify(accounting), detail ? JSON.stringify(detail) : null);
      }
    }
  } finally {
    db.close();
  }
  return path;
}

test('resolves model limit precedence across config, settings, immutable ledger, and defaults', sqliteTest, t => {
  const dir = fixture(t);
  const settingsPath = join(dir, 'settings.json');
  const ledgerPath = writeLedger(dir, [
    ['source', 10, [['MODEL:example', 150, 1]]],
    ['recent', 30, [['example', 250, 2], ['irrelevant', 999, 99]]],
    ['reported-later', 20, [['example', 350, 3]]],
  ]);
  const ledgerBytes = readFileSync(ledgerPath);
  const config = { ...DEFAULT_CONFIG, defaultContextLimit: 500, modelLimitOverrides: { 'MODEL:Example': 100 } };
  const resolve = (cfg = config, model = ' example ', id = 'SOURCE') => resolveLimit(cfg, model, id, dir);
  const noOverride = { ...config, modelLimitOverrides: {} };
  const set = settings => writeFileSync(settingsPath, '\uFEFF' + JSON.stringify(settings));
  set({
    modelLimitOverrides: { example: 200 },
    contextWindowRiskAccepted: true,
    modelContextWindows: { 'MODEL:example': '300' },
  });
  assert.deepEqual(resolve(), { limitTokens: 100, limitSource: 'config' });
  assert.deepEqual(resolve(noOverride), { limitTokens: 200, limitSource: 'usage-monitor-settings' });
  set({ contextWindowRiskAccepted: true, modelContextWindows: { 'MODEL:example': '300' } });
  assert.deepEqual(resolve(noOverride), { limitTokens: 300, limitSource: 'usage-monitor-settings' });

  for (const settings of [
    { contextWindowRiskAccepted: false, modelContextWindows: { example: '300' } },
    { contextWindowRiskAccepted: true, contextWindowMainEnabled: false, modelContextWindows: { example: '300' } },
    { contextWindowRiskAccepted: true, modelContextWindows: { example: 'auto' } },
  ]) {
    set(settings);
    assert.deepEqual(resolve(noOverride), { limitTokens: 150, limitSource: 'usage-monitor-ledger' });
  }
  writeFileSync(settingsPath, '{malformed');
  assert.deepEqual(resolve(noOverride, 'example', 'missing'), { limitTokens: 350, limitSource: 'usage-monitor-ledger' });
  assert.deepEqual(resolve(noOverride, 'missing', 'missing'), { limitTokens: 500, limitSource: 'default' });
  assert.deepEqual(resolve(noOverride, ''), { limitTokens: 500, limitSource: 'default' });
  assert.deepEqual(readFileSync(ledgerPath), ledgerBytes);
  assert.deepEqual(readdirSync(dir).sort(), ['settings.json', 'trajectory_store.sqlite']);
});

test('skips malformed ledger metadata while looking for a usable model limit', sqliteTest, t => {
  const dir = fixture(t);
  writeLedger(dir, [
    ['source', 40, '{broken'],
    ['invalid-flags', 30, '{"_stepFlags":{"modelLimits":{}}}'],
    ['invalid-entry', 20, [null, ['example', 300, 2]]],
    ['valid', 10, [['example', 200, 1]]],
  ]);
  assert.deepEqual(resolveLimit(DEFAULT_CONFIG, 'example', 'SOURCE', dir), {
    limitTokens: 300, limitSource: 'usage-monitor-ledger',
  });
});

const neon = 'gemini-4-neon-high';
const neonKey = 'MODEL_PLACEHOLDER_M532';
const neonLimit = { limitTokens: 512000, limitSource: 'usage-monitor-ledger' };

test('current conversation uses the latest valid internal model limit when steps are absent', sqliteTest, t => {
  const dir = fixture(t);
  writeLedger(dir, [
    ['Current', 40, [['other', 256000, 10], [neonKey, 512000, 20], ['old', 256000, 15], ['bad', 0, 30]]],
    ['old', 30, [[neon, 256000, 25]]],
  ]);
  assert.deepEqual(resolveLimit(DEFAULT_CONFIG, neon, 'CURRENT', dir), neonLimit);
});

test('current conversation prefers exact metadata, then latest step capacity over unmatched metadata', sqliteTest, t => {
  const dir = fixture(t);
  writeLedger(dir, [
    ['CURRENT', 30, [[neonKey, 256000, 20]]],
    ['exact', 20, [[neon, 512000, 15]]],
  ], [
    ['CURRENT', 1, [1, 15, 0, neonKey, 'gemini-4-neon'], { maxContextBudgetTokens: 256000 }],
    ['CURRENT', 2, [2, 20, 0, neonKey, 'gemini-4-neon'], {
      maxContextBudgetTokens: 512000, reportedContextLimitTokens: 256000,
    }],
    ['exact', 1, [1, 15, 0, neonKey, 'gemini-4-neon'], { maxContextBudgetTokens: 256000 }],
  ]);
  assert.deepEqual(resolveLimit(DEFAULT_CONFIG, neon, 'current', dir), neonLimit);
  assert.deepEqual(resolveLimit(DEFAULT_CONFIG, neon, 'exact', dir), neonLimit);

  const transcriptPath = join(dir, 'transcript.jsonl');
  const dataDir = join(dir, 'handoff-data');
  const input = { hookEventName: 'PostInvocation', conversationId: 'current', transcriptPath };
  writeFileSync(transcriptPath, planner(1, { model: neon, input_tokens: 256000 }));
  assert.deepEqual(runHook(input, { dataDir, usageData: dir }), {});
  writeFileSync(transcriptPath, planner(2, { model: neon, input_tokens: 435200 }));
  assert.match(runHook(input, { dataDir, usageData: dir }).injectSteps[0].systemMessage.systemMessage, /85\.0%/);
});

test('recent steps align a response model with the step capacity or the corresponding internal model limit', sqliteTest, t => {
  const dir = fixture(t);
  writeLedger(dir, [
    ['unrelated', 50, [['other', 256000, 50]]],
    ['recent', 40, [[neonKey, 512000, 30], ['other', 256000, 40]]],
    ['empty-current', 30, '{broken'],
  ], [
    ['unrelated', 1, [1, 50, 0, 'other', 'gemini-4-neon-preview'], { maxContextBudgetTokens: 256000 }],
    ['recent', 4, [4, 35, 0, neonKey, 'gemini-4-neon'], null],
    ['recent', 3, [3, 32, 0, 'other', 'gemini-4-pro'], { reportedContextLimitTokens: 512000 }],
  ]);
  assert.deepEqual(resolveLimit(DEFAULT_CONFIG, neon, 'missing', dir), neonLimit);
  assert.deepEqual(resolveLimit(DEFAULT_CONFIG, 'gemini-4-neon-extra-high', 'empty-current', dir), neonLimit);
  assert.deepEqual(resolveLimit(DEFAULT_CONFIG, 'gemini-4-pro-max', 'missing', dir), neonLimit);
});

test('recent exact model metadata takes precedence over a recent step alias', sqliteTest, t => {
  const dir = fixture(t);
  writeLedger(dir, [
    ['other', 20, []],
    ['exact', 10, [[neon, 512000, 10]]],
  ], [
    ['other', 1, [1, 20, 0, neonKey, 'gemini-4-neon'], { reportedContextLimitTokens: 256000 }],
  ]);
  assert.deepEqual(resolveLimit(DEFAULT_CONFIG, neon, 'missing', dir), neonLimit);
});

test('discovers live Usage Monitor directories in order and honors an explicit directory', t => {
  const dir = fixture(t);
  const sidecarRoot = join(dir, 'antigravity', 'sidecar_data');
  const bundled = join(sidecarRoot, 'custom-kit', 'panel', 'data');
  const legacy = join(sidecarRoot, 'usage-monitor', 'panel', 'data');
  const leased = join(dir, 'leased');
  const pluginData = join(dir, 'plugin-data');
  const leaseFile = join(dir, 'lease.json');
  const env = {
    ANTIGRAVITY_GEMINI_DIR: dir,
    ANTIGRAVITY_LS_ADDRESS: '',
    USAGE_MONITOR_BRIDGE_LEASE_FILE: leaseFile,
    PLUGIN_ROOT: join(dir, 'custom-kit'),
    PLUGIN_DATA: pluginData,
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  writeFileSync(leaseFile, JSON.stringify({ sidecarDataDir: leased }));
  const paths = [leased, bundled, legacy, pluginData].map((candidate, i) => {
    mkdirSync(candidate, { recursive: true });
    const path = join(candidate, 'settings.json');
    writeFileSync(path, JSON.stringify({ modelLimitOverrides: { [neon]: 100 * (i + 1) } }));
    return path;
  });
  assert.equal(resolveLimit(DEFAULT_CONFIG, neon, 'source', legacy).limitTokens, 300);
  for (const [i, path] of paths.entries()) {
    assert.deepEqual(resolveLimit(DEFAULT_CONFIG, neon, 'source'), {
      limitTokens: 100 * (i + 1), limitSource: 'usage-monitor-settings',
    });
    unlinkSync(path);
  }
  assert.equal(resolveLimit(DEFAULT_CONFIG, neon, 'source').limitSource, 'default');
});

test('falls back to defaults for missing or unusable Usage Monitor databases', t => {
  const dir = fixture(t);
  const expected = { limitTokens: DEFAULT_CONFIG.defaultContextLimit, limitSource: 'default' };
  assert.deepEqual(resolveLimit(DEFAULT_CONFIG, 'example', 'source', dir), expected);
  assert.deepEqual(readdirSync(dir), []);
  writeFileSync(join(dir, 'trajectory_store.sqlite'), 'not a database');
  assert.deepEqual(resolveLimit(DEFAULT_CONFIG, 'example', 'source', dir), expected);
});
