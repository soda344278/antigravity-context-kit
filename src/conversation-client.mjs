import { readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acquireLock, chainDepth, handoffPath, lineage, loadConfig, readJson, statePath, writeJson,
} from './config.mjs';

const SERVICE = '/product.v1.ConversationService/';
const MAX_ARCHIVE_BYTES = 128 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function lsEndpoint(env) {
  const address = text(env.ANTIGRAVITY_LS_ADDRESS);
  const token = text(env.ANTIGRAVITY_CSRF_TOKEN);
  if (!address || !token) return null;
  let endpoint;
  try {
    endpoint = new URL(address.startsWith('http://') ? address : `http://${address}`);
    if (!endpoint.hostname || endpoint.pathname !== '/' || endpoint.username || endpoint.password ||
        endpoint.search || endpoint.hash || /[\r\n]/.test(token)) throw new Error();
  } catch {
    throw new Error('Invalid ConversationService environment.');
  }
  return { endpoint, token };
}

function call({ endpoint, token }, method, value) {
  const body = JSON.stringify(value);
  return new Promise((resolve, reject) => {
    const req = request(new URL(SERVICE + method, endpoint), {
      method: 'POST',
      signal: AbortSignal.timeout(method === 'GetConversation' ? 2500 : 10000),
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': token,
      },
    }, res => {
      const chunks = [];
      let bytes = 0;
      res.on('error', () => reject(new Error('ConversationService response was interrupted.')));
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > MAX_RESPONSE_BYTES) {
          reject(new Error('ConversationService response exceeded its size limit.'));
          res.destroy();
        } else chunks.push(chunk);
      });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const error = new Error(`ConversationService ${method} returned HTTP ${res.statusCode}.`);
          error.rejected = [400, 401, 403, 404, 405, 415, 422, 429].includes(res.statusCode);
          reject(error);
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error('ConversationService returned invalid JSON.'));
        }
      });
    });
    req.on('error', error => {
      const safe = new Error('ConversationService request failed or timed out.');
      safe.rejected = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(error.code);
      reject(safe);
    });
    req.end(body);
  });
}

export function archivePath(dataDir, id) {
  return handoffPath(dataDir, id).replace(/\.json$/, '.md');
}

