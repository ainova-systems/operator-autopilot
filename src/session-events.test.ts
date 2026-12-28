import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Daemon } from './daemon.ts';
import { HerdrRefusal, type Herdr, type HerdrPane } from './herdr.ts';
import { enqueue, type JobRecord } from './jobs.ts';
import { parseManifest, type WorkspaceMember } from './manifest.ts';
import { ROOT_INBOX_COLLECTION, ROOT_SESSIONS_COLLECTION } from './root.ts';
import { EVENT_LIMITS, eventKey, eventLine, parseEvents, SESSION_EVENTS_COLLECTION, type EventRecord } from './session-events.ts';
import { SUBJECT_TABS_COLLECTION, TABS_COLLECTION } from './subject-tabs.ts';
import { absentHerdr, createTestProject, pollUntil, type TestProject } from './test-support/project.ts';

const projects: TestProject[] = [];
after(async () => { for (const p of projects) await p.cleanup(); });

const LINK = 'https://example.com/changes/7#c1';
const HOUR = 3_600_000;
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
const event = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id, branch: 'feature/export', kind: 'review-comment', link: LINK, at: ago(60_000), ...extra });
const LINE = `[operator event] review-comment 'feature/export' '${LINK}'`;

const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

async function checkout(p: TestProject, name: string, branch: string): Promise<string> {
  const dir = join(p.root, name);
  await mkdir(join(dir, 'sub'), { recursive: true });
  git(dir, 'init', '-q', '-b', branch);
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'Start');
  return dir;
}

/** The demo project with the manual slot `mine`, its checkout on feature/export. */
async function project(workspaces = '      mine: { manual: true, events: session, cwd: checkout }'): Promise<TestProject & { slot: string }> {
  const p = await createTestProject({
    pools: '  hand:\n    workspaces:\n' + workspaces + '\n',
    extraOperations: '      publish: { kind: script, command: node scripts/publish.mjs }',
  });
  p.manifest.terminal = 'herdr';
  projects.push(p);
  await writeFile(join(p.root, 'scripts', 'publish.mjs'), [
    "import { describeIfAsked, readInput, writeResult } from './lib.mjs';",
    'describeIfAsked();',
    'writeResult(readInput().input.result);',
  ].join('\n'));
  return Object.assign(p, { slot: await checkout(p, 'checkout', 'feature/export') });
}

interface Terminal { panes: HerdrPane[] | undefined; typed: [string, string][]; notified: number; herdr: Herdr }

/** A terminal that shows `panes` and records what is typed; undefined panes are no answer. */
function terminal(panes: HerdrPane[] | undefined, extra: Partial<Herdr> = {}): Terminal {
  const t: Terminal = { panes, typed: [], notified: 0, herdr: absentHerdr };
  t.herdr = {
    ...absentHerdr,
    listPanes: async () => t.panes,
    runInPane: async (pane, line) => { t.typed.push([pane, line]); },
    notify: async () => { t.notified += 1; },
    ...extra,
  };
  return t;
}

const session = (paneId: string, cwd: string, status = 'idle', extra: Partial<HerdrPane> = {}): HerdrPane => ({ paneId, cwd, agent: 'claude', status, ...extra });

async function lead(p: TestProject, options: Parameters<TestProject['daemon']>[0]): Promise<Daemon> {
  const daemon = p.daemon(options);
  assert.equal(await daemon.acquireLeader(), true);
  return daemon;
}

let published = 0;
/** Runs one operation that returns these events and waits until its result is applied. */
async function publish(daemon: Daemon, events: unknown): Promise<JobRecord> {
  published += 1;
  const { id } = await enqueue(daemon.jobs, { project: 'demo', workflow: 'demo', operation: 'publish', subject: '', input: { result: { contract: 1, status: 'done', events } }, trigger: { id: 'publish-' + published, name: 'test', kind: 'manual' } });
  await pollUntil(daemon, async () => (await daemon.jobs.get(id))?.status === 'done');
  const job = await daemon.jobs.get(id);
  assert.ok(job);
  return job;
}

