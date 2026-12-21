import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chainDepth, dataDirectory, handoffPath, loadConfig, readJson, statePath, updateConfig } from './config.mjs';
import { createContinuation } from './conversation-client.mjs';

const VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const MAX_MESSAGE = 1024 * 1024;
const conversationId = { type: 'string', description: 'ID of the source conversation.' };
const tools = [
  {
    name: 'handoff_status',
    description: 'Read Context Handoff settings and the latest hook observation for the source conversation.',
    inputSchema: { type: 'object', properties: { conversationId }, additionalProperties: false },
  },
  {
    name: 'handoff_configure',
    description: 'Apply the requested changes to Context Handoff settings.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: { type: 'string', enum: ['auto', 'confirm', 'off'] },
        thresholdPct: { type: 'integer', minimum: 50, maximum: 98 },
        warnPct: { type: 'integer', minimum: 30, maximum: 95 },
        maxChainDepth: { type: 'integer', minimum: 0 },
        defaultContextLimit: { type: 'integer', minimum: 1 },
        modelLimitOverrides: { type: 'object', additionalProperties: { type: 'integer', minimum: 1 } },
      },
    },
  },
  {
    name: 'handoff_create_continuation',
    description: 'Save a structured Markdown handoff and create a continuation in the source project.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['conversationId', 'summary'],
      properties: {
        conversationId,
        summary: { type: 'string', description: 'Markdown summary without credentials or secrets.' },
        title: { type: 'string', maxLength: 200 },
        confirmed: { type: 'boolean', description: 'Set to true only after the user explicitly approves.' },
      },
    },
  },
];

function toolResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
  };
}

async function callTool(params, { dataDir, env, pluginRoot }) {
  const tool = tools.find(entry => entry.name === params?.name);
  if (!tool) return toolResult({ error: 'Unknown tool.' }, true);
  const args = params.arguments ?? {};
  try {
    if (typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be an object.');
    const schema = tool.inputSchema;
    for (const [key, value] of Object.entries(args)) {
      if (!Object.hasOwn(schema.properties, key)) throw new Error(`Unknown argument: ${key}`);
      const { type } = schema.properties[key];
      const valid = type === 'integer' ? Number.isInteger(value) :
        typeof value === type && value !== null && !Array.isArray(value);
      if (!valid) throw new Error(`Invalid type for ${key}.`);
    }
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(args, key)) throw new Error(`Missing required argument: ${key}`);
    }
    if (tool.name === 'handoff_configure') return toolResult({ config: updateConfig(dataDir, args) });
    const id = args.conversationId ?? env.ANTIGRAVITY_CONVERSATION_ID;
    if (tool.name === 'handoff_create_continuation') {
      return toolResult(await createContinuation({ dataDir, id, args, env, pluginRoot }));
    }
    const config = loadConfig(dataDir);
    if (!id) return toolResult({ config, conversation: null });
    const state = readJson(statePath(dataDir, id), {});
    const record = readJson(handoffPath(dataDir, id), null);
    return toolResult({
      config,
      conversation: {
        id, depth: chainDepth(dataDir, id), handoffStatus: record?.status ?? null,
        usedTokens: state.usedTokens ?? null, limitTokens: state.limitTokens ?? null,
        limitSource: state.limitSource ?? null, usagePct: state.usagePct ?? null,
        requestedMode: state.requestedMode ?? null,
      },
    });
  } catch (error) {
    return toolResult({ error: error.message }, true);
  }
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

async function respond(message, context) {
  if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
      (Object.hasOwn(message, 'id') && !['string', 'number'].includes(typeof message.id) && message.id !== null)) {
    return rpcError(null, -32600, 'Invalid Request');
  }
  if (!Object.hasOwn(message, 'id')) return undefined;
  const { id, method, params } = message;
  let result;
  switch (method) {
    case 'initialize':
      result = {
        protocolVersion: VERSIONS.has(params?.protocolVersion) ? params.protocolVersion : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'context-handoff', version: '2.0.0' },
      };
      break;
    case 'ping':
      result = {};
      break;
    case 'tools/list':
      result = { tools };
      break;
    case 'tools/call':
      result = await callTool(params, context);
      break;
    default:
      return rpcError(id, -32601, 'Method not found');
  }
  return { jsonrpc: '2.0', id, result };
}

export function startServer(input = process.stdin, output = process.stdout, env = process.env) {
  const context = {
    env, dataDir: dataDirectory(env),
    pluginRoot: env.PLUGIN_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..'),
  };
  let buffer = Buffer.alloc(0);
  let framedBytes = null;
  const send = (message, framed) => {
    if (!message) return;
    const json = JSON.stringify(message);
    const wire = framed ? `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}` : json + '\n';
    output.write(wire);
  };
  const processMessage = (chunk, framed) => {
    let message;
    try {
      message = JSON.parse(chunk.toString('utf8'));
    } catch {
      send(rpcError(null, -32700, 'Parse error'), framed);
      return;
    }
    void respond(message, context).then(
      response => send(response, framed),
      () => send(rpcError(message?.id ?? null, -32603, 'Internal error'), framed),
    );
  };
  input.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length) {
      if (framedBytes !== null) {
        if (buffer.length < framedBytes) return;
        const body = buffer.subarray(0, framedBytes);
        buffer = buffer.subarray(framedBytes);
        framedBytes = null;
        processMessage(body, true);
        continue;
      }
      const first = buffer[0];
      if (first === 67 || first === 99) {
        const separator = buffer.indexOf('\r\n\r\n');
        if (separator < 0 && buffer.length <= 8192) return;
        const header = separator >= 0 && buffer.subarray(0, separator).toString('ascii');
        const match = header && /^Content-Length:[ \t]*(\d+)[ \t]*\r?$/im.exec(header);
        const size = match && Number(match[1]);
        if (!size || size > MAX_MESSAGE) {
          buffer = Buffer.alloc(0);
          send(rpcError(null, -32700, 'Invalid Content-Length'), true);
          return;
        }
        framedBytes = size;
        buffer = buffer.subarray(separator + 4);
      } else {
        const end = buffer.indexOf(10);
        if (end < 0 && buffer.length <= MAX_MESSAGE) return;
        const line = buffer.subarray(0, end >= 0 ? end : buffer.length);
        buffer = buffer.subarray(end >= 0 ? end + 1 : buffer.length);
        if (line.length > MAX_MESSAGE) send(rpcError(null, -32700, 'Message too large'), false);
        else if (line.toString('utf8').trim()) processMessage(line, false);
      }
    }
  });
}

if (Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) startServer();
