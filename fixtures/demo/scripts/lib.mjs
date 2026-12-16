// Shared helpers for the demo operations: read the contract input, write the contract result.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// A stand-in that stays open, as a session does, ends once its project folder is removed: nobody can
// close it any more, and it must not outlive the tests that started it.
const self = fileURLToPath(import.meta.url);
setInterval(() => { if (!existsSync(self)) process.exit(0); }, 1000).unref();

export function describeIfAsked() {
  if (process.argv.includes('--describe')) {
    process.stdout.write(JSON.stringify({ contract: 1 }));
    process.exit(0);
  }
}

export function readInput() {
  return JSON.parse(readFileSync(process.env.OPERATOR_INPUT, 'utf8'));
}

export function dataDir() {
  const dir = process.env.DEMO_DATA ?? join(dirname(process.env.OPERATOR_MANIFEST), 'data');
  for (const sub of ['inbox', 'taken', 'done']) mkdirSync(join(dir, sub), { recursive: true });
  return dir;
}

export function writeResult(result) {
  writeFileSync(process.env.OPERATOR_RESULT, JSON.stringify({ contract: 1, ...result }));
}
