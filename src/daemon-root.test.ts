import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Daemon } from './daemon.ts';
import { enqueue } from './jobs.ts';
import { requestPause } from './pause.ts';
import { raiseEvent, ROOT_INBOX_COLLECTION, type InboxItem } from './root.ts';
import { fireTrigger } from './triggers.ts';
import { addExtraSlot, EXTRA_SLOTS_COLLECTION, extraDir, extraSlotKey, listExtraSlots, updateExtraSlot, type ExtraSlot } from './slots.ts';
import { absentHerdr, createTestProject, jobsBy, pollUntil, type TestProject } from './test-support/project.ts';

const projects: TestProject[] = [];
after(async () => { for (const p of projects) await p.cleanup(); });

async function project(options: Parameters<typeof createTestProject>[0]): Promise<TestProject> {
  const p = await createTestProject(options);
  projects.push(p);
  return p;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim();
}

/** Makes the test project a git checkout with one commit, its runtime files ignored. */
function makeRepo(root: string): void {
  git(root, 'init', '--quiet', '--initial-branch=main');
  writeFileSync(join(root, '.git', 'info', 'exclude'), '.state/\n.runtime/\ndata/\nwt/\n');
  git(root, 'add', '.');
  git(root, 'commit', '--quiet', '-m', 'start');
}

/** A stand-in `claude` first on PATH: it answers every run with the result a test names. */
function fakeClaude(root: string, result: object): void {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nprintf '%s' '${JSON.stringify({ contract: 1, ...result })}' > "$OPERATOR_RESULT"\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  process.env['PATH'] = `${bin}:${process.env['PATH'] ?? ''}`;
}

const ROOT = "root: { monitor: { stuckAfter: 1h } }";
const MANAGED = "  managed:\n    workspaces:\n      m: { count: 1, cwd: 'wt/{name}', worktree: true, clean: [Temp] }\n";
const TIDY = '      tidy: { kind: script, command: \'node "$(dirname "$OPERATOR_MANIFEST")/scripts/tidy.mjs"\', pool: managed }';

/** The tidy operation leaves scratch named after its subject in Temp/ of the slot it runs in. */
function writeTidy(root: string): void {
  writeFileSync(join(root, 'scripts', 'tidy.mjs'), `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(process.env.OPERATOR_INPUT, 'utf8'));
mkdirSync('Temp', { recursive: true });
writeFileSync('Temp/' + input.subject, 'scratch');
writeFileSync(process.env.OPERATOR_RESULT, JSON.stringify({ contract: 1, status: 'done' }));
`);
}

test('a job that fails for good goes to the monitor, and what the monitor did and runs ask reach the person', async () => {
  const p = await project({ topLevel: ROOT, extraOperations: "      broken: { kind: script, command: 'exit 3' }" });
  fakeClaude(p.root, { status: 'done', message: 're-ran it' });
  const daemon = p.daemon();
  assert.equal(await daemon.acquireLeader(), true);
  await enqueue(daemon.jobs, { project: 'demo', workflow: 'demo', operation: 'broken', subject: 'task-a', input: {}, trigger: { id: 'b1', name: 'test', kind: 'manual' } });
  await enqueue(daemon.jobs, { project: 'demo', workflow: 'demo', operation: 'ask', subject: 'task-b', input: {}, trigger: { id: 'a1', name: 'test', kind: 'manual' } });
  await pollUntil(daemon, async () => (await jobsBy(daemon, 'monitor')).some((job) => job.status === 'done'));
  const [monitor] = await jobsBy(daemon, 'monitor');
  assert.equal(monitor?.workflow, 'root');
  assert.equal(monitor?.subject, 'task-a');
  assert.equal(monitor?.trigger.kind, 'event');
  assert.equal(monitor?.input['event'], 'failed');
  assert.equal((monitor?.input['job'] as { operation?: string } | undefined)?.operation, 'broken');
  const notices = (await p.backend.docs.list<InboxItem>(ROOT_INBOX_COLLECTION)).map((item) => `${item.key.split(':')[0]} ${item.value.text}`).sort();
  assert.equal(notices.length, 2);
  assert.match(notices[0] ?? '', /^m monitor done on task-a: re-ran it$/);
  assert.match(notices[1] ?? '', /^q task-b op:ask asks the person: asked q1/);
  assert.equal((await jobsBy(daemon, 'monitor')).length, 1, 'the monitor\'s own end raises no new event');
});

test('without a monitor, a job that fails reaches the person directly', async () => {
  const p = await project({ topLevel: 'root: { monitor: false }', extraOperations: "      broken: { kind: script, command: 'exit 3' }" });
  const daemon = p.daemon();
  assert.equal(await daemon.acquireLeader(), true);
  await enqueue(daemon.jobs, { project: 'demo', workflow: 'demo', operation: 'broken', subject: 'task-a', input: {}, trigger: { id: 'b1', name: 'test', kind: 'manual' } });
  await pollUntil(daemon, async () => (await jobsBy(daemon, 'broken'))[0]?.status === 'failed');
  const notices = (await p.backend.docs.list<InboxItem>(ROOT_INBOX_COLLECTION)).map((item) => item.value.text);
  assert.equal(notices.length, 1);
  assert.match(notices[0] ?? '', /^task-a op:broken failed: .*operator job \S+ shows its history/);
  assert.equal((await jobsBy(daemon, 'monitor')).length, 0);
});

