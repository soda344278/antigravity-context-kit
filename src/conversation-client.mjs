import { readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acquireLock, chainDepth, conversationKey, handoffPath, lineage, loadConfig, readJson, statePath, writeJson,
} from './config.mjs';

const SERVICE = '/product.v1.ConversationService/';
const MAX_ARCHIVE_BYTES = 128 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const SANDBOX_HINT = ' 如在终端沙箱中被拦截，请请求用户在沙箱外运行命令，或重启 Antigravity 以启用 MCP 工具（handoff_create_continuation）。';
const BLOCKED = /not allowed for HTTP|sandbox|EACCES|EPERM|forbidden/i;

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
  const brief = value => String(value || '').replaceAll(token, '[redacted]')
    .replace(/\s+/g, ' ').trim().replaceAll(token, '[redacted]').slice(0, 200);
  return new Promise((resolve, reject) => {
    const req = request(new URL(SERVICE + method, endpoint), {
      method: 'POST',
      signal: AbortSignal.timeout(method === 'CreateConversation' ? 30000 : 5000),
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': token,
      },
    }, res => {
      const chunks = [];
      let bytes = 0;
      const failed = res.statusCode < 200 || res.statusCode >= 300;
      function httpError(detail) {
        const hint = res.statusCode === 403 || BLOCKED.test(detail) ? SANDBOX_HINT : '';
        const error = new Error(`ConversationService ${method} returned HTTP ${res.statusCode}. ${brief(detail)}${hint}`);
        error.httpStatus = res.statusCode;
        error.rejected = [400, 401, 403, 404, 405, 415, 422, 429].includes(res.statusCode);
        return error;
      }
      res.on('error', () => reject(failed ? httpError('Response interrupted.') : new Error('ConversationService response was interrupted.')));
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > MAX_RESPONSE_BYTES) {
          reject(failed ? httpError('Response exceeded its size limit.') : new Error('ConversationService response exceeded its size limit.'));
          res.destroy();
        } else chunks.push(chunk);
      });
      res.on('end', () => {
        const response = Buffer.concat(chunks).toString('utf8');
        if (failed) return reject(httpError(response));
        try {
          resolve(JSON.parse(response));
        } catch {
          reject(new Error('ConversationService returned invalid JSON.'));
        }
      });
    });
    req.on('error', error => {
      const code = brief(error.code || error.name);
      const message = String(error.message || '');
      const hint = code === 'ECONNREFUSED' || BLOCKED.test(code) || BLOCKED.test(message) ? SANDBOX_HINT : '';
      const safe = new Error(`ConversationService ${method} failed (${code}): ${brief(message)}${hint}`);
      safe.code = code;
      safe.rejected = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EACCES', 'EPERM'].includes(error.code) ||
        /not allowed for HTTP|EACCES|EPERM/i.test(message);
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
  rejectSecret(id, env);
  rejectSecret(text(state.modelName), env);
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

async function recoverCreation(record, id, env, archive, metadataPath) {
  const { creatingAt, creatingTitle, creatingProjectId, ...base } = record;
  let list;
  let detail = '';
  try {
    const ls = lsEndpoint(env);
    if (ls) {
      const result = await call(ls, 'ListConversations', creatingProjectId ? { projectId: creatingProjectId } : {});
      list = result?.conversations || result?.items;
    }
  } catch (error) {
    detail = error.message;
  }
  if (!Array.isArray(list)) {
    throw new Error(`The previous creation outcome${creatingAt ? ' at ' + creatingAt : ''} could not be verified automatically. ` +
      `Retry when ConversationService is reachable. Check the project for an existing continuation. ` +
      `Only if none exists, remove ${metadataPath} and resubmit the summary. Archive: ${archive}. ${detail}`);
  }
  const title = creatingTitle || record.title;
  const start = Date.parse(creatingAt);
  const match = list.find(c => {
    if (!text(c?.id) || text(c.id) === id || !Array.isArray(c.tags) || !c.tags.includes('context-handoff')) return false;
    if (creatingProjectId && c.projectId && c.projectId !== creatingProjectId) return false;
    if (title && c.title && c.title !== title) return false;
    const created = Date.parse(c.createTime || c.createdAt);
    return !Number.isFinite(start) || !Number.isFinite(created) || created >= start - 60000;
  });
  if (!match) return { ...base, status: 'pending' };
  const conversationId = text(match.id);
  const projectId = text(match.projectId) || creatingProjectId || '';
  rejectSecret(conversationId, env);
  rejectSecret(projectId, env);
  conversationKey(conversationId);
  return { ...base, status: 'completed', conversationId, projectId };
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
    if (fromArchive && (!record || record.sourceId !== id)) throw new Error('No matching pending handoff was found.');
    if (record?.status === 'creating') {
      record = await recoverCreation(record, id, env, archive, metadataPath);
      writeJson(metadataPath, record);
      if (record.status === 'completed') return await finish(dataDir, record, archive);
    }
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
    rejectSecret(title, env);
    rejectSecret(projectId, env);
    writeJson(metadataPath, {
      ...record, status: 'creating', creatingAt: new Date().toISOString(), creatingTitle: title, creatingProjectId: projectId,
    });
    let conversationId;
    try {
      const result = await call(ls, 'CreateConversation', body);
      conversationId = text(result?.conversation?.id);
      rejectSecret(conversationId, env);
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
