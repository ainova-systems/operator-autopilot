// Discovery for the minimal example: one `work` request per Markdown file in tasks/.
// The request key is a hash of the file's name and text, so a task is asked for once while its job
// record is kept, and again only after someone edits it - a fresh clone asks nothing new. Discovery decides nothing else: whether the
// task is still worth doing is the run's to judge on the live repository.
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

const next = names.map((name) => {
  const task = `tasks/${name}`;
  const key = createHash('sha256').update(task).update('\0').update(readFileSync(join(dir, name))).digest('hex').slice(0, 16);
  return { operation: 'work', subject: name.replace(/\.md$/, ''), key, input: { task } };
});

writeFileSync(process.env.OPERATOR_RESULT, JSON.stringify({
  contract: 1,
  status: next.length > 0 ? 'done' : 'noop',
  message: `${next.length} task(s)`,
  evidence: next.map((request) => request.input.task),
  next,
}));