test('a managed worktree is created for its first task, kept for the same subject and reset for the next', async () => {
  const p = await project({ pools: MANAGED, extraOperations: TIDY });
  writeTidy(p.root);
  makeRepo(p.root);
  const slot = join(p.root, 'wt', 'm1');
  const daemon = p.daemon();
  assert.equal(await daemon.acquireLeader(), true);
  const run = async (subject: string, id: string): Promise<void> => {
    await enqueue(daemon.jobs, { project: 'demo', workflow: 'demo', operation: 'tidy', subject, input: {}, trigger: { id, name: 'test', kind: 'manual' } });
    await pollUntil(daemon, async () => (await daemon.jobs.list()).some((job) => job.trigger.id === id && job.status === 'done'));
  };
  await run('a', 't1');
  assert.ok(existsSync(join(slot, 'Temp', 'a')));
  assert.match(git(p.root, 'worktree', 'list', '--porcelain'), /worktree .*wt\/m1\nHEAD [0-9a-f]+\ndetached\nlocked/);
  writeFileSync(join(p.root, 'next.txt'), 'moved on\n');
  git(p.root, 'add', 'next.txt');
  git(p.root, 'commit', '--quiet', '-m', 'next');
  await run('a', 't2');
  assert.ok(existsSync(join(slot, 'Temp', 'a')), 'the same task keeps its slot as it left it');
  assert.equal(existsSync(join(slot, 'next.txt')), false);
  await run('b', 't3');
  assert.equal(existsSync(join(slot, 'Temp', 'a')), false, 'the next task finds no scratch of the last');
  assert.ok(existsSync(join(slot, 'Temp', 'b')));
  assert.equal(git(slot, 'rev-parse', 'HEAD'), git(p.root, 'rev-parse', 'main'), 'and starts from the newest base');
  writeFileSync(join(slot, 'next.txt'), 'edited by hand\n');
  await run('c', 't4');
  assert.equal(readFileSync(join(slot, 'next.txt'), 'utf8'), 'edited by hand\n', 'uncommitted work is never reset away');
  assert.ok(p.lines.some((line) => line.includes('resetting it would lose work')));
});

test('with a base origin lacks, a slot job fails naming the base; once origin has it, the slot starts there', async () => {
  const p = await project({ topLevel: 'base: dev', pools: MANAGED, extraOperations: TIDY });
  writeTidy(p.root);
  makeRepo(p.root);
  const remote = join(p.root, '..', `${p.root.split('/').at(-1) ?? 'p'}-origin.git`);
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', remote]);
  projects.push({ cleanup: async () => { rmSync(remote, { recursive: true, force: true }); } } as TestProject);
  git(p.root, 'remote', 'add', 'origin', remote);
  git(p.root, 'push', '--quiet', 'origin', 'main');
  // The main checkout is on dev, which origin does not have.
  git(p.root, 'switch', '--quiet', '-c', 'dev');
  const slot = join(p.root, 'wt', 'm1');
  const daemon = p.daemon();
  assert.equal(await daemon.acquireLeader(), true);
  await enqueue(daemon.jobs, { project: 'demo', workflow: 'demo', operation: 'tidy', subject: 'a', input: {}, trigger: { id: 't1', name: 'test', kind: 'manual' } });
  await pollUntil(daemon, async () => (await jobsBy(daemon, 'tidy', 'a'))[0]?.status === 'failed');
  assert.match((await jobsBy(daemon, 'tidy', 'a'))[0]?.outcome?.failure?.reason ?? '', /base dev is not available: origin has no such branch/);
  assert.equal(existsSync(slot), false, 'the slot was not prepared from another revision');
  git(p.root, 'push', '--quiet', 'origin', 'dev');
  await enqueue(daemon.jobs, { project: 'demo', workflow: 'demo', operation: 'tidy', subject: 'b', input: {}, trigger: { id: 't2', name: 'test', kind: 'manual' } });
  await pollUntil(daemon, async () => (await jobsBy(daemon, 'tidy', 'b'))[0]?.status === 'done');
  assert.equal(git(slot, 'rev-parse', 'HEAD'), git(p.root, 'rev-parse', 'origin/dev'));
});

test('an on-demand slot runs its task and is removed once nothing works in it', async () => {
  const p = await project({ topLevel: ROOT, pools: MANAGED, extraOperations: TIDY });
  writeTidy(p.root);
  makeRepo(p.root);
  const daemon = p.daemon();
  assert.equal(await daemon.acquireLeader(), true);
  const extra = await addExtraSlot(p.manifest, p.backend.docs, 'managed', 'task-x', daemon.host);
  assert.equal(extra.name, 'mx1');
  await enqueue(daemon.jobs, { project: 'demo', workflow: 'demo', operation: 'tidy', subject: 'task-x', input: {}, member: 'mx1', trigger: { id: 'x1', name: 'test', kind: 'manual' } });
  await pollUntil(daemon, async () => (await jobsBy(daemon, 'tidy', 'task-x')).some((job) => job.status === 'done'));
  const dir = extraDir(p.manifest, extra);
  assert.ok(existsSync(join(dir, 'Temp', 'task-x')), 'it ran in the on-demand slot');
  assert.equal((await jobsBy(daemon, 'tidy', 'task-x'))[0]?.member, 'mx1');
  // Within its grace period and not asked to go, it stays.
  await daemon.poll(new Date(Date.now() + 2 * 60_000));
  assert.equal((await listExtraSlots(p.backend.docs)).length, 1);
  // Asked to go: the next slot pass removes it, scratch and all.
  await updateExtraSlot(p.backend.docs, 'managed', 'mx1', (current) => ({ ...current, dispose: true }));
  await daemon.poll(new Date(Date.now() + 5 * 60_000));
  assert.deepEqual(await listExtraSlots(p.backend.docs), []);
  assert.equal(existsSync(dir), false);
  assert.doesNotMatch(git(p.root, 'worktree', 'list'), /mx1/);
});