function shellPath(path) {
  if (/["$%!\x60\x00-\x1f]/.test(path)) {
    throw new Error('The relay path contains shell expansion characters. Pass the path directly as a Node argument.');
  }
  return process.platform === 'win32' ? path.replaceAll('\\', '/') : path;
}

function fallbackResult(archive, pluginRoot) {
  const script = join(pluginRoot, 'scripts', 'relay-cli.mjs');
  // The agent shell supplies the source ID. The archive path carries the exact MCP data directory.
  const result = { needsCliFallback: true, archivePath: archive, cliArgs: [script, '--archive', archive] };
  try {
    return { ...result, command: `node "${shellPath(script)}" --archive "${shellPath(archive)}"` };
  } catch (error) {
    return { ...result, error: error.message };
  }
}

function saveArchive(path, summary) {
  try {
    writeFileSync(path, summary, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (readFileSync(path, 'utf8') !== summary) throw new Error('A different handoff archive already exists for this conversation.');
  }
}

function rejectSecret(value, env) {
  const token = text(env.ANTIGRAVITY_CSRF_TOKEN);
  if (token && value.includes(token)) throw new Error('Remove the language server credential from the handoff.');
}

function prepareHandoff({ dataDir, id, args, state, metadataPath, archive, env }) {
  const summary = text(args?.summary);
  const title = text(args?.title);
  if (!summary || Buffer.byteLength(summary) > MAX_ARCHIVE_BYTES) {
    throw new Error('Provide a non-empty Markdown summary of at most 128 KiB.');
  }
  if (title.length > 200) throw new Error('The title must be at most 200 characters.');
  rejectSecret(summary, env);
  rejectSecret(title, env);
  saveArchive(archive, summary + '\n');
  const record = { status: 'pending', sourceId: id, model: state.modelName, title, confirmed: args.confirmed === true, depth: chainDepth(dataDir, id) + 1 };
  writeJson(metadataPath, record);
  return record;
}

async function commitLineage(dataDir, record) {
  const lineagePath = join(dataDir, 'lineage.json');
  for (let attempt = 0; attempt < 8; attempt++) {
    const release = acquireLock(join(dataDir, 'lineage.lock'));
    if (release) {
      try {
        const entries = lineage(dataDir);
        const id = record.conversationId;
        if (Object.hasOwn(entries, id) && entries[id].parentId !== record.sourceId) {
          throw new Error('The returned conversation ID already has a different parent.');
        }
        writeJson(lineagePath, { ...entries, [id]: { parentId: record.sourceId, depth: record.depth } });
        return;
      } finally {
        release();
      }
    }
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error('The lineage file is locked. Retry to finish recording the existing continuation.');
}

async function finish(dataDir, record, archive) {
  await commitLineage(dataDir, record);
  return { conversationId: record.conversationId, projectId: record.projectId, depth: record.depth, archivePath: archive };
}

export async function createContinuation({
  dataDir, id, args, fromArchive = false, env = process.env,
  pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..'),
}) {
  const metadataPath = handoffPath(dataDir, id);
  const archive = archivePath(dataDir, id);
  const release = acquireLock(`${metadataPath}.lock`);
  if (!release) throw new Error('A handoff for this conversation is already in progress.');
  try {
    let record = readJson(metadataPath, null);
    if (record?.status === 'completed') return await finish(dataDir, record, archive);
    if (record?.status === 'creating') {
      throw new Error(`The previous creation outcome is unknown. Check the project for an existing continuation. Archive: ${archive}`);
    }
    if (fromArchive && (!record || record.sourceId !== id)) throw new Error('No matching pending handoff was found.');
    const config = loadConfig(dataDir);
    const state = readJson(statePath(dataDir, id), {});
    if (config.mode === 'off') throw new Error('Context Handoff is off.');
    if (chainDepth(dataDir, id) >= config.maxChainDepth) throw new Error('The handoff chain reached its maximum depth.');
    if (!record && (state.requestedMode !== config.mode || !(state.usagePct >= config.thresholdPct))) {
      throw new Error('No handoff request is active for this conversation.');
    }
    if (config.mode === 'confirm' && !(record?.confirmed || args?.confirmed === true)) {
      throw new Error('Ask the user to confirm this handoff before setting confirmed: true.');
    }
    if (!record) record = prepareHandoff({ dataDir, id, args, state, metadataPath, archive, env });
    else if (!record.confirmed && args?.confirmed === true) {
      record = { ...record, confirmed: true };
      writeJson(metadataPath, record);
    }

    const ls = lsEndpoint(env);
    if (!ls) {
      if (fromArchive) throw new Error('The agent shell is missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN.');
      return fallbackResult(archive, pluginRoot);
    }
    const summary = readFileSync(archive, 'utf8');
    if (!summary.trim() || Buffer.byteLength(summary) > MAX_ARCHIVE_BYTES + 1) throw new Error('Invalid handoff archive.');
    rejectSecret(summary, env);
    rejectSecret(record.title, env);
    const original = await call(ls, 'GetConversation', { conversationId: id })
      .then(result => result?.conversation, () => undefined);
    const shellProject = env.ANTIGRAVITY_CONVERSATION_ID === id ? text(env.ANTIGRAVITY_PROJECT_ID) : '';
    const projectId = text(original?.projectId) || shellProject || text(state.projectId);
    if (!projectId) {
      if (!fromArchive) return fallbackResult(archive, pluginRoot);
      throw new Error('The source project ID is unavailable. Run the relay in the original agent shell with ANTIGRAVITY_PROJECT_ID.');
    }
    const title = record.title || (text(original?.title) ? `${text(original.title).slice(0, 160)}（续接）` : '上下文续接');
    const body = {
      projectId, title, tags: ['context-handoff'],
      ...(record.model ? { model: record.model } : {}),
      prompt: [{ text: `Resume the existing task in this project using the handoff below. Verify the current workspace before acting and continue from the next actionable step.\n\n${summary}` }],
    };
    writeJson(metadataPath, { ...record, status: 'creating' });
    let conversationId;
    try {
      const result = await call(ls, 'CreateConversation', body);
      conversationId = text(result?.conversation?.id);
      if (!conversationId || conversationId === id) throw new Error('ConversationService did not return a distinct continuation ID.');
      statePath(dataDir, conversationId);
    } catch (error) {
      if (error.rejected) writeJson(metadataPath, record);
      throw error;
    }
    record = { ...record, status: 'completed', conversationId, projectId };
    writeJson(metadataPath, record);
    return await finish(dataDir, record, archive);
  } finally {
    release();
  }
}
