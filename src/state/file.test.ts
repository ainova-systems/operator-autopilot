import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createFileBackend } from './file.ts';

const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'operator-file-state-'));
  dirs.push(dir);
  return dir;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test('the store keeps its folders and files readable by their owner only', async () => {
  const dir = folder();
  // A permissive umask, as many hosts have, so the store's own modes are what is tested.
  const umask = process.umask(0o022);
  after(() => { process.umask(umask); });
  const store = createFileBackend(join(dir, 'state'), 'op-p');
  await store.docs.create('claims', 'pr-1', { run: 'j1' });
  await store.locks.acquire('leader', 60_000);
  await store.slots.acquire('pool', 1, 60_000);
  const walk = (path: string): string[] => [path, ...(statSync(path).isDirectory() ? readdirSync(path).flatMap((name) => walk(join(path, name))) : [])];
  for (const path of walk(join(dir, 'state'))) {
    assert.equal(statSync(path).mode & 0o077, 0, `${path} is open to others`);
  }
});

test('a mutex its holder left without a pid - it died between the two steps - is taken over', async () => {
  const dir = folder();
  const base = join(dir, 'op-p');
  mkdirSync(join(base, '.mutex'), { recursive: true });
  const old = new Date(Date.now() - 60_000);
  utimesSync(join(base, '.mutex'), old, old);
  const store = createFileBackend(dir, 'op-p');
  const created = await Promise.race([store.docs.create('jobs', 'j1', { status: 'queued' }), pause(5_000).then(() => 'hung')]);
  assert.equal(created, 'created');
});

test('what has expired is removed from the folder, and what lives on is kept', async () => {
  const dir = folder();
  const first = createFileBackend(dir, 'op-p');
  await first.docs.create('jobs', 'kept', { status: 'done' }, 3_600_000);
  await first.docs.create('jobs', 'forever', { status: 'done' });
  await first.docs.create('jobs', 'gone', { status: 'done' }, 1);
  await first.locks.acquire('run.gone', 1);
  await first.locks.acquire('run.kept', 60_000);
  await first.slots.acquire('pool-gone', 1, 1);
  const temp = join(dir, 'op-p', 'docs', 'jobs', 'kept.json.dead.tmp');
  writeFileSync(temp, '{');
  const old = new Date(Date.now() - 2 * 3_600_000);
  utimesSync(temp, old, old);
  await pause(10);
  // A fresh store has not swept yet, so its first write does.
  await createFileBackend(dir, 'op-p').docs.replace('jobs', 'kept', { status: 'done' }, { ttlMs: 3_600_000 });
  assert.deepEqual(readdirSync(join(dir, 'op-p', 'docs', 'jobs')).sort(), ['forever.json', 'kept.json']);
  assert.deepEqual(readdirSync(join(dir, 'op-p', 'locks')), ['run%2Ekept.json']);
  assert.deepEqual(readdirSync(join(dir, 'op-p', 'slots')), []);
  assert.equal((await first.docs.list('jobs')).length, 2);
});

test('two processes creating the same document: exactly one creates it', async () => {
  const dir = folder();
  const run = promisify(execFile);
  const script = `import { createFileBackend } from ${JSON.stringify(new URL('./file.ts', import.meta.url).href)};
const store = createFileBackend(process.argv[1], 'op-p');
const answers = [];
for (let i = 0; i < 20; i += 1) answers.push(await store.docs.create('timers', 'slot-' + i, { by: process.pid }));
process.stdout.write(JSON.stringify(answers));`;
  const both = await Promise.all([0, 1].map(() => run(process.execPath, ['--input-type=module', '-e', script, dir])));
  const [a, b] = both.map(({ stdout }) => JSON.parse(stdout) as string[]);
  for (let i = 0; i < 20; i += 1) assert.deepEqual([a?.[i], b?.[i]].sort(), ['created', 'exists'], `slot-${i}`);
  assert.equal(existsSync(join(dir, 'op-p', '.mutex')), false, 'no mutex is left behind');
});
