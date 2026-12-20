import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { SUBJECT_TABS_COLLECTION, type Daemon, type SubjectTab } from './daemon.ts';
import { HOST_HEALTH_COLLECTION, type HostHealth } from './health.ts';
import { enqueue, type JobRecord } from './jobs.ts';
import { CLI_ENTRY } from './launch.ts';
import { parseManifest } from './manifest.ts';
import { parseResult } from './contract.ts';
import { HOLD_GROUPS_LIMIT, releaseSlot, SLOT_HOLDS_COLLECTION, SLOT_RELEASES_COLLECTION, slotHeldBy, type PinKind, type SlotPin, type SlotPins, type SlotRelease, type SubjectHold } from './slot-holds.ts';
import { EXTRA_SLOTS_COLLECTION, type ExtraSlot } from './slots.ts';
import { buildStatus, statusText } from './status.ts';
import { createTestProject, pollUntil, type TestProject } from './test-support/project.ts';
import { fireTrigger } from './triggers.ts';

const run = promisify(execFile);
const projects: TestProject[] = [];
after(async () => { for (const p of projects) await p.cleanup(); });

// `two` holds nothing durable; `held` keeps a member for its subject; `hand` has a manual member.
const POOLS = [
  '  two:',
  '    workspaces: [w1, w2]',
  '  held:',
  '    hold: subject',
  '    workspaces: [h1, h2]',
  '  hand:',
  '    workspaces:',
  '      m1: { manual: true }',
  '      m2: {}',
].join('\n') + '\n';
const OPERATIONS = [
  '      pair: { kind: agent, engine: command, command: node scripts/fake-agent.mjs, pool: two, timeout: 30m }',
  '      keep: { kind: agent, engine: command, command: node scripts/fake-agent.mjs, pool: held, timeout: 30m }',
  '      byhand: { kind: agent, engine: command, command: node scripts/fake-agent.mjs, pool: hand, timeout: 30m }',
  '      intake: { kind: script, command: node scripts/slot.mjs, pool: held }',
  '      ender: { kind: script, command: node scripts/slot.mjs }',
].join('\n');
// Records its input, then answers as its input asks: fail, move the slot (`to`), end subjects (`end`).
const SLOT_SCRIPT = [
  "import { writeFileSync } from 'node:fs';",
  "import { join } from 'node:path';",
  "import { dataDir, describeIfAsked, readInput, writeResult } from './lib.mjs';",
  'describeIfAsked();',
  'const input = readInput();',
  "writeFileSync(join(dataDir(), 'done', input.subject + '.input.json'), JSON.stringify(input));",
  'const ask = input.input;',
  "if (ask.fail) writeResult({ status: 'failed', failure: { reason: 'demo failure', retryable: false }, ...(ask.to ? { slotSubject: ask.to } : {}), ...(ask.end ? { endSubjects: ask.end } : {}) });",
  "else writeResult({ status: 'done', ...(ask.to ? { slotSubject: ask.to } : {}), ...(ask.end ? { endSubjects: ask.end } : {}) });",
].join('\n') + '\n';
const LATER = (): string => new Date(Date.now() + 3_600_000).toISOString();

async function setup(): Promise<{ p: TestProject; daemon: Daemon }> {
  const p = await createTestProject({ pools: POOLS, extraOperations: OPERATIONS });
  projects.push(p);
  await writeFile(join(p.root, 'scripts', 'slot.mjs'), SLOT_SCRIPT);
  const daemon = p.daemon();
  assert.equal(await daemon.acquireLeader(), true);
  return { p, daemon };
}

let triggers = 0;
async function job(daemon: Daemon, operation: string, subject: string, extra: { member?: string; notBefore?: string; input?: Record<string, unknown> } = {}): Promise<string> {
  triggers += 1;
  const { input = { seconds: 1 }, ...rest } = extra;
  const { id } = await enqueue(daemon.jobs, { project: 'demo', workflow: 'demo', operation, subject, input, trigger: { id: 't' + triggers, name: 'test', kind: 'manual' }, ...rest });
  return id;
}

async function openWait(daemon: Daemon, subject: string, member: string, resume = 'pair'): Promise<string> {
  triggers += 1;
  return (await daemon.waits.open('demo', 'demo', 'j-asked-' + triggers, 1, { on: 'go-on', subject, resume, input: { seconds: 1 }, member })).id;
}