test('with a primary, a job no workspace binds runs only on the primary', async () => {
  const p = await project({
    topLevel: 'primary: vm1',
    pools: '  host-slot:\n    workspaces:\n      h1: { host: vm1, cwd: . }\n      r1: { host: vm2, cwd: . }\n',
    extraOperations: "      free: { kind: script, command: 'node \"$(dirname \"$OPERATOR_MANIFEST\")/scripts/free.mjs\"' }",
  });
  writeFileSync(join(p.root, 'scripts', 'free.mjs'), "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.OPERATOR_RESULT, JSON.stringify({ contract: 1, status: 'done' }));\n");
  const vm1 = p.daemon({ host: 'vm1' });
  const vm2 = p.daemon({ host: 'vm2' });
  assert.equal(await vm1.acquireLeader(), true);
  assert.equal(await vm2.acquireLeader(), true);
  await enqueue(vm2.jobs, { project: 'demo', workflow: 'demo', operation: 'free', subject: '', input: {}, trigger: { id: 'f1', name: 'test', kind: 'manual' } });
  await vm2.poll();
  await vm2.poll();
  assert.equal((await jobsBy(vm2, 'free'))[0]?.status, 'queued', 'a worker host leaves it to the primary');
  await pollUntil(vm1, async () => (await jobsBy(vm1, 'free'))[0]?.status === 'done');
  assert.equal((await jobsBy(vm1, 'free'))[0]?.run?.host, 'vm1');
});

test('with a primary, a job for a pool only a worker serves still runs on that worker', async () => {
  const p = await project({
    topLevel: 'primary: vm1',
    pools: '  host-slot:\n    workspaces:\n      h1: { host: vm1, cwd: . }\n  worker-slot:\n    workspaces:\n      r1: { host: vm2, cwd: . }\n',
    extraOperations: "      remote: { kind: script, command: 'node \"$(dirname \"$OPERATOR_MANIFEST\")/scripts/free.mjs\"', pool: worker-slot }",
  });
  writeFileSync(join(p.root, 'scripts', 'free.mjs'), "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.OPERATOR_RESULT, JSON.stringify({ contract: 1, status: 'done' }));\n");
  const vm1 = p.daemon({ host: 'vm1' });
  const vm2 = p.daemon({ host: 'vm2' });
  assert.equal(await vm1.acquireLeader(), true);
  assert.equal(await vm2.acquireLeader(), true);
  await enqueue(vm1.jobs, { project: 'demo', workflow: 'demo', operation: 'remote', subject: 's', input: {}, trigger: { id: 'r1', name: 'test', kind: 'manual' } });
  await vm1.poll();
  assert.equal((await jobsBy(vm1, 'remote'))[0]?.status, 'queued', 'the primary has no member of that pool');
  await pollUntil(vm2, async () => (await jobsBy(vm2, 'remote'))[0]?.status === 'done');
  assert.equal((await jobsBy(vm2, 'remote'))[0]?.run?.host, 'vm2');
});

test('with a primary and no host named, a daemon on another host stays idle', async () => {
  const p = await project({ topLevel: 'primary: vm1' });
  assert.equal(await p.daemon({ host: 'vm2' }).acquireLeader(), false, 'it would run discovery and the root off the primary');
  assert.equal(await p.daemon({ host: 'vm1' }).acquireLeader(), true);
});

test('a job stuck in the queue is reported once per attempt, however long it stays', async () => {
  const p = await project({
    topLevel: `${ROOT}\nprimary: vm1`,
    pools: '  host-slot:\n    workspaces:\n      h1: { host: vm1, cwd: . }\n  worker-slot:\n    workspaces:\n      r1: { host: vm2, cwd: . }\n',
    extraOperations: "      remote: { kind: script, command: 'true', pool: worker-slot }",
  });
  fakeClaude(p.root, { status: 'done', message: 'looked at it' });
  const vm1 = p.daemon({ host: 'vm1' });
  assert.equal(await vm1.acquireLeader(), true);
  const queued = await enqueue(vm1.jobs, { project: 'demo', workflow: 'demo', operation: 'remote', subject: 's', input: {}, trigger: { id: 'r1', name: 'test', kind: 'manual' } });
  await vm1.poll(new Date(Date.now() + 2 * 3_600_000));
  const monitors = await jobsBy(vm1, 'monitor');
  assert.equal(monitors.length, 1);
  assert.equal(monitors[0]?.input['event'], 'stuck');
  // The monitor's job and the event marker both expire long before a job queued for weeks.
  await p.backend.docs.delete('jobs', monitors[0]?.id ?? '');
  for (const marker of await p.backend.docs.list('root-events')) await p.backend.docs.delete('root-events', marker.key);
  await vm1.poll(new Date(Date.now() + 3 * 3_600_000));
  assert.equal((await jobsBy(vm1, 'monitor')).length, 0, 'the attempt was reported already');
  const job = await vm1.jobs.get(queued.id);
  assert.equal(job?.stuckReported, 1);
  assert.equal(job?.status, 'queued');
});

