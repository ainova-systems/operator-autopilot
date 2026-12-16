import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createFileBackend, withMutex } from './file.ts';

const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'operator-file-state-'));
  dirs.push(dir);
  return dir;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A mutex as a holder leaves it: `mark` in its pid file, last changed `ageMs` ago. */
function leftMutex(root: string, mark: string | undefined, ageMs: number): string {
  const path = join(root, '.mutex');
  mkdirSync(path, { recursive: true });
  if (mark !== undefined) writeFileSync(join(path, 'pid'), mark);
  const at = new Date(Date.now() - ageMs);
  utimesSync(path, at, at);
  return path;
}

/** The pid of a process that has ended. */
function endedPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']);
  return Number(child.stdout.toString());
}

test('the store keeps its folders and files readable by their owner only', async () => {
  const dir = folder();
  // A permissive umask, as many hosts have, so the store's own modes are what is tested.
  const umask = process.umask(0o022);
  after(() => { process.umask(umask); });
  const store = createFileBackend(join(dir, 'state'), 'op-p');
  await store.docs.create('claims', 'pr-1', { run: 'j1' });
  await store.locks.acquire('leader', 60_000);
  await store.slots.acquire('pool', 1, 60_000);
  await store.slots.acquire('shared', 1, 60_000, { global: true });
  const walk = (path: string): string[] => [path, ...(statSync(path).isDirectory() ? readdirSync(path).flatMap((name) => walk(join(path, name))) : [])];
  for (const path of walk(join(dir, 'state'))) {
    assert.equal(statSync(path).mode & 0o077, 0, `${path} is open to others`);
  }
});

test('a mutex is taken over once its holder is gone, and only then', async () => {
  const created = (dir: string, key: string): Promise<string> => Promise.race([createFileBackend(dir, 'op-p').docs.create('jobs', key, { status: 'queued' }), pause(3_000).then(() => 'hung')]);
  // Its holder died between creating it and writing its mark.
  let dir = folder();
  leftMutex(join(dir, 'op-p'), undefined, 60_000);
  assert.equal(await created(dir, 'j1'), 'created', 'a mutex with no mark, a minute old');
  // Its holder ended.
  dir = folder();
  leftMutex(join(dir, 'op-p'), String(endedPid()), 0);
  assert.equal(await created(dir, 'j1'), 'created', 'a mutex whose process has ended');
  // A restarted daemon in a container is pid 1 again: the same pid, an earlier process.
  dir = folder();
  leftMutex(join(dir, 'op-p'), `${process.pid} 0123456789ab`, 0);
  assert.equal(await created(dir, 'j1'), 'created', 'this process\'s pid with another process\'s mark');
  dir = folder();
  leftMutex(join(dir, 'op-p'), String(process.pid), 0);
  assert.equal(await created(dir, 'j1'), 'created', 'this process\'s pid in the mark an earlier release wrote');
  // An unrelated process took the pid since: held far longer than any holder holds it.
  dir = folder();
  leftMutex(join(dir, 'op-p'), String(process.ppid), 2 * 60_000);
  assert.equal(await created(dir, 'j1'), 'created', 'a living pid, two minutes old');
  // A living holder is waited for.
  dir = folder();
  const live = leftMutex(join(dir, 'op-p'), String(process.ppid), 0);
  const waiting = createFileBackend(dir, 'op-p').docs.create('jobs', 'j1', { status: 'queued' });
  assert.equal(await Promise.race([waiting, pause(300).then(() => 'waiting')]), 'waiting');
  rmSync(live, { recursive: true });
  assert.equal(await waiting, 'created');
});

test("a holder stalled past the takeover bound leaves its successor's mutex in place", async () => {
  const root = join(folder(), 'op-p');
  const successor = `${process.ppid} 0123456789ab`;
  // Taken over while it was stalled: the mutex now carries another process's mark.
  await withMutex(root, async () => { writeFileSync(join(root, '.mutex', 'pid'), successor); });
  assert.equal(existsSync(join(root, '.mutex')), true, 'the successor still holds it');
  rmSync(join(root, '.mutex'), { recursive: true });
  await withMutex(root, async () => {});
  assert.equal(existsSync(join(root, '.mutex')), false, 'a holder removes its own');
});

test('a state file that cannot be read is passed over, named once every other has been seen', async () => {
  const dir = folder();
  const store = createFileBackend(dir, 'op-p');
  await store.docs.create('jobs', 'a-broken', { status: 'done' });
  await store.docs.create('jobs', 'z-gone', { status: 'done' }, 1);
  writeFileSync(join(dir, 'op-p', 'docs', 'jobs', 'a-broken.json'), '{');
  await pause(10);
  await assert.rejects(store.maintain!(), /1 state file\(s\) could not be read or removed, first .*a-broken\.json/);
  assert.deepEqual(readdirSync(join(dir, 'op-p', 'docs', 'jobs')), ['a-broken.json'], 'what expired after it is removed all the same');
});

test('what has expired is removed from the folder, and what lives on is kept', async () => {
  const dir = folder();
  const store = createFileBackend(dir, 'op-p');
  await store.docs.create('jobs', 'kept', { status: 'done' }, 3_600_000);
  await store.docs.create('jobs', 'forever', { status: 'done' });
  await store.docs.create('jobs', 'gone', { status: 'done' }, 1);
  await store.locks.acquire('run.gone', 1);
  await store.locks.acquire('run.kept', 60_000);
  await store.slots.acquire('pool-gone', 1, 1);
  await store.slots.acquire('pool-kept', 2, 60_000);
  await store.slots.acquire('shared-gone', 1, 1, { global: true });
  const temp = join(dir, 'op-p', 'docs', 'jobs', 'kept.json.dead.tmp');
  writeFileSync(temp, '{');
  const old = new Date(Date.now() - 2 * 3_600_000);
  utimesSync(temp, old, old);
  const fresh = join(dir, 'op-p', 'docs', 'jobs', 'forever.json.busy.tmp');
  writeFileSync(fresh, '{');
  await pause(10);
  assert.ok(store.maintain, 'the file store keeps what has expired until it is removed');
  await store.maintain();
  assert.deepEqual(readdirSync(join(dir, 'op-p', 'docs', 'jobs')).sort(), ['forever.json', 'forever.json.busy.tmp', 'kept.json'], 'a write still under way keeps its temporary file');
  assert.deepEqual(readdirSync(join(dir, 'op-p', 'locks')), ['run%2Ekept.json']);
  assert.deepEqual(readdirSync(join(dir, 'op-p', 'slots')), ['pool-kept.json']);
  assert.deepEqual(readdirSync(join(dir, '_global', 'slots')), []);
  assert.equal((await store.docs.list('jobs')).length, 2);
  assert.equal(existsSync(join(dir, 'op-p', '.mutex')), false);
});

test('two processes creating the same documents: exactly one creates each, even past a mutex its holder left', async () => {
  const dir = folder();
  leftMutex(join(dir, 'op-p'), String(endedPid()), 0);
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
  assert.equal(existsSync(join(dir, 'op-p', '.mutex-takeover')), false, 'nor a takeover gate');
});