const polls = async (daemon: Daemon, count = 2): Promise<void> => { for (let i = 0; i < count; i += 1) await daemon.poll(); };
const record = async (p: TestProject, id: string): Promise<EventRecord | undefined> => (await p.backend.docs.get<EventRecord>(SESSION_EVENTS_COLLECTION, eventKey(id)))?.value;
const skipped = (p: TestProject, id: string): string[] => p.lines.filter((line) => line.includes(' INFO ') && line.includes('skipped an event') && line.includes('event=' + id + ' '));

test('a new event is typed once into the idle session of the slot with its branch, across polls and a restart', async () => {
  const p = await project();
  const t = terminal([session('p0', p.root), session('p1', join(p.slot, 'sub')), session('p2', p.slot, 'done')]);
  const daemon = await lead(p, { herdr: t.herdr });
  await publish(daemon, [event('e1')]);
  await polls(daemon);
  assert.deepEqual(t.typed, [['p1', LINE]], 'the first session listed in the slot, and only that one');
  assert.ok(p.lines.some((line) => line.includes(' INFO ') && line.includes('typed an event into the session of its slot') && line.includes('event=e1') && line.includes('member=mine')));
  await publish(daemon, [event('e1')]);
  await p.backend.locks.release('leader');
  const restarted = await lead(p, { herdr: t.herdr });
  await publish(restarted, [event('e1')]);
  await polls(restarted);
  assert.equal(t.typed.length, 1);
  assert.equal((await record(p, 'e1'))?.state, 'delivered');
});

test('without an agent session the event is over: a session opened later gets nothing, and nobody is told', async () => {
  const p = await project();
  // herdr still names the agent of p3, but its shell holds the pane again.
  for (const panes of [[], [{ paneId: 'p1', cwd: p.slot, status: 'unknown' }], [session('p3', p.slot)]] as HerdrPane[][]) {
    const id = 'none-' + (panes[0]?.paneId ?? '0');
    const t = terminal(panes, { atShell: async (pane) => pane === 'p3' });
    const daemon = await lead(p, { herdr: t.herdr });
    await publish(daemon, [event(id)]);
    t.panes = [session('p9', p.slot)];
    await publish(daemon, [event(id)]);
    await polls(daemon);
    assert.deepEqual(t.typed, [], id);
    assert.equal(t.notified, 0);
    assert.equal((await record(p, id))?.state, 'ended');
    assert.equal(skipped(p, id).length, 1);
    await p.backend.locks.release('leader');
  }
  assert.deepEqual(await p.backend.docs.list(ROOT_INBOX_COLLECTION), []);
});

test('an event waits while its session is working, blocked or unknown, and is typed once it is idle or done', async () => {
  const p = await project();
  const t = terminal([session('p1', p.slot, 'working')]);
  const daemon = await lead(p, { herdr: t.herdr });
  await publish(daemon, [event('w1')]);
  for (const status of ['working', 'blocked', 'unknown']) {
    // A second session that is free does not take it: the first one listed was chosen.
    t.panes = [session('p1', p.slot, status), session('p2', p.slot)];
    await polls(daemon);
    assert.deepEqual(t.typed, [], status);
  }
  t.panes = [session('p1', p.slot, 'done')];
  await polls(daemon);
  assert.deepEqual(t.typed, [['p1', LINE]]);
});