async function keptTab(p: TestProject, subject: string, member: string, operation = 'pair'): Promise<void> {
  const now = new Date().toISOString();
  const tab: SubjectTab = { workflow: 'demo', subject, operation, member, workspaceId: 'ws', tabId: 'tab-' + subject, paneId: 'pane-' + subject, jobId: 'j-' + subject, runDir: '', since: now, updatedAt: now };
  await p.backend.docs.replace(SUBJECT_TABS_COLLECTION, 'demo.' + subject + '.' + member, tab);
}

/** The adoption step of a pool that turns hold: subject on with nothing run there yet. */
async function releaseAll(p: TestProject): Promise<void> {
  for (const member of ['h1', 'h2']) await releaseSlot(p.manifest, p.backend.docs, 'held', member);
}

async function placedIn(daemon: Daemon, id: string): Promise<string | undefined> {
  const found = await daemon.jobs.get(id);
  return found?.status === 'queued' ? undefined : found?.run?.slot?.member ?? found?.member;
}

/** Lets every started run finish, so no stand-in outlives its project. */
async function settle(daemon: Daemon): Promise<void> {
  await pollUntil(daemon, async () => (await daemon.jobs.list('running')).length === 0);
}

async function reported(p: TestProject, host = 'h1'): Promise<void> {
  const health: HostHealth = { schema: 1, host, at: new Date().toISOString(), startedAt: new Date().toISOString(), version: '0', disk: { freeBytes: 1, totalBytes: 2 }, errors: { lastHour: 0, spans: 0, recent: [] }, starts: [] };
  await p.backend.docs.replace(HOST_HEALTH_COLLECTION, host, health);
}

test('a member an open wait of one subject pins is not given to another subject: the job goes to the other member', async () => {
  const { daemon } = await setup();
  await openWait(daemon, 'item-a', 'w1');
  const b = await job(daemon, 'pair', 'item-b');
  await daemon.poll();
  assert.equal(await placedIn(daemon, b), 'w2');
  await settle(daemon);
});

