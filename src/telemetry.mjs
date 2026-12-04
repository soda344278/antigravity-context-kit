import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { positiveInteger, readJson } from './config.mjs';

const CHECKPOINT_TYPES = new Set(['CHECKPOINT', 'CORTEX_STEP_TYPE_CHECKPOINT']);
const COUNTERS = ['input_tokens', 'cache_read_tokens', 'output_tokens', 'response_tokens'];
const CHUNK_SIZE = 32 * 1024;
const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function leasedUsageData(geminiBase) {
  if (process.env.ANTIGRAVITY_LS_ADDRESS?.trim() === 'test.invalid') return undefined;
  const explicitLease = process.env.USAGE_MONITOR_BRIDGE_LEASE_FILE?.trim();
  // Use the same scope normalization and filename as the Usage Monitor bridge.
  const scope = process.platform === 'win32'
    ? geminiBase.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
    : geminiBase.trim().replace(/\/+$/, '') || '/';
  const hash = createHash('sha256').update(scope || 'default').digest('hex').slice(0, 12);
  const path = explicitLease || join(tmpdir(), 'antigravity-usage-monitor-lease-' + hash + '.json');
  try {
    const lease = JSON.parse(readFileSync(path, 'utf8'));
    const candidate = String(lease?.sidecarDataDir || (lease?.role === 'sidecar' ? lease.dataDir : '') || '').trim();
    return candidate && existsSync(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function findUsageData() {
  const geminiBase = process.env.ANTIGRAVITY_GEMINI_DIR?.trim() || join(homedir(), '.gemini');
  const sidecarRoot = join(geminiBase, 'antigravity', 'sidecar_data');
  const candidates = [
    leasedUsageData(geminiBase),
    join(sidecarRoot, basename(process.env.PLUGIN_ROOT || PLUGIN_ROOT), 'panel', 'data'),
    join(sidecarRoot, 'usage-monitor', 'panel', 'data'),
    process.env.PLUGIN_DATA,
  ];
  return candidates.find(dir => dir && (existsSync(join(dir, 'trajectory_store.sqlite')) ||
    existsSync(join(dir, 'settings.json'))));
}

function* reverseLines(fd) {
  const fragments = [];
  for (let end = fstatSync(fd).size; end > 0;) {
    const start = Math.max(0, end - CHUNK_SIZE);
    const chunk = Buffer.allocUnsafe(end - start);
    const bytes = readSync(fd, chunk, 0, chunk.length, start);
    if (bytes !== chunk.length) return;
    let tail = bytes;
    for (let i = bytes - 1; i >= 0; i--) {
      if (chunk[i] !== 10) continue;
      const head = chunk.subarray(i + 1, tail);
      yield fragments.length ? Buffer.concat([head, ...fragments.reverse()]) : head;
      fragments.length = 0;
      tail = i;
    }
    if (tail) fragments.push(chunk.subarray(0, tail));
    end = start;
  }
  if (fragments.length) yield Buffer.concat(fragments.reverse());
}

function tokenCount(value) {
  return typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
}

function activeTokens(record) {
  const [input, cache, output, response] = COUNTERS.map(key => tokenCount(record[key]));
  if (![input, cache, output, response].some(value => Number.isSafeInteger(value) && value >= 0)) return null;
  const tokens = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  return tokens(input) + tokens(cache) + (tokens(output) || tokens(response));
}

export function readTranscript(path, previousStep) {
  if (!path) return null;
  let fd;
  try {
    fd = openSync(path, 'r');
    let planner;
    for (const line of reverseLines(fd)) {
      let record;
      try {
        record = JSON.parse(line.toString('utf8').replace(/^\uFEFF/, ''));
      } catch {
        continue;
      }
      if (!record || typeof record !== 'object') continue;
      const index = record.step_index ?? null;
      if (CHECKPOINT_TYPES.has(record.type)) {
        return { kind: planner ? 'planner' : 'checkpoint', ...planner, checkpointIndex: index };
      }
      if (record.type !== 'PLANNER_RESPONSE') continue;
      planner ??= { kind: 'planner', stepIndex: index, usedTokens: activeTokens(record), model: record.model };
      if (!Number.isInteger(previousStep) || !Number.isInteger(index) || index <= previousStep) return planner;
    }
    return planner ?? null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function modelKey(value) {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/^model:/, '') : '';
}

function modelValue(values, model) {
  if (!values || typeof values !== 'object' || !modelKey(model)) return undefined;
  if (Object.hasOwn(values, model)) return values[model];
  return Object.entries(values).find(([key]) => modelKey(key) === modelKey(model))?.[1];
}

function settingsLimit(path, model) {
  try {
    const settings = readJson(path, {});
    const override = modelValue(settings.modelLimitOverrides, model);
    if (positiveInteger(override)) return override;
    // Usage Monitor stores numeric window choices as strings. Named choices have no token count.
    if (settings.contextWindowRiskAccepted !== true || settings.contextWindowMainEnabled === false) return undefined;
    const value = tokenCount(modelValue(settings.modelContextWindows, model));
    return positiveInteger(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function parseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function readLimits(row) {
  const limits = parseJson(row.meta_json)?._stepFlags?.modelLimits;
  return Array.isArray(limits) ? limits : [];
}

function latestLimit(limits, key) {
  let best;
  for (const entry of limits) {
    if (!Array.isArray(entry) || !modelKey(entry[0]) || !positiveInteger(entry[1])) continue;
    if (key && modelKey(entry[0]) !== key) continue;
    if (!best || (Number(entry[2]) || 0) > (Number(best[2]) || 0)) best = entry;
  }
  return best?.[1];
}

function stepLimit(row) {
  const detail = parseJson(row?.detail_json);
  const budget = tokenCount(detail?.maxContextBudgetTokens);
  if (positiveInteger(budget)) return budget;
  const reported = tokenCount(detail?.reportedContextLimitTokens);
  return positiveInteger(reported) ? reported : undefined;
}

function baseModel(value) {
  return modelKey(value).replace(/-(low|medium|high|xhigh|extra-high|max)$/, '');
}

function ledgerLimit(path, model, conversationId) {
  let db;
  try {
    const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
    if (!DatabaseSync) return undefined;
    const uri = pathToFileURL(resolve(path));
    // Immutable reads cannot create WAL side files. The next hook can see a later checkpointed snapshot.
    uri.search = 'mode=ro&immutable=1';
    db = new DatabaseSync(uri.href, { readOnly: true, timeout: 0 });
    const current = conversationId && db.prepare('SELECT * FROM conversations WHERE lower_id = ?')
      .get(conversationId.toLowerCase());
    const key = modelKey(model);
    if (current) {
      const limits = readLimits(current);
      const exact = latestLimit(limits, key);
      if (exact) return exact;
      try {
        const step = db.prepare('SELECT detail_json FROM steps WHERE cascade_id = ? ORDER BY pos DESC LIMIT 1')
          .get(current.cascade_id ?? conversationId);
        const limit = stepLimit(step);
        if (limit) return limit;
      } catch {
        // Older ledgers may only have conversation metadata.
      }
      const latest = latestLimit(limits);
      if (latest) return latest;
    }
    const recent = db.prepare('SELECT * FROM conversations ORDER BY updated_at_ms DESC LIMIT 64').all();
    const recentLimits = recent.map(readLimits);
    const allLimits = recentLimits.flat();
    const exact = latestLimit(allLimits, key);
    if (exact) return exact;
    const base = baseModel(model);
    if (!base) return undefined;
    try {
      const steps = db.prepare(`
        SELECT accounting_json, detail_json FROM steps WHERE cascade_id = ? ORDER BY pos DESC LIMIT 64
      `);
      for (const [index, row] of recent.entries()) {
        for (const step of steps.all(row.cascade_id ?? row.lower_id)) {
          const accounting = parseJson(step.accounting_json);
          if (!Array.isArray(accounting) || baseModel(accounting[4]) !== base) continue;
          const limit = stepLimit(step);
          if (limit) return limit;
          const mapped = modelKey(accounting[3]);
          if (!mapped) continue;
          const reported = latestLimit(recentLimits[index], mapped) ?? latestLimit(allLimits, mapped);
          if (reported) return reported;
        }
      }
    } catch {
      // Missing step data does not prevent a config fallback.
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    try { db?.close(); } catch { /* A Usage Monitor failure cannot block a hook. */ }
  }
}

export function resolveLimit(config, model, conversationId, usageData) {
  const override = modelValue(config.modelLimitOverrides, model);
  if (positiveInteger(override)) return { limitTokens: override, limitSource: 'config' };
  if (modelKey(model) && (usageData ??= findUsageData())) {
    const settings = settingsLimit(join(usageData, 'settings.json'), model);
    if (positiveInteger(settings)) return { limitTokens: settings, limitSource: 'usage-monitor-settings' };
    const ledger = ledgerLimit(join(usageData, 'trajectory_store.sqlite'), model, conversationId);
    if (positiveInteger(ledger)) return { limitTokens: ledger, limitSource: 'usage-monitor-ledger' };
  }
  return { limitTokens: config.defaultContextLimit, limitSource: 'default' };
}
