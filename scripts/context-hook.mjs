import { runHook } from '../src/hook-runner.mjs';

let output = {};
try {
  process.stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  output = runHook(JSON.parse(input.replace(/^\uFEFF/, '')));
} catch {
  // Hooks fail open. Stdout is reserved for the host's JSON response.
}
process.stdout.write(JSON.stringify(output) + '\n');