for (const kind of ['queued', 'tab'] as const) {
  test(`with both members held (a wait, and a ${kind === 'queued' ? 'queued job' : 'kept per-subject tab'}), a third subject's job stays queued and says why`, async () => {
    const { p, daemon } = await setup();
    await openWait(daemon, 'item-a', 'w1');
    if (kind === 'queued') await job(daemon, 'pair', 'item-d', { member: 'w2', notBefore: LATER() });
    else await keptTab(p, 'item-d', 'w2');
    const c = await job(daemon, 'pair', 'item-c');
    await daemon.poll();
    const queued = await daemon.jobs.get(c);
    assert.equal(queued?.status, 'queued');
    assert.match(queued?.waitingFor ?? '', /every workspace of pool two is busy or held for another subject's unfinished work \(w1, w2; held: w1, w2\)/);
  });
}

test('work of the holding subject still runs in its member: the wait\'s resume, a job pinned there, a job that names none', async () => {
  const { p, daemon } = await setup();
  await openWait(daemon, 'item-a', 'w1');
  await keptTab(p, 'item-d', 'w2');
  const resumed = await fireTrigger(p.manifest, daemon.jobs, daemon.waits, { workflow: 'demo', name: 'go-on', subject: 'item-a', input: {} });
  const resumeId = resumed.resumed[0]?.jobId ?? '';
  await daemon.poll();
  assert.equal(await placedIn(daemon, resumeId), 'w1');
  await settle(daemon);
  const pinned = await job(daemon, 'pair', 'item-a', { member: 'w1' });
  // The member's lease, given back a moment ago, lapses within a second or two.
  await pollUntil(daemon, async () => (await placedIn(daemon, pinned)) !== undefined);
  assert.equal(await placedIn(daemon, pinned), 'w1');
  await settle(daemon);
  await openWait(daemon, 'item-a', 'w1');
  const unnamed = await job(daemon, 'pair', 'item-a');
  await pollUntil(daemon, async () => (await placedIn(daemon, unnamed)) !== undefined);
  assert.equal(await placedIn(daemon, unnamed), 'w1');
  await settle(daemon);
});

test('once no wait, queued job or tab pins a member, any subject may take it again, with no manual step', async () => {
  const { p, daemon } = await setup();
  const wait = await openWait(daemon, 'item-a', 'w1');
  const pinned = await job(daemon, 'pair', 'item-a', { member: 'w1', notBefore: LATER() });
  await keptTab(p, 'item-d', 'w2');
  const c = await job(daemon, 'pair', 'item-c');
  await daemon.poll();
  assert.equal(await placedIn(daemon, c), undefined);
  await daemon.waits.close(wait, 'resolved');
  await daemon.jobs.update(pinned, (current) => ({ ...current, status: 'cancelled' }));
  // A pass a moment later: the queued job retries once its short deferral is over.
  await pollUntil(daemon, async () => (await placedIn(daemon, c)) !== undefined, 40_000);
  assert.equal(await placedIn(daemon, c), 'w1');
  await settle(daemon);
});

test('operator slot release frees a held member: pins recorded before it no longer hold it, and status shows it free', async () => {
  const { p, daemon } = await setup();
  await reported(p, 'h1');
  await openWait(daemon, 'item-a', 'w1');
  await keptTab(p, 'item-d', 'w2');
  const before = await buildStatus(p.manifest, p.backend.docs, { host: 'h1' });
  assert.deepEqual(before.slots.find((slot) => slot.member === 'w1')?.held?.subject, 'item-a');
  const { held } = await releaseSlot(p.manifest, p.backend.docs, 'two', 'w1');
  assert.equal(held?.subject, 'item-a');
  const after = await buildStatus(p.manifest, p.backend.docs, { host: 'h1' });
  const w1 = after.slots.find((slot) => slot.member === 'w1');
  assert.equal(w1?.state, 'free');
  assert.equal(w1?.held, null);
  const c = await job(daemon, 'pair', 'item-c');
  await daemon.poll();
  assert.equal(await placedIn(daemon, c), 'w1');
  await settle(daemon);
  // A pin written after the release holds the member again.
  await openWait(daemon, 'item-a', 'w1');
  assert.equal((await buildStatus(p.manifest, p.backend.docs, { host: 'h1' })).slots.find((slot) => slot.member === 'w1')?.state, 'held');
});

test('status: each slot\'s state and what holds it, and totals whose parts sum to the total', async () => {
  const { p, daemon } = await setup();
  await reported(p, 'h1');
  const wait = await openWait(daemon, 'item-a', 'w1');
  const extra: ExtraSlot = { pool: 'two', name: 'wx1', cwd: '.', herdr: 'wx1', clean: [], subject: 'item-e', createdAt: new Date().toISOString() };
  await p.backend.docs.create(EXTRA_SLOTS_COLLECTION, 'two.wx1', extra);
  await openWait(daemon, 'item-e', 'wx1');
  const gone: ExtraSlot = { ...extra, name: 'wx2', herdr: 'wx2', dispose: true };
  await p.backend.docs.create(EXTRA_SLOTS_COLLECTION, 'two.wx2', gone);
  const status = await buildStatus(p.manifest, p.backend.docs, { host: 'h1' });
  const by = (member: string) => status.slots.find((slot) => slot.member === member);
  assert.equal(status.schema, 1);
  assert.deepEqual(by('w1')?.held, { subject: 'item-a', reasons: [{ kind: 'wait', id: wait }] });
  assert.equal(by('w1')?.state, 'held');
  assert.equal(by('w2')?.state, 'free');
  assert.equal(by('wx1')?.state, 'held');
  assert.equal(by('wx2')?.state, 'unavailable');
  assert.equal(by('m1')?.manual, true);
  assert.equal(by('m1')?.state, 'free');
  // A hold pool's member with no record and no run retained: held, the subject unknown.
  assert.deepEqual(by('h1')?.held, { subject: null, reasons: [{ kind: 'unknown', id: 'held.h1', reason: 'no record of the last work in this slot' }] });
  const totals = status.slotTotals;
  assert.equal(totals.total, status.slots.length);
  assert.equal(totals.free + totals.running + totals.held + totals.unavailable, totals.total);
  assert.deepEqual(totals, { total: 9, free: 4, running: 0, held: 4, unavailable: 1 });
  const text = statusText(status);
  assert.match(text, /^slots: 9 total, 4 free, 0 running, 4 held, 1 unavailable$/m);
  assert.match(text, new RegExp('^  two/w1  host h1  held, held for item-a \\(wait ' + wait + '\\)$', 'm'));
  assert.match(text, /^ {2}held\/h1 {2}host h1 {2}held, held for unknown work \(unknown no record of the last work in this slot\)$/m);
  assert.match(text, /^ {2}hand\/m1 \(manual\) {2}host h1 {2}free$/m);
  // A host that stopped reporting makes its slots unavailable.
  const stale = await buildStatus(p.manifest, p.backend.docs, { host: 'h1', now: new Date(Date.now() + 3_600_000) });
  assert.equal(stale.slotTotals.unavailable, stale.slotTotals.total);
});

test('turning hold: subject on with no record of a member: it stays held, unknown, until one release; then a member with no hold is free', async () => {
  const { p, daemon } = await setup();
  const a = await job(daemon, 'keep', 'item-a');
  await daemon.poll();
  const waiting = await daemon.jobs.get(a);
  assert.equal(waiting?.status, 'queued');
  assert.match(waiting?.waitingFor ?? '', /every workspace of pool held is busy or held/);
  assert.ok(p.lines.some((line) => line.includes('INFO') && line.includes('a slot stays held: no record of the last work in it') && line.includes('member=h1')));
  await releaseSlot(p.manifest, p.backend.docs, 'held', 'h2');
  await pollUntil(daemon, async () => (await placedIn(daemon, a)) !== undefined, 40_000);
  assert.equal(await placedIn(daemon, a), 'h2');
  await settle(daemon);
  // h1 stays unknown; h2, checked once, is free again after its subject ends.
  const ender = await job(daemon, 'ender', 'item-a', { input: { end: ['item-a'] } });
  await pollUntil(daemon, async () => (await daemon.jobs.get(ender))?.status === 'done');
  const status = await buildStatus(p.manifest, p.backend.docs, { host: 'h1' });
  assert.equal(status.slots.find((slot) => slot.member === 'h1')?.held?.subject, null);
  assert.equal(status.slots.find((slot) => slot.member === 'h2')?.held, null);
});

test('a hold pool member without a record is rebuilt from the retained history: the last run\'s subject, unless a later result ended it', async () => {
  const { p, daemon } = await setup();
  const ran = (id: string, subject: string, member: string, startedAt: string, outcome?: JobRecord['outcome']): JobRecord => ({
    id, project: 'demo', workflow: 'demo', operation: 'keep', subject, input: {}, trigger: { id, name: 'test', kind: 'manual' }, status: 'done', attempt: 1,
    createdAt: startedAt, updatedAt: startedAt, history: [],
    run: { attempt: 1, host: 'h', runDir: '', startedAt, placement: { kind: 'headless' }, slot: { pool: 'held', kind: 'workspaces', key: 'member.held.' + member, token: '', global: false, member } },
    ...(outcome ? { outcome } : {}),
  });
  await p.backend.docs.create('jobs', 'j-old', ran('j-old', 'item-x', 'h1', '2026-01-01T00:00:00.000Z'));
  await p.backend.docs.create('jobs', 'j-h1', ran('j-h1', 'item-a', 'h1', '2026-01-02T00:00:00.000Z', { finishedAt: '2026-01-02T01:00:00.000Z', status: 'done', evidence: [], next: [], slotSubject: 'item-moved' }));
  await p.backend.docs.create('jobs', 'j-h2', ran('j-h2', 'item-b', 'h2', '2026-01-03T00:00:00.000Z'));
  const end: JobRecord = { ...ran('j-end', 'item-b', 'h9', '2026-01-04T00:00:00.000Z', { finishedAt: '2026-01-04T00:01:00.000Z', status: 'done', evidence: [], next: [], endSubjects: ['item-b'] }) };
  delete end.run;
  await p.backend.docs.create('jobs', 'j-end', end);
  const c = await job(daemon, 'keep', 'item-c');
  await daemon.poll();
  assert.equal(await placedIn(daemon, c), 'h2');
  const rebuilt = (await p.backend.docs.get<SubjectHold>(SLOT_HOLDS_COLLECTION, 'held.h1'))?.value;
  assert.deepEqual([rebuilt?.subject, rebuilt?.since, rebuilt?.job, rebuilt?.by], ['item-moved', '2026-01-02T00:00:00.000Z', 'j-h1', 'history']);
  assert.ok(p.lines.some((line) => line.includes('rebuilt a slot hold from the last run in it') && line.includes('member=h1')));
  assert.ok(p.lines.some((line) => line.includes('a slot whose last subject ended is free') && line.includes('member=h2')));
  await settle(daemon);
});

test('a hold: subject pool keeps a member for its subject between runs; ending the subject frees it and cancels its old queued jobs there', async () => {
  const { p, daemon } = await setup();
  await reported(p, 'h1');
  await releaseAll(p);
  const first = await job(daemon, 'keep', 'item-a');
  await pollUntil(daemon, async () => (await placedIn(daemon, first)) !== undefined);
  assert.equal(await placedIn(daemon, first), 'h1');
  await settle(daemon);
  const hold = (await p.backend.docs.get<SubjectHold>(SLOT_HOLDS_COLLECTION, 'held.h1'))?.value;
  assert.equal(hold?.subject, 'item-a');
  assert.equal(hold?.job, first);
  assert.ok(p.lines.some((line) => line.includes('INFO') && line.includes('the slot is held for its subject') && line.includes('member=h1')));
  // Nothing runs, waits or is queued there, and still it is item-a's.
  const h1 = (await buildStatus(p.manifest, p.backend.docs, { host: 'h1' })).slots.find((slot) => slot.member === 'h1');
  assert.equal(h1?.state, 'held');
  assert.deepEqual(h1?.held, { subject: 'item-a', reasons: [{ kind: 'hold', id: first, since: hold?.since }] });
  const b = await job(daemon, 'keep', 'item-b');
  await daemon.poll();
  assert.equal(await placedIn(daemon, b), 'h2');
  await settle(daemon);
  const c = await job(daemon, 'keep', 'item-c');
  await daemon.poll();
  assert.match((await daemon.jobs.get(c))?.waitingFor ?? '', /every workspace of pool held is busy or held/);
  // The holding subject's next job, naming no member, runs in its member.
  const again = await job(daemon, 'keep', 'item-b');
  await pollUntil(daemon, async () => (await placedIn(daemon, again)) !== undefined);
  assert.equal(await placedIn(daemon, again), 'h2');
  await settle(daemon);
  // Old work of item-a: a deferred job in the hold pool is cancelled with the subject; one in another pool is not.
  const old = await job(daemon, 'keep', 'item-a', { notBefore: LATER() });
  const elsewhere = await job(daemon, 'pair', 'item-a', { notBefore: LATER() });
  const ender = await job(daemon, 'ender', 'item-a', { input: { end: ['item-a'] } });
  await pollUntil(daemon, async () => (await daemon.jobs.get(ender))?.status === 'done');
  assert.notEqual((await p.backend.docs.get<SubjectHold>(SLOT_HOLDS_COLLECTION, 'held.h1'))?.value.subject, 'item-a');
  assert.ok(p.lines.some((line) => line.includes('ended the slot hold of an ended subject') && line.includes('member=h1')));
  assert.equal((await daemon.jobs.get(old))?.status, 'cancelled');
  assert.equal((await daemon.jobs.get(elsewhere))?.status, 'queued');
  assert.ok(p.lines.some((line) => line.includes('INFO') && line.includes('cancelled a queued job of an ended subject') && line.includes('job=' + old)));
  await pollUntil(daemon, async () => (await placedIn(daemon, c)) !== undefined, 40_000);
  assert.equal(await placedIn(daemon, c), 'h1');
  await settle(daemon);
});

test('a subject holds one member of a hold: subject pool: its jobs queued together run there one after the other, and another subject gets the other member', async () => {
  const { p, daemon } = await setup();
  await reported(p, 'h1');
  await releaseAll(p);
  const a1 = await job(daemon, 'keep', 'item-a');
  const a2 = await job(daemon, 'keep', 'item-a');
  const b = await job(daemon, 'keep', 'item-b');
  await daemon.poll();
  // Jobs queued in the same millisecond start in no set order: one item-a job runs, the other waits for its member.
  const first = [await placedIn(daemon, a1), await placedIn(daemon, a2)];
  assert.equal(first.filter((member) => member !== undefined).length, 1);
  const held = first.find((member) => member !== undefined);
  const other = held === 'h1' ? 'h2' : 'h1';
  assert.equal(await placedIn(daemon, b), other);
  const later = first[0] === undefined ? a1 : a2;
  assert.match((await daemon.jobs.get(later))?.waitingFor ?? '', new RegExp('workspace ' + held + ' of pool held is busy'));
  const holds = (await p.backend.docs.list<SubjectHold>(SLOT_HOLDS_COLLECTION)).map((item) => item.value).filter((hold) => hold.subject === 'item-a');
  assert.deepEqual(holds.map((hold) => hold.member), [held]);
  await pollUntil(daemon, async () => (await placedIn(daemon, later)) !== undefined, 40_000);
  assert.equal(await placedIn(daemon, later), held);
  await settle(daemon);
});

test('a result\'s slotSubject moves the slot to that subject; a failed run changes no hold; each run\'s input carries the holds', async () => {
  const { p, daemon } = await setup();
  await releaseAll(p);
  const intake = await job(daemon, 'intake', 'queue', { input: { to: 'item-n' } });
  await pollUntil(daemon, async () => (await daemon.jobs.get(intake))?.status === 'done');
  const moved = (await p.backend.docs.get<SubjectHold>(SLOT_HOLDS_COLLECTION, 'held.h1'))?.value;
  assert.deepEqual([moved?.subject, moved?.job], ['item-n', intake]);
  assert.ok(p.lines.some((line) => line.includes('the slot moved to the subject the run named') && line.includes('to=item-n')));
  // item-n's work runs in h1; a failed run there that names another subject moves nothing and ends nothing.
  const failing = await job(daemon, 'intake', 'item-n', { input: { fail: true, to: 'item-z', end: ['item-n'] } });
  await pollUntil(daemon, async () => (await daemon.jobs.get(failing))?.status === 'failed');
  assert.equal((await daemon.jobs.get(failing))?.run?.slot?.member, 'h1');
  assert.equal((await p.backend.docs.get<SubjectHold>(SLOT_HOLDS_COLLECTION, 'held.h1'))?.value.subject, 'item-n');
  const other = await job(daemon, 'intake', 'item-o', { input: {} });
  await pollUntil(daemon, async () => (await daemon.jobs.get(other))?.status === 'done');
  const input = JSON.parse(await readFile(join(p.data, 'done', 'item-o.input.json'), 'utf8'));
  assert.equal(input.member, 'h2');
  // The run's own hold is written before it starts, so its input carries that hold too.
  assert.deepEqual(input.slotHolds.map((hold: { pool: string; member: string; subject: string; since: string }) => [hold.pool, hold.member, hold.subject, typeof hold.since]), [['held', 'h1', 'item-n', 'string'], ['held', 'h2', 'item-o', 'string']]);
});

test('in doubt the slot is held: when the hold state cannot be read, no member of the pool is handed out', async () => {
  const { p } = await setup();
  await releaseAll(p);
  const docs = p.backend.docs;
  const failing = { ...docs, list: async <T>(collection: string, filter?: { prefix?: string; where?: Record<string, string> }) => {
    if (collection === SLOT_HOLDS_COLLECTION) throw new Error('state unreachable');
    return docs.list<T>(collection, filter);
  } };
  await p.backend.locks.release('leader');
  const daemon = p.daemon({ backend: { ...p.backend, docs: failing } });
  assert.equal(await daemon.acquireLeader(), true);
  const a = await job(daemon, 'keep', 'item-a');
  await daemon.poll();
  assert.equal((await daemon.jobs.get(a))?.status, 'queued');
  assert.equal(await placedIn(daemon, a), undefined);
  assert.ok(p.lines.some((line) => line.includes('ERROR') && line.includes('state unreachable')));
});

test('in doubt the slot is held: a run whose hold cannot be written does not start, and no other subject gets its member', async () => {
  const { p } = await setup();
  await releaseAll(p);
  const docs = p.backend.docs;
  const failing = { ...docs, create: async <T>(collection: string, key: string, value: T, ttlMs?: number) => {
    if (collection === SLOT_HOLDS_COLLECTION) throw new Error('hold write refused');
    return docs.create(collection, key, value, ttlMs);
  } };
  await p.backend.locks.release('leader');
  const daemon = p.daemon({ backend: { ...p.backend, docs: failing } });
  assert.equal(await daemon.acquireLeader(), true);
  const a = await job(daemon, 'keep', 'item-a');
  const b = await job(daemon, 'keep', 'item-b');
  await daemon.poll();
  for (const id of [a, b]) {
    const queued = await daemon.jobs.get(id);
    assert.equal(queued?.status, 'queued');
    assert.match(queued?.waitingFor ?? '', /the hold of workspace h\d of pool held could not be recorded/);
  }
  assert.equal((await daemon.jobs.list('running')).length, 0);
  assert.deepEqual(await p.launches(), []);
  // The members were given back: each lease ends by its token within a second or two.
  await sleep(2_500);
  for (const member of ['h1', 'h2']) assert.equal(await p.backend.locks.exists('member.held.' + member), false);
  assert.ok(p.lines.some((line) => line.includes('WARN') && line.includes('could not record the slot hold of a run; the run does not start')));
});

test('a manual member runs only work that names it', async () => {
  const { daemon } = await setup();
  const x = await job(daemon, 'byhand', 'item-x');
  const y = await job(daemon, 'byhand', 'item-y');
  await daemon.poll();
  // Two jobs queued in the same millisecond start in no set order: whichever came first takes m2.
  const placed = [await placedIn(daemon, x), await placedIn(daemon, y)];
  assert.deepEqual(placed.filter((member) => member !== undefined), ['m2']);
  const waiting = placed[0] === undefined ? x : y;
  assert.match((await daemon.jobs.get(waiting))?.waitingFor ?? '', /every workspace of pool hand is busy \(m2\)/);
  const named = await job(daemon, 'byhand', 'item-z', { member: 'm1' });
  await daemon.poll();
  assert.equal(await placedIn(daemon, named), 'm1');
  // The waiting job would start only after its retry delay; it is not what this test is about.
  await daemon.jobs.update(waiting, (current) => (current.status === 'queued' ? { ...current, status: 'cancelled' } : undefined));
  await settle(daemon);
});

test('operator slot release prints what it released and logs an INFO line', async () => {
  const { p } = await setup();
  const manifest = join(p.root, 'operator.yaml');
  const cli = (...args: string[]) => run(process.execPath, [CLI_ENTRY, 'slot', ...args, '--manifest', manifest]);
  const released = await cli('release', 'held', 'h1');
  assert.match(released.stdout, /^released held\/h1 from unknown work \(unknown held\.h1\); any subject may take it now$/m);
  assert.match(released.stderr, /INFO  slot released pool=held member=h1 subject=unknown/);
  assert.equal((await p.backend.docs.get<SlotRelease>(SLOT_RELEASES_COLLECTION, 'held.h1'))?.value.checked, undefined);
  assert.match((await cli('release', 'held', 'h1')).stdout, /^held\/h1 was not held; released anyway/m);
  await assert.rejects(cli('release', 'held', 'h9'), (error: { stderr?: string }) => /pool held has no member h9/.test(error.stderr ?? ''));
});

test('the manifest checks hold and manual; a result checks slotSubject', () => {
  const base = 'contract: 1\nproject: demo\nstate: { provider: file, dir: /tmp/x }\nworkflows:\n  demo:\n    operations:\n      noop: { kind: script, command: \'true\' }\npools:\n';
  const problems = (pools: string): string[] => {
    try { parseManifest(base + pools, '/repo/operator.yaml'); return []; } catch (error) { return [String(error)]; }
  };
  assert.deepEqual(problems('  p:\n    hold: subject\n    workspaces:\n      a: { manual: true }\n'), []);
  assert.match(problems('  p:\n    hold: always\n    workspaces: [a]\n').join(''), /pools\.p\.hold: expected subject/);
  assert.match(problems('  p:\n    hold: subject\n    limit: 1\n').join(''), /hold applies to a workspaces pool/);
  assert.match(problems('  p:\n    workspaces:\n      a: { manual: yes }\n').join(''), /manual: expected true or false/);
  assert.deepEqual(parseResult({ contract: 1, status: 'done', slotSubject: 'item-n' }, 's'), { ok: true, value: { contract: 1, status: 'done', evidence: [], next: [], slotSubject: 'item-n' } });
  assert.deepEqual(parseResult({ contract: 1, status: 'done', slotSubject: '' }, 's'), { ok: false, errors: ['slotSubject: expected a non-empty subject'] });
});

test('status: heldBy counts every subject\'s pins on a slot by kind and names none of them; held, the totals and the choice stay as they were', async () => {
  const { p, daemon } = await setup();
  await reported(p, 'h1');
  await keptTab(p, 'item-a', 'w1');
  await new Promise((resolve) => setTimeout(resolve, 5));
  const wait = await openWait(daemon, 'item-b', 'w1');
  const status = await buildStatus(p.manifest, p.backend.docs, { host: 'h1' });
  const by = (member: string) => status.slots.find((slot) => slot.member === member);
  const w1 = by('w1');
  // held still names the oldest pin's subject and that subject's reasons alone, as older clients read it.
  assert.deepEqual(w1?.held, { subject: 'item-a', reasons: [{ kind: 'tab', id: 'tab-item-a' }] });
  // heldBy shows the wait of the other subject the tab hid, as a count.
  assert.deepEqual(w1?.heldBy, { subjects: 2, groups: [{ kinds: { tab: 1 } }, { kinds: { wait: 1 } }], truncated: false });
  assert.equal(w1?.state, 'held');
  assert.equal(by('w2')?.heldBy, null);
  // It names no subject, id or text.
  const shown = JSON.stringify(w1?.heldBy);
  for (const secret of ['item-a', 'item-b', 'tab-item-a', 'pane-item-a', 'j-item-a', wait]) assert.equal(shown.includes(secret), false, secret);
  // A slot two subjects hold is one held slot.
  assert.equal(status.slotTotals.held, status.slots.filter((slot) => slot.state === 'held').length);
  assert.equal(status.slotTotals.free + status.slotTotals.running + status.slotTotals.held + status.slotTotals.unavailable, status.slotTotals.total);
  assert.match(statusText(status), /^  two\/w1  host h1  held, held for item-a \(tab tab-item-a\), and by 1 other subject\(s\)$/m);
  // The choice of a member is unchanged: a third subject's job goes to the free member.
  const c = await job(daemon, 'pair', 'item-c');
  await daemon.poll();
  assert.equal(await placedIn(daemon, c), 'w2');
  await settle(daemon);
});

test('heldBy groups pins by subject, oldest first, counts each kind, and stops at its bound with the full count', () => {
  const pin = (kind: PinKind, subject: string | null, at: string): SlotPin => ({ kind, id: 'id-' + at, subject, at });
  const list: SlotPin[] = [pin('tab', 'item-a', '01'), pin('wait', 'item-b', '02'), pin('tab', 'item-a', '03'), pin('queued', 'item-a', '04'), pin('unknown', null, '05')];
  for (let n = 0; n < 10; n += 1) list.push(pin('wait', 'item-x' + n, String(10 + n)));
  const pins: SlotPins = new Map([['two', new Map([['w1', list]])]]);
  const view = slotHeldBy(pins, 'two', 'w1');
  assert.equal(view?.subjects, 13);
  assert.equal(view?.groups.length, HOLD_GROUPS_LIMIT);
  assert.equal(view?.truncated, true);
  assert.deepEqual(view?.groups.slice(0, 3), [{ kinds: { queued: 1, tab: 2 } }, { kinds: { wait: 1 } }, { kinds: { unknown: 1 } }]);
  assert.deepEqual(Object.keys(view?.groups[0]?.kinds ?? {}), ['queued', 'tab']);
  assert.equal(slotHeldBy(pins, 'two', 'w2'), null);
  const one: SlotPins = new Map([['two', new Map([['w1', [pin('hold', 'item-a', '01')]]])]]);
  assert.deepEqual(slotHeldBy(one, 'two', 'w1'), { subjects: 1, groups: [{ kinds: { hold: 1 } }], truncated: false });
});
