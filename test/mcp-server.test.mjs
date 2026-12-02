import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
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

async function mockConversationService(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      path: req.url, method: req.method, csrfToken: req.headers['x-antigravity-csrf-token'],
      body: Buffer.concat(chunks).toString('utf8'),
    });
    res.setHeader('Content-Type', 'application/json');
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
      serverInfo: { name: 'context-handoff', version: '1.0.0' },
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
