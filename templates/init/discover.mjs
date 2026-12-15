// The starter discovery `operator init` writes: one `work` request per Markdown file in tasks/.
// The project's setup adapts or replaces it to read where its tasks really live.
// A request's key is a hash of the file's name and text, so a task is asked for once while its job
// record is kept, and again only after someone edits it. The root's directives are honoured: a
// subject on hold is skipped, and a higher `priority` is asked for first. Discovery decides nothing
// else: whether a task is still worth doing is its run's to judge on the live repository.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

if (process.argv.includes('--describe')) {
  process.stdout.write(JSON.stringify({ contract: 1 }));
  process.exit(0);
}

JSON.parse(readFileSync(process.env.OPERATOR_INPUT, 'utf8'));
const root = dirname(process.env.OPERATOR_MANIFEST);
const dir = join(root, 'tasks');
let names = [];
try {
  names = readdirSync(dir).filter((name) => name.endsWith('.md')).sort();
} catch (error) {
  if (error.code !== 'ENOENT') throw error; // no tasks/ yet is no work; anything else is a failure
}

/** The root's directives by subject; none when the operator CLI cannot be asked. */
function directives() {
  try {
    const listed = JSON.parse(execFileSync('operator', ['state', 'list', 'directives'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 }));
    return new Map(listed.map((item) => [item.key, item.value ?? {}]));
  } catch {
    return new Map();
  }
}

const told = directives();
const held = [];
const next = [];
for (const name of names) {
  const subject = name.replace(/\.md$/, '');
  const directive = told.get(subject) ?? {};
  if (directive.hold) { held.push(subject); continue; }
  const task = join(dir, name);
  const key = createHash('sha256').update(`tasks/${name}`).update('\0').update(readFileSync(join(dir, name))).digest('hex').slice(0, 16);
  next.push({ operation: 'work', subject, key, input: { task }, priority: Number(directive.priority ?? 0) });
}
next.sort((a, b) => b.priority - a.priority);

writeFileSync(process.env.OPERATOR_RESULT, JSON.stringify({
  contract: 1,
  status: next.length > 0 ? 'done' : 'noop',
  message: `${next.length} task(s)${held.length > 0 ? `, ${held.length} on hold` : ''}`,
  evidence: [...next.map((request) => request.input.task), ...held.map((subject) => `on hold: ${subject}`)],
  next: next.map(({ priority, ...request }) => request),
}));
