import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDirectory, readJson, statePath } from '../src/config.mjs';
import { archivePath, createContinuation } from '../src/conversation-client.mjs';

function discoverData(env, id) {
  if (env.PLUGIN_DATA) return dataDirectory(env);
  const root = env.PLUGIN_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const name = readJson(resolve(root, 'plugin.json'), {})?.name || basename(root);
  const gemini = env.ANTIGRAVITY_GEMINI_DIR || resolve(env.HOME || env.USERPROFILE || homedir(), '.gemini');
  const candidates = [resolve(root, '.data'), resolve(gemini, 'antigravity', 'plugin_data', name)];
  return candidates.find(dir => existsSync(statePath(dir, id))) || dataDirectory(env);
}

export async function runRelay(args, env = process.env, stdinText) {
  if (args[0] !== '--archive') {
    const usage = 'Usage: node scripts/relay-cli.mjs (--archive "<archivePath>" | --summary-file <path> | --stdin) [--title <title>] [--confirmed] [--conversation-id <id>] [--data-dir <dir>]';
    const options = new Map();
    for (let i = 0; i < args.length; i++) {
      const flag = args[i];
      if (options.has(flag)) throw new Error(usage);
      if (flag === '--stdin' || flag === '--confirmed') options.set(flag, true);
      else if (['--summary-file', '--title', '--conversation-id', '--data-dir'].includes(flag) &&
               args[i + 1] && !args[i + 1].startsWith('--')) options.set(flag, args[++i]);
      else throw new Error(usage);
    }
    if (options.has('--stdin') === options.has('--summary-file')) throw new Error(usage);
    const shellId = env.ANTIGRAVITY_CONVERSATION_ID;
    const id = options.get('--conversation-id') || shellId;
    if (shellId && shellId !== id) {
      throw new Error('The requested conversation does not belong to ANTIGRAVITY_CONVERSATION_ID in this agent shell.');
    }
    const dataDir = options.has('--data-dir') ? resolve(options.get('--data-dir')) : discoverData(env, id);
    const file = options.get('--summary-file');
    const summary = file && file !== '-' ? readFileSync(file, 'utf8') : stdinText ?? readFileSync(0, 'utf8');
    return createContinuation({
      dataDir, id, env, fromArchive: false,
      args: { summary, title: options.get('--title'), confirmed: options.has('--confirmed') },
    });
  }
  if (args.length !== 2 || args[0] !== '--archive' || !args[1]) {
    throw new Error('Usage: node scripts/relay-cli.mjs --archive "<archivePath>"');
  }
  const id = env.ANTIGRAVITY_CONVERSATION_ID;
  const archive = resolve(args[1]);
  const parent = dirname(archive);
  const dataDir = dirname(parent);
  if (basename(parent) !== 'handoffs' || resolve(archivePath(dataDir, id)) !== archive) {
    throw new Error('The archive does not belong to ANTIGRAVITY_CONVERSATION_ID in this agent shell.');
  }
  return createContinuation({ dataDir, id, fromArchive: true, env });
}

if (Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await runRelay(process.argv.slice(2));
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    const token = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
    const message = token ? error.message.replaceAll(token, '[redacted]') : error.message;
    process.stdout.write(JSON.stringify({ error: message }) + '\n');
    process.exitCode = 1;
  }
}
