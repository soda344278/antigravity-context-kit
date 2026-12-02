import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_CONFIG = Object.freeze({
  thresholdPct: 85,
  warnPct: 75,
  mode: 'auto',
  maxChainDepth: 3,
  keepOldConversationUnchanged: true,
  defaultContextLimit: 256000,
  modelLimitOverrides: Object.freeze({}),
});

export function dataDirectory(env = process.env) {
  return resolve(env.PLUGIN_DATA || join(dirname(fileURLToPath(import.meta.url)), '..', '.data'));
}

export function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    try {
      unlinkSync(temporary);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

// A failed acquisition leaves the current owner's lock alone.
export function acquireLock(path) {
  mkdirSync(dirname(path), { recursive: true });
  try {
    mkdirSync(path);
  } catch (error) {
    if (error.code === 'EEXIST') return null;
    throw error;
  }
  return () => rmdirSync(path);
}

function validate(config) {
  const { thresholdPct, warnPct, maxChainDepth, defaultContextLimit, modelLimitOverrides } = config;
  if (!Number.isInteger(thresholdPct) || thresholdPct < 50 || thresholdPct > 98) {
    throw new Error('thresholdPct must be an integer from 50 to 98.');
  }
  if (!Number.isInteger(warnPct) || warnPct < 30 || warnPct > 95 || warnPct >= thresholdPct) {
    throw new Error('warnPct must be an integer from 30 to 95 and below thresholdPct.');
  }
  if (!['auto', 'confirm', 'off'].includes(config.mode)) throw new Error('Invalid mode.');
  if (!Number.isSafeInteger(maxChainDepth) || maxChainDepth < 0) throw new Error('Invalid maxChainDepth.');
  if (config.keepOldConversationUnchanged !== true) {
    throw new Error('keepOldConversationUnchanged must be true.');
  }
  if (!positiveInteger(defaultContextLimit)) throw new Error('Invalid defaultContextLimit.');
  if (!modelLimitOverrides || typeof modelLimitOverrides !== 'object' ||
      Array.isArray(modelLimitOverrides) || !Object.values(modelLimitOverrides).every(positiveInteger)) {
    throw new Error('modelLimitOverrides must map model names to positive integer limits.');
  }
  return config;
}

export function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function mergeConfig(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Expected a config object.');
  for (const key of Object.keys(patch)) {
    if (!Object.hasOwn(DEFAULT_CONFIG, key)) throw new Error(`Unknown config field: ${key}`);
  }
  return validate({ ...base, ...patch });
}

export function loadConfig(dataDir) {
  return mergeConfig(DEFAULT_CONFIG, readJson(join(dataDir, 'config.json'), {}));
}

export function updateConfig(dataDir, patch) {
  const release = acquireLock(join(dataDir, 'config.lock'));
  if (!release) throw new Error('Another process is updating the configuration. Retry shortly.');
  try {
    const config = mergeConfig(loadConfig(dataDir), patch);
    writeJson(join(dataDir, 'config.json'), config);
    return config;
  } finally {
    release();
  }
}

export function conversationKey(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(id)) {
    throw new Error('Invalid or missing conversation ID.');
  }
  // Hex preserves distinct IDs on case-insensitive filesystems and avoids reserved device names.
  return Buffer.from(id).toString('hex');
}

export function statePath(dataDir, id) {
  return join(dataDir, 'state', `${conversationKey(id)}.json`);
}

export function handoffPath(dataDir, id) {
  return join(dataDir, 'handoffs', `${conversationKey(id)}.json`);
}

export function lineage(dataDir) {
  return readJson(join(dataDir, 'lineage.json'), {});
}

export function chainDepth(dataDir, id) {
  const entries = lineage(dataDir);
  return Object.hasOwn(entries, id) ? entries[id].depth : 0;
}