test('an event ends silently when its session closes, is replaced in its pane, or leaves the branch before it was free', async () => {
  const p = await project();
  const t = terminal([]);
  const daemon = await lead(p, { herdr: t.herdr });
  const busy = [session('p1', p.slot, 'working', { session: 's1' })];
  const free = session('p1', p.slot, 'idle', { session: 's1' });
  for (const [id, next] of [['closed', [session('p2', p.slot)]], ['replaced', [{ ...free, session: 's2' }]], ['shell', [{ paneId: 'p1', cwd: p.slot, status: 'unknown' }]]] as [string, HerdrPane[]][]) {
    t.panes = busy;
    await publish(daemon, [event(id)]);
    t.panes = next;
    await polls(daemon);
    t.panes = [free];
    await polls(daemon);
    assert.equal((await record(p, id))?.state, 'ended', id);
  }
  t.panes = busy;
  await publish(daemon, [event('moved')]);
  git(p.slot, 'checkout', '-q', '-b', 'feature/next');
  t.panes = [free];
  await polls(daemon);
  assert.match((await record(p, 'moved'))?.reason ?? '', /another branch/);
  assert.deepEqual(t.typed, []);
  assert.equal(t.notified, 0);
});

test('a terminal that does not answer is not a closed session: the event waits, for at most 24 hours', async () => {
  const p = await project();
  const t = terminal(undefined);
  const daemon = await lead(p, { herdr: t.herdr });
  await publish(daemon, [event('n1')]);
  await polls(daemon);
  assert.equal((await record(p, 'n1'))?.state, 'open');
  t.panes = [session('p1', p.slot, 'working')];
  await polls(daemon);
  t.panes = undefined;
  await polls(daemon);
  t.panes = [session('p1', p.slot)];
  await polls(daemon);
  assert.deepEqual(t.typed, [['p1', LINE]]);
  t.panes = undefined;
  await publish(daemon, [event('n2')]);
  await daemon.events.deliver(new Date(Date.now() + 25 * HOUR));
  assert.match((await record(p, 'n2'))?.reason ?? '', /24 hours/);
});

test('the runtime\'s own panes are no person\'s session: a running job, a kept tab, a per-subject tab, a root session', async () => {
  const p = await project();
  const own = ['job', 'kept', 'subject', 'root'];
  const t = terminal(own.map((pane) => session(pane, p.slot)));
  const daemon = await lead(p, { herdr: t.herdr, host: 'h1' });
  const { docs } = p.backend;
  await docs.create(TABS_COLLECTION, 'kept', { tabId: 'k', paneId: 'kept', host: 'h1', jobId: 'j', since: ago(0) });
  await docs.create(SUBJECT_TABS_COLLECTION, 'subject', { paneId: 'subject', tabId: 's', host: 'h1', jobId: 'j', runDir: '', workflow: 'demo', subject: 'x', operation: 'work', updatedAt: ago(0) });
  await docs.create(ROOT_SESSIONS_COLLECTION, 'communication', { paneId: 'root', tabId: 'r', host: 'h1' });
  await docs.create('jobs', 'running-one', { id: 'running-one', status: 'running', run: { host: 'h1', runDir: '', placement: { kind: 'herdr', paneId: 'job' } } });
  await daemon.events.apply({ id: 'j', operation: 'publish' }, [event('o1')]);
  await daemon.events.deliver(new Date());
  assert.deepEqual(t.typed, []);
  assert.equal((await record(p, 'o1'))?.state, 'ended');
  // The same pane id on another host's terminal names another pane.
  await docs.replace(ROOT_SESSIONS_COLLECTION, 'communication', { paneId: 'root', tabId: 'r', host: 'h2' });
  await daemon.events.apply({ id: 'j', operation: 'publish' }, [event('o2')]);
  await daemon.events.deliver(new Date());
  assert.deepEqual(t.typed, [['root', LINE]]);
});

