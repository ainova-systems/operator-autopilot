import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseResult } from './contract.ts';
import { parseManifest } from './manifest.ts';
import { fileStateProblem } from './state/open.ts';

const ROOT = join(import.meta.dirname, '..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

/** Every key the parser accepts, read from its unknownKeys lists, so a new key cannot go undocumented. */
function acceptedKeys(): string[] {
  const source = read('src/manifest.ts');
  const lists = [...source.matchAll(/unknownKeys\([^,]+, \[([^\]]*)\]/g)].map((match) => match[1] ?? '');
  // One list per manifest section: top level, state, runtime, retention, herdr, root, root.monitor, pool, member, workflow, trigger, operation.
  assert.equal(lists.length, 12, 'the parser\'s unknownKeys lists changed; update this test and docs/manifest.md');
  const keys = lists.flatMap((list) => [...list.matchAll(/'([^']+)'/g)].map((match) => match[1] ?? ''));
  return [...new Set(keys)].sort();
}

/** The keys docs/manifest.md documents: the first cell of each table row, its dotted prefix dropped. */
function documentedKeys(): Set<string> {
  const rows = read('docs/manifest.md').split('\n').filter((line) => line.startsWith('| `'));
  return new Set(rows.map((row) => (/^\| `([^`]+)`/.exec(row)?.[1] ?? '').split('.').at(-1) ?? ''));
}

test('docs/manifest.md documents every key the manifest parser accepts', () => {
  const keys = acceptedKeys();
  const documented = documentedKeys();
  assert.deepEqual(keys.filter((key) => !documented.has(key)), []);
});

test('docs/manifest.md documents no key the parser refuses', () => {
  const accepted = new Set(acceptedKeys());
  assert.deepEqual([...documentedKeys()].filter((key) => !accepted.has(key)), []);
});

test('every example manifest parses without a warning, and names state every host it lists can reach', () => {
  const examples = readdirSync(join(ROOT, 'examples'), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  assert.ok(examples.includes('minimal') && examples.includes('team'));
  for (const name of examples) {
    const path = join(ROOT, 'examples', name, 'operator.yaml');
    const { manifest, warnings } = parseManifest(readFileSync(path, 'utf8'), path);
    assert.ok(manifest.workflows.size > 0, name);
    assert.deepEqual(warnings, [], name);
    assert.equal(fileStateProblem(manifest, { env: {}, home: tmpdir() })?.message, undefined, name);
  }
});

test('the minimal example discovery asks for one job per task file, keyed by its text', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'operator-minimal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'tasks'));
  writeFileSync(join(dir, 'tasks', 'fix-login.md'), 'Fix the login redirect.');
  writeFileSync(join(dir, 'tasks', 'notes.txt'), 'not a task');
  writeFileSync(join(dir, 'input.json'), JSON.stringify({ contract: 1 }));
  const env = { ...process.env, OPERATOR_INPUT: join(dir, 'input.json'), OPERATOR_RESULT: join(dir, 'result.json'), OPERATOR_MANIFEST: join(dir, 'operator.yaml') };
  const script = join(ROOT, 'examples', 'minimal', 'operator', 'discover.mjs');
  assert.deepEqual(JSON.parse(execFileSync('node', [script, '--describe'], { encoding: 'utf8' })), { contract: 1 });
  execFileSync('node', [script], { env });
  const result = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'));
  assert.equal(parseResult(result, 'discover').ok, true);
  assert.equal(result.status, 'done');
  assert.deepEqual(result.next.map((request: { operation: string; subject: string; input: unknown }) => [request.operation, request.subject, request.input]), [['work', 'fix-login', { task: 'tasks/fix-login.md' }]]);
  assert.match(result.next[0].key, /^[0-9a-f]{16}$/);
});
