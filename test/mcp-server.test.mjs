import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, globalAgent } from 'node:http';
import { runRelay } from '../scripts/relay-cli.mjs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG, handoffPath, lineage, readJson, statePath, updateConfig, writeJson } from '../src/config.mjs';

const testDir = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(testDir, '..');
const mcpScript = join(pluginRoot, 'src', 'mcp-server.mjs');
const relayScript = join(pluginRoot, 'scripts', 'relay-cli.mjs');
const service = '/product.v1.ConversationService/';
const sourceId = 'source';
const continuationId = 'continuation';
const original = { id: sourceId, projectId: 'source-project', title: 'Original task', archived: false };
const summary = '# Handoff\n\nFinish the pending work.';
const csrfToken = 'fixture-csrf-token';

function fixture(t) {
  const dataDir = mkdtempSync(join(testDir, '.mcp-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, env: { PLUGIN_DATA: dataDir, PLUGIN_ROOT: pluginRoot } };
}

async function runNode(args, env, input = '', exitCode = 0) {
  const { error, stdout, stderr } = await new Promise(resolve => {
    const child = execFile(process.execPath, args, {
      cwd: pluginRoot, env, encoding: 'utf8', timeout: 15000, windowsHide: true,
    }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
    child.stdin.end(input);
  });
  if (exitCode === 0) assert.ifError(error);
  else assert.equal(error?.code, exitCode, error?.message);
  assert.equal(stderr, '');
  return stdout;
}

function rpc(id, method, params) {
  return { jsonrpc: '2.0', id, method, params };
}

async function ndjson(env, ...messages) {
  const input = messages.map(message => JSON.stringify(message) + '\n').join('');
  const output = await runNode([mcpScript], env, input);
  assert.ok(output.endsWith('\n'), 'NDJSON responses end in a newline');
  return output.slice(0, -1).split('\n').map(line => JSON.parse(line));
}

async function callTool(env, name, args = {}) {
  const [response, ...extra] = await ndjson(env, rpc(1, 'tools/call', { name, arguments: args }));
  assert.deepEqual(extra, []);
  assert.equal(response.jsonrpc, '2.0');
  assert.equal(response.id, 1);
  const { result } = response;
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  return { payload: JSON.parse(result.content[0].text), isError: result.isError ?? false };
}

async function mockConversationService(t, respond) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      path: req.url, method: req.method, csrfToken: req.headers['x-antigravity-csrf-token'],
      body: Buffer.concat(chunks).toString('utf8'),
    });
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Connection', 'close');
    if (respond?.(req.url.slice(service.length), res)) return;
    if (req.url === service + 'GetConversation') {
      res.end(JSON.stringify({ conversation: original }));
    } else if (req.url === service + 'CreateConversation') {
      res.end(JSON.stringify({ conversation: { id: continuationId } }));
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }));
  return {
    requests,
    env: {
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${server.address().port}`,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
      ANTIGRAVITY_CONVERSATION_ID: sourceId,
      ANTIGRAVITY_PROJECT_ID: 'shell-project',
    },
  };
}

function assertContinuationRequests(requests, title) {
  assert.deepEqual(requests.map(({ path, method, csrfToken }) => ({ path, method, csrfToken })), [
    { path: service + 'GetConversation', method: 'POST', csrfToken },
    { path: service + 'CreateConversation', method: 'POST', csrfToken },
  ]);
  assert.deepEqual(JSON.parse(requests[0].body), { conversationId: sourceId });
  const { prompt, ...fields } = JSON.parse(requests[1].body);
  assert.deepEqual(fields, {
    projectId: original.projectId, title, tags: ['context-handoff'], model: 'example',
  });
  assert.equal(prompt.length, 1);
  assert.ok(prompt[0].text.endsWith(`\n\n${summary}\n`));
}

test('NDJSON initializes the MCP server and lists its tools without replying to notifications', async t => {
  const { env } = fixture(t);
  const responses = await ndjson(env,
    rpc(1, 'initialize', { protocolVersion: '2025-11-25' }),
    rpc(undefined, 'notifications/initialized'),
    rpc(2, 'tools/list'));
  assert.equal(responses.length, 2);
  const [initialized, listed] = responses;
  assert.deepEqual(initialized, {
    jsonrpc: '2.0', id: 1, result: {
      protocolVersion: '2025-11-25', capabilities: { tools: {} },
      serverInfo: { name: 'context-handoff', version: '2.0.0' },
    },
  });
  assert.equal(listed.jsonrpc, '2.0');
  assert.equal(listed.id, 2);
  const tools = listed.result.tools;
  assert.deepEqual(tools.map(tool => tool.name), [
    'handoff_status', 'handoff_configure', 'handoff_create_continuation',
  ]);
  assert.deepEqual(tools.find(tool => tool.name === 'handoff_create_continuation').inputSchema.required,
    ['conversationId', 'summary']);
});

test('Content-Length stdio uses UTF-8 byte counts and returns a framed response', async t => {
  const { env } = fixture(t);
  const id = '初始化';
  const request = JSON.stringify(rpc(id, 'initialize', { protocolVersion: '2025-06-18' }));
  const output = await runNode([mcpScript], env, `Content-Length: ${Buffer.byteLength(request)}\r\n\r\n${request}`);
  const separator = output.indexOf('\r\n\r\n');
  assert.ok(separator >= 0, 'response separates header and body with CRLF');
  const body = output.slice(separator + 4);
  assert.equal(output.slice(0, separator), `Content-Length: ${Buffer.byteLength(body)}`);
  const response = JSON.parse(body);
  assert.equal(response.jsonrpc, '2.0');
  assert.equal(response.id, id);
  assert.equal(response.result.protocolVersion, '2025-06-18');
});

test('handoff_configure persists valid changes and handoff_status reports configuration and hook state', async t => {
  const { dataDir, env } = fixture(t);
  assert.deepEqual(await callTool(env, 'handoff_status'), {
    isError: false, payload: { config: DEFAULT_CONFIG, conversation: null },
  });
  const patch = { mode: 'confirm', thresholdPct: 90, warnPct: 80, modelLimitOverrides: { example: 100 } };
  const config = { ...DEFAULT_CONFIG, ...patch };
  assert.deepEqual(await callTool(env, 'handoff_configure', patch), { isError: false, payload: { config } });
  const invalid = await callTool(env, 'handoff_configure', { warnPct: 90 });
  assert.equal(invalid.isError, true);
  assert.match(invalid.payload.error, /warnPct.*below thresholdPct/);
  const observation = {
    usedTokens: 92, limitTokens: 100, limitSource: 'config', usagePct: 92, requestedMode: 'confirm',
  };
  writeJson(statePath(dataDir, sourceId), observation);
  assert.deepEqual(await callTool(env, 'handoff_status', { conversationId: sourceId }), {
    isError: false,
    payload: { config, conversation: { id: sourceId, depth: 0, handoffStatus: null, ...observation } },
  });
});

test('confirm mode requires approval and creates a distinct continuation without mutating the source', async t => {
  const { dataDir, env } = fixture(t);
  const mock = await mockConversationService(t);
  const mcpEnv = { ...env, ...mock.env };
  updateConfig(dataDir, { mode: 'confirm' });
  const sourceState = statePath(dataDir, sourceId);
  writeJson(sourceState, { requestedMode: 'confirm', usagePct: 95, modelName: 'example' });
  const sourceBytes = readFileSync(sourceState);
  const metadata = handoffPath(dataDir, sourceId);
  const archive = metadata.replace(/\.json$/, '.md');
  const args = { conversationId: sourceId, summary, title: 'Continue the original task' };
  const name = 'handoff_create_continuation';

  const denied = await callTool(mcpEnv, name, { ...args, confirmed: false });
  assert.equal(denied.isError, true);
  assert.match(denied.payload.error, /Ask the user to confirm/);
  assert.deepEqual(mock.requests, []);
  assert.equal(existsSync(archive), false);
  assert.equal(existsSync(metadata), false);

  const completed = {
    isError: false,
    payload: { conversationId: continuationId, projectId: original.projectId, depth: 1, archivePath: archive },
  };
  assert.deepEqual(await callTool(mcpEnv, name, { ...args, confirmed: true }), completed);
  assert.deepEqual(await callTool(mcpEnv, name, { ...args, confirmed: true }), completed);
  assertContinuationRequests(mock.requests, args.title);
  assert.equal(readFileSync(archive, 'utf8'), summary + '\n');
  assert.equal(readJson(metadata, null).status, 'completed');
  assert.deepEqual(lineage(dataDir), { [continuationId]: { parentId: sourceId, depth: 1 } });
  assert.deepEqual(readFileSync(sourceState), sourceBytes);
});

test('the MCP fallback saves a pending handoff that relay-cli completes from the original agent shell', async t => {
  const { dataDir, env } = fixture(t);
  const mock = await mockConversationService(t);
  const sourceState = statePath(dataDir, sourceId);
  writeJson(sourceState, { requestedMode: 'auto', usagePct: 95, modelName: 'example' });
  const sourceBytes = readFileSync(sourceState);
  const metadata = handoffPath(dataDir, sourceId);
  const archive = metadata.replace(/\.json$/, '.md');
  const title = 'Resume from the archive';
  const fallback = await callTool(env, 'handoff_create_continuation', { conversationId: sourceId, summary, title });
  assert.equal(fallback.isError, false);
  assert.equal(fallback.payload.needsCliFallback, true);
  assert.equal(fallback.payload.archivePath, archive);
  assert.deepEqual(fallback.payload.cliArgs, [relayScript, '--archive', archive]);
  assert.equal(readFileSync(archive, 'utf8'), summary + '\n');
  assert.equal(readJson(metadata, null).status, 'pending');
  assert.deepEqual(mock.requests, []);

  const wrongShell = await runNode(fallback.payload.cliArgs, {
    ...mock.env, ANTIGRAVITY_CONVERSATION_ID: 'another-conversation',
  }, '', 1);
  assert.match(JSON.parse(wrongShell).error, /archive does not belong/);
  assert.equal(readJson(metadata, null).status, 'pending');
  assert.deepEqual(mock.requests, []);

  const output = await runNode(fallback.payload.cliArgs, mock.env);
  assert.deepEqual(JSON.parse(output), {
    conversationId: continuationId, projectId: original.projectId, depth: 1, archivePath: archive,
  });
  assertContinuationRequests(mock.requests, title);
  assert.equal(readJson(metadata, null).status, 'completed');
  assert.deepEqual(lineage(dataDir), { [continuationId]: { parentId: sourceId, depth: 1 } });
  assert.deepEqual(readFileSync(sourceState), sourceBytes);
});

function active(t) {
  const { dataDir, env } = fixture(t);
  writeJson(statePath(dataDir, sourceId), { requestedMode: 'auto', usagePct: 95, modelName: 'example' });
  const metadata = handoffPath(dataDir, sourceId);
  return { dataDir, env, metadata, record: () => readJson(metadata, null) };
}

test('transport errors preserve safe codes, redact credentials and distinguish uncertain outcomes', async t => {
  const connect = globalAgent.createConnection;
  t.after(() => { globalAgent.createConnection = connect; });
  for (const code of ['EACCES', 'EPERM', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNRESET', 'AbortError', 'TimeoutError', 'blocked']) {
    const f = active(t);
    const message = code === 'blocked' ? 'not allowed for HTTP' : 'connection failed';
    globalAgent.createConnection = (_, callback) => {
      const error = new Error(message + '\n' + csrfToken);
      if (code.endsWith('Error')) error.name = code;
      else error.code = code;
      process.nextTick(callback, error);
    };
    const env = { ...f.env, ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1', ANTIGRAVITY_CSRF_TOKEN: csrfToken,
      ANTIGRAVITY_CONVERSATION_ID: sourceId, ANTIGRAVITY_PROJECT_ID: original.projectId };
    const rejected = !['ECONNRESET', 'AbortError', 'TimeoutError'].includes(code);
    await assert.rejects(runRelay(['--stdin'], env, summary), error => {
      assert.equal(error.code, code);
      assert.equal(error.rejected, rejected);
      assert.ok(error.message.includes(message) && error.message.includes(code));
      assert.doesNotMatch(error.stack, new RegExp(csrfToken));
      assert.doesNotMatch(error.message, /[\r\n]/);
      if (['EACCES', 'EPERM', 'ECONNREFUSED', 'blocked'].includes(code)) assert.match(error.message, /沙箱外.*handoff_create_continuation/);
      return true;
    });
    assert.equal(f.record().status, rejected ? 'pending' : 'creating');
    assert.equal(Boolean(f.record().creatingAt), !rejected);
  }
});

test('HTTP rejection retains status, bounded redacted detail and sandbox guidance', async t => {
  const f = active(t);
  const mock = await mockConversationService(t, (method, res) => {
    if (method !== 'CreateConversation') return;
    res.statusCode = 403;
    return res.end('not allowed for HTTP\r\n' + csrfToken + 'x'.repeat(500));
  });
  await assert.rejects(runRelay(['--stdin'], { ...f.env, ...mock.env }, summary), error => {
    assert.equal(error.httpStatus, 403);
    assert.equal(error.rejected, true);
    assert.match(error.message, /HTTP 403.*not allowed for HTTP.*沙箱外.*handoff_create_continuation/);
    assert.doesNotMatch(error.message, /fixture-csrf-token|[\r\n]|x{200}/);
    return true;
  });
  assert.equal(f.record().status, 'pending');
  assert.equal(f.record().creatingAt, undefined);
});

test('unknown creation checks project, title, tag, source and time before committing lineage', async t => {
  const f = active(t);
  let list;
  const mock = await mockConversationService(t, (method, res) => {
    if (method === 'ListConversations') return res.end(JSON.stringify(list));
    if (method === 'CreateConversation') {
      res.statusCode = 503;
      return res.end('sandbox ' + csrfToken);
    }
  });
  const env = { ...f.env, ...mock.env };
  const retry = (params = env) => runRelay(['--stdin'], params, summary);
  await assert.rejects(retry(), /HTTP 503.*sandbox.*沙箱外/);
  const record = f.record();
  assert.equal(record.status, 'creating');
  assert.equal(record.creatingTitle, original.title + '（续接）');
  assert.equal(record.creatingProjectId, original.projectId);
  const start = Date.parse(record.creatingAt);
  assert.ok(Number.isFinite(start));
  list = { items: {} };
  for (const params of [{ ...env, ANTIGRAVITY_LS_ADDRESS: '' }, env]) {
    await assert.rejects(retry(params), error => {
      assert.match(error.message, /could not be verified automatically.*Retry.*existing continuation/);
      assert.ok(error.message.includes(record.creatingAt) && error.message.includes(f.metadata.replace(/json$/, 'md')));
      return true;
    });
    assert.deepEqual(f.record(), record);
  }
  const candidate = { tags: ['context-handoff'], projectId: original.projectId, title: record.creatingTitle };
  list = { items: [
    { ...candidate, id: sourceId }, { ...candidate, id: 'other', projectId: 'wrong' },
    { ...candidate, id: 'untagged', tags: [] }, { ...candidate, id: 'wrong', title: 'different' },
    { ...candidate, id: 'old', createTime: new Date(start - 60001).toISOString() },
    { ...candidate, id: continuationId, createdAt: new Date(start - 60000).toISOString() },
  ] };
  assert.equal((await retry()).conversationId, continuationId);
  assert.equal(f.record().status, 'completed');
  assert.deepEqual(lineage(f.dataDir)[continuationId], { parentId: sourceId, depth: 1 });
  assert.deepEqual(mock.requests.slice(2).map(r => [r.path, JSON.parse(r.body)]),
    Array(2).fill([service + 'ListConversations', { projectId: original.projectId }]));
});

test('failed listing keeps creating, valid empty listing retries from archive once', async t => {
  const f = active(t);
  const pending = await runRelay(['--stdin'], { ...f.env, ANTIGRAVITY_CONVERSATION_ID: sourceId }, summary);
  writeJson(f.metadata, { ...f.record(), status: 'creating', creatingTitle: 'legacy' });
  let available = false;
  const mock = await mockConversationService(t, (method, res) => {
    if (method !== 'ListConversations') return;
    res.statusCode = available ? 200 : 403;
    return res.end('{"conversations":[]}');
  });
  const retry = () => runRelay(['--archive', pending.archivePath], mock.env);
  await assert.rejects(retry(), /existing continuation.*HTTP 403/);
  assert.equal(f.record().status, 'creating');
  available = true;
  assert.equal((await retry()).conversationId, continuationId);
  assert.equal(f.record().creatingTitle, undefined);
  assert.deepEqual(JSON.parse(mock.requests[0].body), {});
  assertContinuationRequests(mock.requests.slice(2), original.title + '（续接）');
});

test('standalone file relay enforces shell ownership and confirmation, honors explicit data directory', async t => {
  const f = active(t);
  const mock = await mockConversationService(t);
  const file = join(f.dataDir, 'handoff summary.md');
  writeFileSync(file, summary);
  updateConfig(f.dataDir, { mode: 'confirm' });
  writeJson(statePath(f.dataDir, sourceId), { requestedMode: 'confirm', usagePct: 95, modelName: 'example' });
  const args = ['--summary-file', file, '--data-dir', f.dataDir, '--title', '续接'];
  await assert.rejects(runRelay([...args, '--conversation-id', 'wrong'], mock.env), /does not belong/);
  await assert.rejects(runRelay(args, mock.env), /Ask the user to confirm/);
  const env = { ...mock.env, PLUGIN_DATA: join(f.dataDir, 'unused') };
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  const output = await runNode([relayScript, ...args, '--conversation-id', sourceId, '--confirmed'], env);
  assert.equal(JSON.parse(output).conversationId, continuationId);
  assertContinuationRequests(mock.requests, '续接');
});

test('standalone relay rejects credentials before archiving and redacts file errors', async t => {
  const f = active(t);
  const env = { ...f.env, ANTIGRAVITY_CONVERSATION_ID: sourceId, ANTIGRAVITY_CSRF_TOKEN: csrfToken };
  const output = await runNode([relayScript, '--stdin'], env, summary + csrfToken, 1);
  assert.match(output, /Remove the language server credential/);
  assert.ok(!output.includes(csrfToken));
  assert.equal(f.record(), null);
  assert.equal(existsSync(f.metadata.replace(/json$/, 'md')), false);
  const missing = await runNode([relayScript, '--summary-file', join(f.dataDir, csrfToken)], env, '', 1);
  assert.ok(!missing.includes(csrfToken));
});

test('standalone stdin reads UTF-8 and discovers plugin data by manifest name', async t => {
  const { dataDir } = fixture(t);
  const mock = await mockConversationService(t);
  const root = join(dataDir, 'plugin');
  writeJson(join(root, 'plugin.json'), { name: 'test-plugin' });
  const discovered = join(dataDir, '.gemini', 'antigravity', 'plugin_data', 'test-plugin');
  const env = { ...mock.env, HOME: dataDir, USERPROFILE: dataDir, PLUGIN_ROOT: root };
  for (const [dir, flags] of [[discovered, ['--stdin']], [join(root, '.data'), ['--summary-file', '-']]]) {
    writeJson(statePath(dir, sourceId), { requestedMode: 'auto', usagePct: 95 });
    const input = '# 继续任务';
    const output = await runNode([relayScript, ...flags], env, input);
    const result = JSON.parse(output);
    assert.equal(result.conversationId, continuationId);
    assert.equal(result.archivePath, handoffPath(dir, sourceId).replace(/json$/, 'md'));
    assert.equal(readFileSync(result.archivePath, 'utf8'), input + '\n');
  }
});