test('an event no slot has checked out, a detached slot, an old event and a member without the flag all deliver nothing', async () => {
  const p = await project();
  const t = terminal([session('p1', p.slot)]);
  const daemon = await lead(p, { herdr: t.herdr });
  await publish(daemon, [event('other', { branch: 'feature/other' }), event('old', { at: ago(25 * HOUR) })]);
  await publish(daemon, [event('old', { at: ago(25 * HOUR) })]);
  assert.equal((await record(p, 'other'))?.state, 'ended');
  assert.equal(await record(p, 'old'), undefined);
  assert.equal(skipped(p, 'old').length, 1, 'logged once, however often it returns');
  git(p.slot, 'checkout', '-q', '--detach');
  await publish(daemon, [event('detached'), event('head', { branch: 'HEAD' })]);
  assert.equal((await record(p, 'detached'))?.state, 'ended');
  git(p.slot, 'checkout', '-q', 'feature/export');
  const pool = p.manifest.pools.get('hand');
  const member = (pool?.kind === 'workspaces' ? pool.members[0] : undefined) as WorkspaceMember;
  delete member.events;
  const job = await publish(daemon, [event('off'), 'not an event']);
  assert.equal(await record(p, 'off'), undefined);
  assert.ok(!job.history.some((entry) => entry.event === 'events dropped'), 'without the flag the field is not read');
  assert.deepEqual(t.typed, []);
});

test('a session in another member\'s directory inside the slot belongs to that member', async () => {
  const p = await project('      mine: { manual: true, events: session, cwd: checkout }\n      inner: { manual: true, cwd: checkout/inner }');
  await mkdir(join(p.slot, 'inner'));
  const t = terminal([session('p1', join(p.slot, 'inner'))]);
  const daemon = await lead(p, { herdr: t.herdr });
  await publish(daemon, [event('i1')]);
  assert.deepEqual(t.typed, []);
});

test('several events for one session go one a poll, oldest first, each after a new reading of the session', async () => {
  const p = await project();
  const t = terminal([session('p1', p.slot)]);
  const daemon = await lead(p, { herdr: t.herdr });
  await daemon.events.apply({ id: 'j', operation: 'publish' }, ['a', 'b'].map((kind) => event(kind, { kind })));
  await daemon.events.deliver(new Date());
  assert.deepEqual(t.typed.map(([, line]) => line.split(' ')[2]), ['a']);
  t.panes = [session('p1', p.slot, 'working')];
  await daemon.events.deliver(new Date());
  assert.equal(t.typed.length, 1);
  t.panes = [session('p1', p.slot)];
  await daemon.events.deliver(new Date());
  assert.deepEqual(t.typed.map(([, line]) => line.split(' ')[2]), ['a', 'b']);
});

test('a host without the branch does not end an event another host delivers, and two hosts never both type it', async () => {
  const p = await project('      a: { manual: true, events: session, host: h1, cwd: other }\n      b: { manual: true, events: session, host: h2, cwd: checkout }\n      c: { manual: true, events: session, host: h3, cwd: checkout }');
  p.manifest.primary = 'h1';
  await checkout(p, 'other', 'main');
  const [t1, t2, t3] = [terminal([session('p1', join(p.root, 'other'))]), terminal([session('p1', p.slot)]), terminal([session('p1', p.slot)])];
  const h1 = await lead(p, { herdr: t1.herdr, host: 'h1' });
  await publish(h1, [event('m1'), event('m2', { branch: 'feature/other' })]);
  await polls(h1);
  assert.equal((await record(p, 'm1'))?.state, 'open');
  assert.deepEqual((await record(p, 'm1'))?.passed, ['h1']);
  const h2 = await lead(p, { herdr: t2.herdr, host: 'h2' });
  const h3 = await lead(p, { herdr: t3.herdr, host: 'h3' });
  await Promise.all([h2.poll(), h3.poll()]);
  await Promise.all([h1.poll(), h2.poll(), h3.poll()]);
  assert.deepEqual(t1.typed, []);
  assert.deepEqual([...t2.typed, ...t3.typed], [['p1', LINE]]);
  assert.equal((await record(p, 'm2'))?.state, 'ended', 'over once every host with such a slot looked');
});