test('a job that fails before it starts reaches the monitor too', async () => {
  const p = await project({ topLevel: ROOT });
  fakeClaude(p.root, { status: 'noop' });
  const daemon = p.daemon();
  assert.equal(await daemon.acquireLeader(), true);
  await enqueue(daemon.jobs, { project: 'demo', workflow: 'demo', operation: 'removed', subject: 'task-a', input: {}, trigger: { id: 'g1', name: 'test', kind: 'manual' } });
  await pollUntil(daemon, async () => (await jobsBy(daemon, 'monitor')).length > 0);
  assert.equal((await jobsBy(daemon, 'removed'))[0]?.status, 'failed');
  const [monitor] = await jobsBy(daemon, 'monitor');
  assert.equal(monitor?.input['event'], 'failed');
  assert.equal(monitor?.subject, 'task-a');
});

test('on-demand slots given one directory: the first one used keeps it, a job for another fails, and removing another never touches it', async () => {
  const p = await project({ topLevel: ROOT, pools: MANAGED, extraOperations: TIDY });
  writeTidy(p.root);
  makeRepo(p.root);
  fakeClaude(p.root, { status: 'noop' });
  const daemon = p.daemon();
  assert.equal(await daemon.acquireLeader(), true);
  // As adds at the same moment, each unaware of the others, could record them.
  const at = new Date().toISOString();
  for (const name of ['mx1', 'mx2', 'mx3']) {
    await p.backend.docs.create<ExtraSlot>(EXTRA_SLOTS_COLLECTION, extraSlotKey('managed', name), { pool: 'managed', name, cwd: 'wt/shared', herdr: name, clean: ['Temp'], subject: `task-${name}`, createdAt: at });
  }
  await enqueue(daemon.jobs, { project: 'demo', workflow: 'demo', operation: 'tidy', subject: 'task-mx1', input: {}, member: 'mx1', trigger: { id: 's1', name: 'test', kind: 'manual' } });
  await pollUntil(daemon, async () => (await jobsBy(daemon, 'tidy', 'task-mx1')).some((job) => job.status === 'done'));
  await enqueue(daemon.jobs, { project: 'demo', workflow: 'demo', operation: 'tidy', subject: 'task-mx2', input: {}, member: 'mx2', trigger: { id: 's2', name: 'test', kind: 'manual' } });
  await enqueue(daemon.jobs, { project: 'demo', workflow: 'demo', operation: 'tidy', subject: 'task-mx2', input: {}, member: 'mx2', trigger: { id: 's3', name: 'test', kind: 'manual' } });
  await pollUntil(daemon, async () => (await jobsBy(daemon, 'tidy', 'task-mx2')).every((job) => job.status === 'failed'));
  assert.equal((await jobsBy(daemon, 'tidy', 'task-mx2')).length, 2, 'both jobs for the refused slot failed');
  assert.match((await jobsBy(daemon, 'tidy', 'task-mx2'))[0]?.outcome?.failure?.reason ?? '', /was refused: its directory .* is managed\/mx1's/);
  assert.ok((await jobsBy(daemon, 'monitor')).some((job) => job.subject === 'task-mx2'), 'the monitor hears of it');
  // mx3 never ran: asked to go, only its record goes.
  await updateExtraSlot(p.backend.docs, 'managed', 'mx3', (current) => ({ ...current, dispose: true }));
  await daemon.poll(new Date(Date.now() + 2 * 60_000));
  assert.deepEqual((await listExtraSlots(p.backend.docs)).map((slot) => slot.name), ['mx1']);
  assert.ok((await listExtraSlots(p.backend.docs))[0]?.adoptedAt);
  assert.ok(existsSync(join(p.root, 'wt', 'shared', 'Temp', 'task-mx1')), 'the directory and the first task\'s scratch are intact');
});

const TWO_HOSTS = '  host-slot:\n    workspaces:\n      h1: { host: vm1, cwd: . }\n  worker-slot:\n    workspaces:\n      r1: { host: vm2, cwd: . }\n';

test('the primary hands the monitor a host that went quiet, once per silence, whatever the pause', async () => {
  const p = await project({ topLevel: `${ROOT}\nprimary: vm1`, pools: TWO_HOSTS });
  fakeClaude(p.root, { status: 'done', message: 'looked at it' });
  const vm1 = p.daemon({ host: 'vm1' });
  const vm2 = p.daemon({ host: 'vm2' });
  assert.equal(await vm1.acquireLeader(), true);
  assert.equal(await vm2.acquireLeader(), true);
  const start = Date.now();
  const at = (minutes: number): Date => new Date(start + minutes * 60_000);
  /** Polls the primary every five minutes over a stretch, and the worker only at the minutes named. */
  const run = async (from: number, to: number, worker: number[] = []): Promise<void> => {
    for (let minute = from; minute <= to; minute += 5) {
      if (worker.includes(minute)) await vm2.poll(at(minute));
      await vm1.poll(at(minute));
    }
  };
  await run(0, 0, [0]);
  const health = await p.backend.docs.get<{ version: string; startedAt: string; disk: { totalBytes: number } }>('host-health', 'vm2');
  assert.match(health?.value.version ?? '', /^\d+\.\d+\.\d+/);
  assert.ok((health?.value.disk.totalBytes ?? 0) > 0);
  await run(5, 10, [5, 10]);
  assert.equal((await jobsBy(vm1, 'monitor')).length, 0, 'a worker that keeps writing is fine');
  // The primary is paused for maintenance while the worker goes quiet: the pause holds new jobs, not the watch.
  await requestPause(vm1.backend.docs, 'test', 'maintenance', at(10), 'vm1');
  await run(15, 25);
  const [silent, ...others] = await jobsBy(vm1, 'monitor');
  assert.equal(others.length, 0);
  assert.equal(silent?.input['event'], 'host-silent');
  assert.equal(silent?.input['host'], 'vm2');
  assert.equal(silent?.subject, 'host-vm2');
  assert.equal(silent?.host, undefined, 'a silent worker\'s monitor would never start: the primary\'s looks at it');
  await run(30, 40);
  assert.equal((await jobsBy(vm1, 'monitor')).length, 1, 'one silence is reported once');
  await run(45, 55, [45, 50, 55]);
  assert.equal((await jobsBy(vm1, 'monitor')).length, 1, 'a host heard from again raises nothing');
  await run(60, 75);
  assert.equal((await jobsBy(vm1, 'monitor')).length, 2, 'a new silence is a new event');
  for (const minute of [80, 85, 90, 95, 100]) await vm2.poll(at(minute));
  const fromWorker = (await jobsBy(vm2, 'monitor')).filter((job) => job.host === 'vm2');
  assert.equal(fromWorker.length, 1, 'a worker judges only the primary');
  assert.equal(fromWorker[0]?.subject, 'host-vm1', 'the primary gone quiet, reported by the worker');
});

test('errors a daemon logs in three five-minute spans of an hour reach the monitor once, a single burst does not', async () => {
  const p = await project({ topLevel: ROOT });
  fakeClaude(p.root, { status: 'noop' });
  const daemon = p.daemon();
  assert.equal(await daemon.acquireLeader(), true);
  const start = Date.now();
  const at = (minutes: number): Date => new Date(start + minutes * 60_000);
  await daemon.poll(at(0));
  for (let i = 0; i < 40; i += 1) daemon.log.error('tick failed; retrying next tick', { error: 'backend answered 500 (token=abc)' });
  await daemon.poll(at(5));
  const health = await p.backend.docs.get<{ errors: { lastHour: number; recent: string[] } }>('host-health', daemon.host);
  assert.equal(health?.value.errors.lastHour, 40, "the daemon's own errors reach its record");
  assert.equal(health?.value.errors.recent.at(-1), 'tick failed; retrying next tick: backend answered 500 (token=[redacted])');
  await daemon.poll(at(10));
  assert.equal((await jobsBy(daemon, 'monitor')).length, 0, 'one burst, however large, is not reported');
  const tally = daemon['errorTally'];
  for (const minute of [12, 17]) tally.record('observing a running job failed', at(minute).getTime());
  await daemon.poll(at(20));
  const [monitor, ...others] = await jobsBy(daemon, 'monitor');
  assert.equal(others.length, 0);
  assert.equal(monitor?.input['event'], 'errors');
  assert.equal(monitor?.input['spans'], 3);
  await daemon.poll(at(25));
  assert.equal((await jobsBy(daemon, 'monitor')).length, 1, 'the same episode raises it once');
});

test('a host whose daemon keeps restarting reaches the monitor once, though the daemon is the primary itself', async () => {
  const p = await project({ topLevel: ROOT });
  fakeClaude(p.root, { status: 'noop' });
  const start = Date.now();
  const at = (minutes: number): Date => new Date(start + minutes * 60_000);
  let daemon: Daemon | undefined;
  /** Stops the running daemon and starts a new one, which records its health at once. */
  const restart = async (minute: number): Promise<Daemon> => {
    await daemon?.['releaseLeader']();
    await new Promise((resolve) => setTimeout(resolve, 5));
    daemon = p.daemon();
    assert.equal(await daemon.acquireLeader(), true);
    await daemon.poll(at(minute));
    return daemon;
  };
  await restart(0);
  await restart(2);
  const third = await restart(4);
  const record = await p.backend.docs.get<{ starts: string[] }>('host-health', third.host);
  assert.equal(record?.value.starts.length, 3, 'each daemon carries the starts its predecessors recorded');
  const [loop, ...others] = await jobsBy(third, 'monitor');
  // At its first poll: a primary whose every run is short is still seen looping.
  assert.equal(others.length, 0);
  assert.equal(loop?.input['event'], 'restarts');
  const fourth = await restart(6);
  for (const minute of [11, 16, 21]) await fourth.poll(at(minute));
  assert.equal((await jobsBy(fourth, 'monitor')).length, 1, 'the loop is one episode across the restarts');
});

test('a health record the daemon could not write is tried again within a minute, and the next one says so', async () => {
  const p = await project({ topLevel: ROOT });
  const daemon = p.daemon();
  assert.equal(await daemon.acquireLeader(), true);
  const start = Date.now();
  const at = (minutes: number): Date => new Date(start + minutes * 60_000);
  const docs = p.backend.docs;
  const replace = docs.replace.bind(docs);
  let failing = true;
  docs.replace = (async (collection: string, key: string, value: unknown, options?: Parameters<typeof replace>[3]) => {
    if (collection === 'host-health' && failing) { failing = false; throw new Error('backend answered 503'); }
    return replace(collection, key, value, options);
  }) as typeof docs.replace;
  await daemon.poll(at(0));
  assert.equal(await docs.get('host-health', daemon.host), undefined);
  await daemon.poll(at(0.5));
  assert.equal(await docs.get('host-health', daemon.host), undefined, 'not before the minute is up');
  await daemon.poll(at(1));
  const record = await docs.get<{ at: string; writeFailedAt?: string }>('host-health', daemon.host);
  assert.equal(record?.value.at, at(1).toISOString());
  assert.equal(record?.value.writeFailedAt, at(0).toISOString());
});

test('a daemon that cannot read the record its predecessor left tries again within a minute, keeping the starts it carries', async () => {
  const p = await project({ topLevel: ROOT });
  const start = Date.now();
  const at = (minutes: number): Date => new Date(start + minutes * 60_000);
  const earlier = p.daemon();
  assert.equal(await earlier.acquireLeader(), true);
  await earlier.poll(at(0));
  await earlier['releaseLeader']();
  await new Promise((resolve) => setTimeout(resolve, 5));
  const daemon = p.daemon();
  assert.equal(await daemon.acquireLeader(), true);
  const docs = p.backend.docs;
  const get = docs.get.bind(docs);
  let failing = true;
  docs.get = (async (collection: string, key: string) => {
    if (collection === 'host-health' && failing) { failing = false; throw new Error('backend answered 503'); }
    return get(collection, key);
  }) as typeof docs.get;
  await daemon.poll(at(2));
  await daemon.poll(at(3));
  const record = await get<{ at: string; starts: string[]; writeFailedAt?: string }>('host-health', daemon.host);
  assert.equal(record?.value.at, at(3).toISOString());
  assert.equal(record?.value.starts.length, 2, 'the earlier start is not lost');
  assert.equal(record?.value.writeFailedAt, at(2).toISOString());
});

test('a daemon whose ticks fail while its health record is due names that in its next record', async () => {
  const p = await project({ topLevel: ROOT });
  const daemon = p.daemon();
  const docs = p.backend.docs;
  const get = docs.get.bind(docs);
  let failing = false;
  docs.get = (async (collection: string, key: string) => {
    if (failing) throw new Error('backend unreachable');
    return get(collection, key);
  }) as typeof docs.get;
  const until = async (done: () => boolean | Promise<boolean>): Promise<void> => {
    const deadline = Date.now() + 10_000;
    while (!(await done())) {
      if (Date.now() > deadline) throw new Error('condition not reached');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  // The state backend goes away just as the next record falls due - between two ticks, so the next one
  // fails at its first read rather than inside a health write, which retries on its own minute instead.
  let dropBackend = false;
  const tick = daemon.tick.bind(daemon);
  daemon.tick = async (now?: Date) => {
    await tick(now);
    if (!dropBackend) return;
    dropBackend = false;
    failing = true;
    daemon['lastHealthRecord'] = 0;
    daemon['lastPoll'] = 0;
  };
  const running = daemon.run();
  try {
    await until(async () => (await get('host-health', daemon.host)) !== undefined);
    dropBackend = true;
    await until(() => p.lines.some((line) => line.includes('tick failed')));
    failing = false;
    await until(async () => (await get<{ writeFailedAt?: string }>('host-health', daemon.host))?.value.writeFailedAt !== undefined);
  } finally {
    // Stopped whatever happened, so a failure ends the test instead of leaving the daemon running.
    failing = false;
    daemon.stop();
    await running;
  }
  const record = await get<{ writeFailedAt?: string; errors: { lastHour: number } }>('host-health', daemon.host);
  assert.ok((record?.value.errors.lastHour ?? 0) >= 1, 'the failed ticks are counted, and the record says why they are not the host\'s');
});

const ROOTED_HOSTS = { topLevel: `${ROOT}\nprimary: vm1`, pools: TWO_HOSTS };

test('a job that fails on a worker goes to that worker\'s own monitor, which runs there and keeps the host for its answer', async () => {
  const p = await project({ ...ROOTED_HOSTS, extraOperations: "      broken: { kind: script, command: 'exit 3', pool: worker-slot }" });
  const wait = { on: 'answer', subject: 'task-w', resume: 'monitor', key: 'k1', input: { event: 'answered' } };
  fakeClaude(p.root, { status: 'needs-input', message: 'restart the service there?', wait });
  const notices: string[] = [];
  const vm1 = p.daemon({ host: 'vm1' });
  const vm2 = p.daemon({ host: 'vm2', herdr: { ...absentHerdr, notify: async (title: string, body: string) => { notices.push(`${title}: ${body}`); } } });
  assert.equal(await vm1.acquireLeader(), true);
  assert.equal(await vm2.acquireLeader(), true);
  await enqueue(vm2.jobs, { project: 'demo', workflow: 'demo', operation: 'broken', subject: 'task-w', input: {}, trigger: { id: 'w1', name: 'test', kind: 'manual' } });
  await pollUntil(vm2, async () => (await jobsBy(vm2, 'monitor')).length > 0);
  const [monitor] = await jobsBy(vm2, 'monitor');
  assert.equal(monitor?.host, 'vm2');
  assert.equal(monitor?.input['runsOn'], 'vm2');
  for (let i = 0; i < 3; i += 1) await vm1.poll();
  assert.notEqual((await vm1.jobs.get(monitor!.id))?.run?.host, 'vm1', 'the primary leaves a worker\'s monitor to it');
  await pollUntil(vm2, async () => (await vm2.jobs.get(monitor!.id))?.status === 'needs-input');
  assert.equal((await vm2.jobs.get(monitor!.id))?.run?.host, 'vm2');
  const notice = (await p.backend.docs.list<InboxItem>(ROOT_INBOX_COLLECTION)).find((item) => item.key.startsWith('q:'));
  assert.match(notice?.value.text ?? '', /restart the service there\?/);
  const resumed = await fireTrigger(p.manifest, vm1.jobs, vm1.waits, { workflow: 'root', name: 'answer', subject: 'task-w', key: 'k1', input: { answer: 'yes' } });
  assert.equal(resumed.resumed.length, 1);
  assert.equal((await vm1.jobs.get(resumed.resumed[0]!.jobId))?.host, 'vm2', 'the answer resumes the monitor on the host that asked');
  assert.equal(notices.length, 0, 'a question reaches the person through the inbox alone');
});

test('a worker\'s monitor result reaches the inbox and the worker\'s terminal; the primary\'s reaches the inbox alone', async () => {
  const p = await project({ ...ROOTED_HOSTS, extraOperations: "      broken: { kind: script, command: 'exit 3', pool: worker-slot }\n      broken-here: { kind: script, command: 'exit 3', pool: host-slot }" });
  fakeClaude(p.root, { status: 'done', message: 'cleaned the run directories' });
  const notices: string[] = [];
  const primaryNotices: string[] = [];
  const vm1 = p.daemon({ host: 'vm1', herdr: { ...absentHerdr, notify: async (title: string, body: string) => { primaryNotices.push(`${title}: ${body}`); } } });
  const vm2 = p.daemon({ host: 'vm2', herdr: { ...absentHerdr, notify: async (title: string, body: string) => { notices.push(`${title}: ${body}`); } } });
  assert.equal(await vm1.acquireLeader(), true);
  assert.equal(await vm2.acquireLeader(), true);
  await enqueue(vm2.jobs, { project: 'demo', workflow: 'demo', operation: 'broken', subject: 'task-n', input: {}, trigger: { id: 'n1', name: 'test', kind: 'manual' } });
  await pollUntil(vm2, async () => (await jobsBy(vm2, 'monitor')).some((job) => job.status === 'done'));
  const inbox = (await p.backend.docs.list<InboxItem>(ROOT_INBOX_COLLECTION)).map((item) => item.value.text);
  assert.ok(inbox.includes('monitor done on task-n (vm2): cleaned the run directories'), inbox.join('\n'));
  assert.deepEqual(notices, ['operator: monitor on vm2: monitor done on task-n (vm2): cleaned the run directories']);
  await enqueue(vm1.jobs, { project: 'demo', workflow: 'demo', operation: 'broken-here', subject: 'task-p', input: {}, trigger: { id: 'p1', name: 'test', kind: 'manual' } });
  await pollUntil(vm1, async () => (await jobsBy(vm1, 'monitor', 'task-p')).some((job) => job.status === 'done'));
  assert.ok((await p.backend.docs.list<InboxItem>(ROOT_INBOX_COLLECTION)).some((item) => item.value.text === 'monitor done on task-p: cleaned the run directories'));
  assert.deepEqual(primaryNotices, [], 'the primary\'s monitor reports through the communication session alone');
});

test('a host\'s own monitor that does not start within stuckAfter moves to the primary\'s, saying where it came from', async () => {
  const p = await project(ROOTED_HOSTS);
  fakeClaude(p.root, { status: 'noop' });
  const vm1 = p.daemon({ host: 'vm1' });
  assert.equal(await vm1.acquireLeader(), true);
  const raised = await raiseEvent(vm1.jobs, p.manifest, { name: 'disk-low', id: 'd1', subject: 'host-vm2', detail: { host: 'vm2' }, host: 'vm2' });
  await vm1.poll();
  assert.equal((await vm1.jobs.get(raised!.id))?.host, 'vm2', 'a worker\'s monitor is left to it while it may still start');
  await vm1.poll(new Date(Date.now() + 2 * 3_600_000));
  const moved = await vm1.jobs.get(raised!.id);
  assert.equal(moved?.host, undefined);
  assert.equal(moved?.input['movedFrom'], 'vm2');
  assert.equal(moved?.input['runsOn'], 'vm1');
  assert.ok(moved?.history.some((entry) => entry.event === 'moved to the primary'));
  await pollUntil(vm1, async () => (await vm1.jobs.get(raised!.id))?.status === 'noop');
  assert.equal((await vm1.jobs.get(raised!.id))?.run?.host, 'vm1');
});

test('a stuck job bound to a worker\'s slot goes to that worker\'s monitor, unless the worker went silent', async () => {
  const p = await project({ ...ROOTED_HOSTS, extraOperations: "      remote: { kind: script, command: 'true', pool: worker-slot }" });
  fakeClaude(p.root, { status: 'noop' });
  const vm1 = p.daemon({ host: 'vm1' });
  assert.equal(await vm1.acquireLeader(), true);
  await enqueue(vm1.jobs, { project: 'demo', workflow: 'demo', operation: 'remote', subject: 'bound', input: {}, member: 'r1', trigger: { id: 'r1', name: 'test', kind: 'manual' } });
  await enqueue(vm1.jobs, { project: 'demo', workflow: 'demo', operation: 'remote', subject: 'unbound', input: {}, trigger: { id: 'r2', name: 'test', kind: 'manual' } });
  await vm1.poll(new Date(Date.now() + 2 * 3_600_000));
  const bySubject = new Map((await jobsBy(vm1, 'monitor')).map((job) => [job.subject, job]));
  assert.equal(bySubject.get('bound')?.host, 'vm2');
  assert.equal(bySubject.get('bound')?.input['runsOn'], 'vm2');
  assert.equal(bySubject.get('unbound')?.host, undefined, 'a job no member binds is the primary\'s to look at');
  assert.equal(bySubject.get('unbound')?.input['runsOn'], 'vm1');
  await p.backend.docs.create('host-health-episodes', 'host-silent.vm2', { host: 'vm2', name: 'host-silent', since: new Date().toISOString() });
  await enqueue(vm1.jobs, { project: 'demo', workflow: 'demo', operation: 'remote', subject: 'silent', input: {}, member: 'r1', trigger: { id: 'r3', name: 'test', kind: 'manual' } });
  await vm1.poll(new Date(Date.now() + 5 * 3_600_000));
  const silent = (await jobsBy(vm1, 'monitor')).find((job) => job.subject === 'silent');
  assert.equal(silent?.host, undefined, 'a silent worker\'s monitor would never start');
});

test('a worker\'s errors go to its own monitor, its silence to the primary\'s', async () => {
  const p = await project(ROOTED_HOSTS);
  fakeClaude(p.root, { status: 'noop' });
  const vm1 = p.daemon({ host: 'vm1' });
  const vm2 = p.daemon({ host: 'vm2' });
  assert.equal(await vm1.acquireLeader(), true);
  assert.equal(await vm2.acquireLeader(), true);
  const start = Date.now();
  const at = (minutes: number): Date => new Date(start + minutes * 60_000);
  const tally = vm2['errorTally'];
  for (const minute of [0, 5, 10, 15, 20]) {
    if (minute > 0) tally.record('observing a running job failed', at(minute - 3).getTime());
    await vm2.poll(at(minute));
    await vm1.poll(at(minute));
  }
  const errors = (await jobsBy(vm1, 'monitor')).find((job) => job.input['event'] === 'errors');
  assert.equal(errors?.input['host'], 'vm2');
  assert.equal(errors?.host, 'vm2');
  assert.equal(errors?.input['runsOn'], 'vm2');
  for (const minute of [25, 30, 35, 40, 45]) await vm1.poll(at(minute));
  const silent = (await jobsBy(vm1, 'monitor')).find((job) => job.input['event'] === 'host-silent');
  assert.equal(silent?.input['host'], 'vm2');
  assert.equal(silent?.host, undefined);
  assert.equal(silent?.input['runsOn'], 'vm1');
});

test('a worker reports the primary gone quiet to its own monitor, once per silence, and judges nothing else of it', async () => {
  const p = await project(ROOTED_HOSTS);
  fakeClaude(p.root, { status: 'noop' });
  const vm1 = p.daemon({ host: 'vm1' });
  const vm2 = p.daemon({ host: 'vm2' });
  assert.equal(await vm1.acquireLeader(), true);
  assert.equal(await vm2.acquireLeader(), true);
  const start = Date.now();
  const at = (minutes: number): Date => new Date(start + minutes * 60_000);
  // The primary logs errors in three spans: its own judgement of its record is its own affair.
  const tally = vm1['errorTally'];
  for (const minute of [0, 5, 10]) {
    tally.record('observing a running job failed', at(minute + 1).getTime());
    await vm1.poll(at(minute));
    await vm2.poll(at(minute));
  }
  const workerEvents = async () => (await jobsBy(vm2, 'monitor')).filter((job) => job.host === 'vm2');
  assert.equal((await workerEvents()).length, 0, 'a primary that keeps writing is fine');
  for (const minute of [15, 20, 25, 30]) await vm2.poll(at(minute));
  const [silent, ...others] = await workerEvents();
  assert.equal(others.length, 0);
  assert.equal(silent?.input['event'], 'host-silent');
  assert.equal(silent?.input['host'], 'vm1');
  assert.equal(silent?.subject, 'host-vm1');
  assert.equal(silent?.input['runsOn'], 'vm2');
  for (const minute of [35, 40]) await vm2.poll(at(minute));
  assert.equal((await workerEvents()).length, 1, 'one silence is reported once');
  for (const minute of [45, 50]) { await vm1.poll(at(minute)); await vm2.poll(at(minute)); }
  assert.equal(await p.backend.docs.get('host-health-episodes', 'host-silent.vm1'), undefined, 'the silence ended once the primary wrote again');
  for (const minute of [55, 60, 65, 70]) await vm2.poll(at(minute));
  assert.equal((await workerEvents()).length, 2, 'a new silence is a new event');
});

test('a worker\'s monitor runs beside the primary\'s, and one at a time on that worker', async () => {
  const p = await project(ROOTED_HOSTS);
  const bin = join(p.root, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nsleep 2\nprintf '%s' '${JSON.stringify({ contract: 1, status: 'noop' })}' > "$OPERATOR_RESULT"\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  process.env['PATH'] = `${bin}:${process.env['PATH'] ?? ''}`;
  const vm1 = p.daemon({ host: 'vm1' });
  const vm2 = p.daemon({ host: 'vm2' });
  assert.equal(await vm1.acquireLeader(), true);
  assert.equal(await vm2.acquireLeader(), true);
  const primary = await raiseEvent(vm1.jobs, p.manifest, { name: 'check', id: 'p1', subject: 'a', detail: {} });
  const first = await raiseEvent(vm1.jobs, p.manifest, { name: 'check', id: 'w1', subject: 'b', detail: {}, host: 'vm2' });
  const second = await raiseEvent(vm1.jobs, p.manifest, { name: 'check', id: 'w2', subject: 'c', detail: {}, host: 'vm2' });
  for (let i = 0; i < 5; i += 1) { await vm1.poll(); await vm2.poll(); }
  const status = async (id: string | undefined) => (await vm1.jobs.get(id ?? ''))?.status;
  assert.equal(await status(primary?.id), 'running');
  const running = [await status(first?.id), await status(second?.id)];
  assert.deepEqual(running.sort(), ['queued', 'running'], 'one monitor at a time on the worker');
  await pollUntil(vm2, async () => (await status(first?.id)) === 'noop' && (await status(second?.id)) === 'noop');
});
