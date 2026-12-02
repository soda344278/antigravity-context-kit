import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { archivePath, createContinuation } from '../src/conversation-client.mjs';

export async function runRelay(args, env = process.env) {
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
    process.stdout.write(JSON.stringify({ error: error.message }) + '\n');
    process.exitCode = 1;
  }
}