test('a call the terminal fails is not repeated, because the line may have arrived; a refused blocked session is waited for', async () => {
  const p = await project();
  let failure: Error | undefined = new Error('timed out with ' + LINK);
  const calls: string[] = [];
  const t = terminal([session('p1', p.slot)], { runInPane: async (_pane, line) => { calls.push(line); if (failure) throw failure; } });
  const daemon = await lead(p, { herdr: t.herdr });
  await publish(daemon, [event('f1')]);
  await polls(daemon);
  assert.equal(calls.length, 1);
  assert.equal((await record(p, 'f1'))?.state, 'ended');
  assert.ok(p.lines.some((line) => line.includes(' WARN ') && line.includes('event=f1') && line.includes('may have arrived')));
  failure = new HerdrRefusal('blocked', 'it is blocked');
  await daemon.events.apply({ id: 'j', operation: 'publish' }, [event('f2')]);
  await daemon.events.deliver(new Date());
  assert.equal((await record(p, 'f2'))?.state, 'open');
  failure = undefined;
  await polls(daemon);
  assert.equal(calls.length, 3);
  assert.equal((await record(p, 'f2'))?.state, 'delivered');
});

test('an invalid event is dropped on its own: the valid one is typed, the job is done and its history says why', async () => {
  const p = await project();
  const t = terminal([session('p1', p.slot)]);
  const daemon = await lead(p, { herdr: t.herdr });
  const job = await publish(daemon, [event('v1'), event('v2', { link: 'secret words' })]);
  assert.equal(job.status, 'done');
  const history = job.history.find((entry) => entry.event === 'events dropped')?.detail ?? '';
  assert.match(history, /^1 event\(s\) dropped: events\[1\]\.link: expected an http\(s\) URL/);
  assert.ok(!history.includes('secret'));
  assert.deepEqual(t.typed, [['p1', LINE]]);
});

test('on hc a session is the program that reports a status, whether or not it names itself', async () => {
  const p = await project();
  p.manifest.terminal = 'hc';
  // Started directly, the agent is the terminal's first program, which reads as its shell.
  const t = terminal([{ paneId: 't1', cwd: p.slot, status: 'unknown' }, { paneId: 'vm/t2', cwd: p.slot, status: 'idle' }, { paneId: 't3', cwd: p.slot, status: 'idle' }], { atShell: async () => true });
  const daemon = await lead(p, { herdr: t.herdr });
  await publish(daemon, [event('h1')]);
  assert.deepEqual(t.typed, [['t3', LINE]]);
});

test('each rule of an event is judged on its own, and the reason names the place, never the value', () => {
  const now = new Date('2026-12-20T12:00:00Z');
  const good = { id: 'e', branch: 'feature/x#1', kind: 'checks-failed', link: 'http://example.com/a?b=c&d', at: '2026-12-20T13:00:00+02:00' };
  assert.deepEqual(parseEvents([{ ...good, text: 'ignored' }], now), { events: [good], dropped: [] });
  assert.equal(eventLine(good), `[operator event] checks-failed 'feature/x#1' 'http://example.com/a?b=c&d'`);
  const bad: [string, unknown][] = [
    ['id', ''], ['id', 'x'.repeat(201)], ['id', 'a\nb'], ['branch', ''], ['branch', 'a b'], ['branch', 'a' + String.fromCodePoint(0x202e) + 'b'], ['branch', 7], ['branch', "it's"],
    ['kind', 'Review'], ['kind', 'two words'], ['kind', 'a--b'], ['kind', 'x'.repeat(41)],
    ['link', 'ftp://example.com'], ['link', 'example.com/x'], ['link', 'https://'], ['link', 'https://example.com/a b'], ['link', 'https://example.com/\n'], ['link', 'https://example.com/' + 'x'.repeat(2000)], ['link', "https://example.com/it's"],
    ['at', 'yesterday'], ['at', '2026-12-20'], ['at', '2026-12-20T12:00:00'], ['at', '2026-12-20T14:00:00Z'],
  ];
  for (const [key, value] of bad) {
    const { events, dropped } = parseEvents([{ ...good, [key]: value }], now);
    assert.deepEqual(events, [], key + ' ' + String(value));
    assert.ok(dropped[0]?.startsWith('events[0].' + key + ': '), dropped[0]);
  }
  assert.deepEqual(parseEvents({}, now).dropped, ['events: expected an array']);
  const many = parseEvents(Array.from({ length: EVENT_LIMITS.perResult + 2 }, () => good), now);
  assert.equal(many.events.length, EVENT_LIMITS.perResult);
  assert.deepEqual(many.dropped, ['events: 2 beyond the first 100 dropped']);
});

test('a shell that gets the line by accident runs nothing from the branch or the link', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'session-events-sh-'));
  try {
    /** The files a real shell leaves behind when the line reaches it. */
    const ran = async (line: string): Promise<string[]> => {
      const { error } = spawnSync('sh', { cwd: dir, input: line + '\n', encoding: 'utf8' });
      assert.equal(error, undefined);
      const files = await readdir(dir);
      for (const file of files) await rm(join(dir, file));
      return files;
    };
    const touch = 'touch${IFS}ran';
    for (const hostile of [';' + touch, '|' + touch, '&' + touch, '&&' + touch + ';' + touch, '$(' + touch + ')', '`' + touch + '`', '>ran']) {
      const link = 'https://example.com/x' + hostile;
      assert.deepEqual(await ran('true ' + link), ['ran'], 'typed bare, this value runs: ' + hostile);
      for (const extra of [{ branch: 'x' + hostile }, { link }]) {
        const { events, dropped } = parseEvents([event('s', extra)]);
        assert.deepEqual(dropped, []);
        for (const parsed of events) assert.deepEqual(await ran(eventLine(parsed)), [], JSON.stringify(extra));
        assert.equal(events.length, 1);
      }
      // The one character that would end the quotes never gets that far.
      for (const extra of [{ branch: "x'" + hostile }, { link: "https://example.com/x'" + hostile }]) assert.deepEqual(parseEvents([event('q', extra)]).events, []);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a link with & is typed unchanged, and a single quote drops its event with the reason in the history', async () => {
  const p = await project();
  const t = terminal([session('p1', p.slot)]);
  const daemon = await lead(p, { herdr: t.herdr });
  const link = 'https://example.com/changes?id=7&tab=checks#c1';
  const job = await publish(daemon, [event('a1', { link }), event('a2', { link: "https://example.com/it's" }), event('a3', { branch: "it's" })]);
  assert.equal(job.status, 'done');
  assert.deepEqual(t.typed, [['p1', `[operator event] review-comment 'feature/export' '${link}'`]]);
  const history = job.history.find((entry) => entry.event === 'events dropped')?.detail ?? '';
  assert.match(history, /^2 event\(s\) dropped: events\[1\]\.link: .*single quote.*; events\[2\]\.branch: .*single quote/);
  assert.ok(!history.includes("it's"));
});

test('the manifest takes events: session on a manual member or group, and names the key otherwise', () => {
  const read = (member: string) => parseManifest('contract: 1\nproject: demo\nstate: { provider: file, dir: /tmp/x }\nworkflows:\n  demo:\n    operations:\n      noop: { kind: script, command: \'true\' }\npools:\n  p:\n    workspaces:\n      m: ' + member + '\n', '/repo/operator.yaml').manifest.pools.get('p');
  const group = read('{ count: 2, manual: true, events: session }');
  assert.deepEqual(group?.kind === 'workspaces' ? group.members.map((member) => [member.name, member.events]) : [], [['m1', 'session'], ['m2', 'session']]);
  const plain = read('{ manual: true }');
  assert.ok(plain?.kind === 'workspaces' && plain.members.every((member) => !('events' in member)));
  assert.throws(() => read('{ events: session }'), /pools\.p\.workspaces\.m\.events: events: session needs manual: true/);
  assert.throws(() => read('{ manual: false, events: session }'), /m\.events: events: session needs manual: true/);
  for (const value of ['true', 'notes', '']) assert.throws(() => read('{ manual: true, events: ' + value + ' }'), /m\.events: expected session/);
});
