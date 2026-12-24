import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { HOST_ACTIVITY_COLLECTION } from './daemon.ts';
import { HOST_HEALTH_COLLECTION, type HostHealth } from './health.ts';
import { enqueue, JobStore, type JobRecord } from './jobs.ts';
import { CLI_ENTRY } from './launch.ts';
import { requestPause } from './pause.ts';
import { PROVIDER_COOLDOWNS } from './provider-quota.ts';
import { ROOT_INBOX_COLLECTION, WAIT_QUESTION_HINT, waitNotice } from './root.ts';
import { EXTRA_SLOTS_COLLECTION, type ExtraSlot } from './slots.ts';
import { allStatusText, buildStatus, serviceProjects, statusText, STATUS_LIMITS, waitQuestion, type ProjectError, type StatusSnapshot } from './status.ts';
import { createTestProject, type TestProject } from './test-support/project.ts';
import { WaitStore } from './waits.ts';
import { NoteStore } from './notes.ts';

const run = promisify(execFile);
const projects: TestProject[] = [];
const dirs: string[] = [];
after(async () => {
  for (const p of projects) await p.cleanup();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const NOW = new Date('2026-06-01T12:00:00.000Z');
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();
const MIN = 60_000;
const SECTIONS = ['schema', 'at', 'project', 'paused', 'root', 'slots', 'slotTotals', 'queue', 'attention', 'failures', 'providers', 'hosts', 'operations', 'notes'];

async function project(): Promise<TestProject> {
  const p = await createTestProject();
  projects.push(p);
  return p;
}

function job(id: string, fields: Partial<JobRecord>): JobRecord {
  return {
    id, project: 'demo', workflow: 'demo', operation: 'work', subject: 'item-1', input: {},
    trigger: { id: 't-' + id, name: 'enqueue', kind: 'manual' }, status: 'queued', attempt: 1,
    createdAt: ago(60 * MIN), updatedAt: ago(MIN), history: [], ...fields,
  };
}

test('a fresh project: every section, every workspace member free, a host without a record reads as no report', async () => {
  const p = await project();
  const status = await buildStatus(p.manifest, p.backend.docs, { now: NOW, host: 'h1' });
  assert.deepEqual(Object.keys(status), SECTIONS);
  assert.equal(status.schema, 1);
  assert.deepEqual(status.project, { name: 'demo', primary: null, hosts: [], state: 'file', terminal: 'hc', version: status.project.version });
  // A manifest that names no hosts runs its slots on the one host the snapshot reports on.
  // No daemon reported, so its one slot is not available to run work.
  assert.deepEqual(status.slots, [{ pool: 'agent-slot', member: 'slot-a', host: 'h1', onDemand: false, manual: false, job: null, state: 'unavailable', held: null, heldBy: null }]);
  assert.deepEqual(status.slotTotals, { total: 1, free: 0, running: 0, held: 0, unavailable: 1 });
  assert.deepEqual(status.queue, { count: 0, deferred: 0, oldest: null });
  assert.deepEqual(status.hosts, [{ host: 'h1', reported: false, at: null, stale: true, version: null, startedAt: null, disk: null, errorsLastHour: null, startsLastHour: null, paused: null }]);
  assert.equal(status.paused, null);
  assert.deepEqual(status.root, { configured: false, monitor: false, communication: { recorded: false, host: null }, inbox: { undelivered: 0 }, monitorLastRunAt: null });
  assert.deepEqual(status.notes, { pending: 0, dropped: [] });
});

test('notes: how many wait for a run, and the newest five dropped with their reason, never their text', async () => {
  const p = await project();
  const store = new NoteStore(p.backend.docs, p.manifest.runtime.retentionMs);
  await p.backend.docs.create('jobs', 'j-known', job('j-known', { subject: 'item-1' }));
  await store.apply([{ id: 'p-1', workflow: 'demo', subject: 'item-1', text: 'keep me' }, { id: 'p-2', workflow: 'demo', subject: 'item-1', text: 'keep me' }], { by: 'cli' });
  await store.apply(Array.from({ length: 6 }, (_, index) => ({ id: 'u-' + index, workflow: 'demo', subject: 'gone-' + index, text: 'secret text' })), { by: 'cli' });
  const status = await buildStatus(p.manifest, p.backend.docs, { now: NOW, host: 'h1' });
  assert.equal(status.notes.pending, 2);
  assert.equal(status.notes.dropped.length, 5);
  assert.deepEqual(status.notes.dropped[0] && Object.keys(status.notes.dropped[0]), ['id', 'subject', 'reason']);
  assert.match(status.notes.dropped[0]?.reason ?? '', /^unknown subject/);
  assert.ok(!JSON.stringify(status).includes('secret text'));
  assert.match(statusText(status), /^notes: 2 pending, 5 recently dropped$/m);
});

test('the queue counts what the job list holds queued and names the oldest item with its age', async () => {
  const p = await project();
  const store = new JobStore(p.backend.docs, p.manifest.runtime.retentionMs);
  await enqueue(store, { project: 'demo', workflow: 'demo', operation: 'work', subject: 'item-1', input: {}, trigger: { id: 'a', name: 'enqueue', kind: 'manual' } });
  await p.backend.docs.create('jobs', 'j-old', job('j-old', { operation: 'finish', subject: 'item-2', createdAt: ago(30 * MIN), waitingFor: 'pool checks is full' }));
  await p.backend.docs.create('jobs', 'j-later', job('j-later', { createdAt: ago(5 * MIN), notBefore: new Date(NOW.getTime() + MIN).toISOString() }));
  const status = await buildStatus(p.manifest, p.backend.docs, { now: NOW, host: 'h1' });
  assert.equal(status.queue.count, (await store.list('queued')).length);
  assert.equal(status.queue.deferred, 1);
  assert.deepEqual(status.queue.oldest, { id: 'j-old', workflow: 'demo', operation: 'finish', subject: 'item-2', queuedAt: ago(30 * MIN), ageSeconds: 1800, waitingFor: 'pool checks is full' });
});

test('running jobs, questions, blocked runs, failures, cooldowns, hosts and run times, with nothing project-specific or secret', async () => {
  const p = await createTestProject({ topLevel: 'root:\n  monitor: { stuckAfter: 30m }' });
  projects.push(p);
  const docs = p.backend.docs;
  const secret = 'input-secret-value';
  await docs.create('jobs', 'j-run', job('j-run', {
    status: 'running', input: { note: secret }, provider: 'claude', claudeSessionId: 'session-uuid-1',
    run: { attempt: 1, host: 'h1', runDir: '/tmp/run-dir-1', startedAt: ago(10 * MIN), placement: { kind: 'herdr', paneId: 'pane-1' },
      slot: { pool: 'agent-slot', kind: 'workspaces', key: 'member.agent-slot.slot-a', token: 'lease-token-1', global: false, member: 'slot-a' } },
  }));
  await docs.replace(HOST_ACTIVITY_COLLECTION, 'h1', { host: 'h1', at: ago(MIN), runs: [{ job: 'j-run', operation: 'work', subject: 'item-1', status: 'blocked', last: 'Allow the edit? token=abc123' }] });
  const wait = await new WaitStore(docs).open('demo', 'demo', 'j-ask', 1, { on: 'answer', subject: 'item-3', resume: 'answered', input: { hidden: secret } });
  await docs.create(ROOT_INBOX_COLLECTION, 'q:j-ask:1', { text: waitNotice('item-3 op:ask', 'which file?'), createdAt: ago(MIN) });
  await docs.create(ROOT_INBOX_COLLECTION, 'other', { text: 'delivered', createdAt: ago(MIN), deliveredAt: ago(MIN) });
  for (let index = 0; index < STATUS_LIMITS.failures + 2; index += 1) {
    await docs.create('jobs', 'j-f' + index, job('j-f' + index, { status: 'failed', run: { attempt: 1, host: 'h1', runDir: '/tmp/r', startedAt: ago((index + 2) * MIN), placement: { kind: 'headless' } },
      outcome: { finishedAt: ago((index + 1) * MIN), status: 'failed', evidence: [], next: [], failure: { reason: 'exit 1', retryable: false } } }));
  }
  await docs.create('jobs', 'j-f-old', job('j-f-old', { status: 'failed', outcome: { finishedAt: ago(2 * 86_400_000), status: 'failed', evidence: [], next: [] } }));
  await docs.create('jobs', 'j-done', job('j-done', { status: 'done', operation: 'finish', run: { attempt: 1, host: 'h1', runDir: '/tmp/r', startedAt: ago(10 * MIN), placement: { kind: 'headless' } },
    outcome: { finishedAt: ago(9 * MIN), status: 'done', evidence: [], next: [] } }));
  await docs.create('jobs', 'j-mon', job('j-mon', { status: 'done', workflow: 'root', operation: 'monitor', outcome: { finishedAt: ago(3 * MIN), status: 'done', evidence: [], next: [] } }));
  await docs.create(PROVIDER_COOLDOWNS, 'claude', { id: 'q1', provider: 'claude', detectedAt: ago(MIN), until: new Date(NOW.getTime() + 60 * MIN).toISOString(), reason: 'usage limit', explicitReset: true });
  await docs.create(PROVIDER_COOLDOWNS, 'codex', { id: 'q2', provider: 'codex', detectedAt: ago(90 * MIN), until: ago(MIN), reason: 'over', explicitReset: true });
  const health: HostHealth = { schema: 1, host: 'h1', at: ago(20 * MIN), startedAt: ago(30 * MIN), version: '0.18.0', disk: { freeBytes: 5e9, totalBytes: 50e9 }, errors: { lastHour: 2, spans: 1, recent: [] }, starts: [ago(30 * MIN)] };
  await docs.replace(HOST_HEALTH_COLLECTION, 'h1', health);
  await requestPause(docs, 'owner@box', 'maintenance', NOW);

  const status = await buildStatus(p.manifest, docs, { now: NOW, host: 'h1' });
  assert.deepEqual(status.slots[0]?.job, { id: 'j-run', workflow: 'demo', operation: 'work', subject: 'item-1', provider: 'claude', startedAt: ago(10 * MIN), status: 'running', agent: 'blocked', lastMessage: 'Allow the edit? token=[redacted]' });
  assert.deepEqual(status.attention.waits, { count: 1, items: [{ id: wait.id, workflow: 'demo', resume: 'answered', subject: 'item-3', createdAt: wait.createdAt, question: 'which file?' }] });
  assert.deepEqual(status.attention.blocked.map((b) => [b.id, b.host]), [['j-run', 'h1']]);
  assert.equal(status.failures.lastDay, STATUS_LIMITS.failures + 2);
  assert.equal(status.failures.recent.length, STATUS_LIMITS.failures);
  assert.deepEqual(status.failures.recent[0], { id: 'j-f0', workflow: 'demo', operation: 'work', subject: 'item-1', host: 'h1', finishedAt: ago(MIN), reason: 'exit 1' });
  assert.deepEqual(status.providers, [{ provider: 'claude', host: null, until: new Date(NOW.getTime() + 60 * MIN).toISOString(), reason: 'usage limit' }]);
  assert.deepEqual(status.hosts.map((h) => [h.host, h.reported, h.stale, h.errorsLastHour, h.startsLastHour, h.paused?.reason]), [['h1', true, true, 2, 1, 'maintenance']]);
  assert.equal(status.paused?.reason, 'maintenance');
  assert.deepEqual(status.root, { configured: true, monitor: true, communication: { recorded: false, host: null }, inbox: { undelivered: 1 }, monitorLastRunAt: ago(3 * MIN) });
  const finish = status.operations.find((op) => op.operation === 'finish');
  assert.deepEqual(finish, { workflow: 'demo', operation: 'finish', runs: 1, medianSeconds: 60, maxSeconds: 60 });
  assert.deepEqual(status.operations.find((op) => op.operation === 'work'), { workflow: 'demo', operation: 'work', runs: STATUS_LIMITS.failures + 2, medianSeconds: 60, maxSeconds: 60 });

  assert.ok(!JSON.stringify(status.attention).includes('operator waits lists'), 'the question carries the runtime hint');
  assert.match(statusText(status), /^root: monitor on \(runs on events; last 3m ago\),/m);

  const text = JSON.stringify(status);
  for (const leak of [secret, 'session-uuid-1', 'lease-token-1', '/tmp/run-dir-1', 'pane-1', '"input"', 'abc123']) assert.ok(!text.includes(leak), 'the snapshot carries ' + leak);
});

test('a fresh host record is not stale; a host the manifest names without a record reads as no report', async () => {
  const p = await createTestProject({ pools: '  remote:\n    workspaces:\n      r1: { cwd: ., herdr: r1, host: h2 }' });
  projects.push(p);
  const health: HostHealth = { schema: 1, host: 'h2', at: ago(MIN), startedAt: ago(5 * 60 * MIN), version: '0.18.0', disk: { error: 'statfs failed' }, errors: { lastHour: 0, spans: 0, recent: [] }, starts: [] };
  await p.backend.docs.replace(HOST_HEALTH_COLLECTION, 'h2', health);
  const status = await buildStatus({ ...p.manifest, primary: 'h1' }, p.backend.docs, { now: NOW, host: 'h1' });
  assert.deepEqual(status.project.hosts, ['h1', 'h2']);
  assert.deepEqual(status.hosts.map((h) => [h.host, h.reported, h.stale, h.disk]), [['h1', false, true, null], ['h2', true, false, { error: 'statfs failed' }]]);
  assert.deepEqual(status.slots.map((s) => [s.pool, s.member, s.host]), [['agent-slot', 'slot-a', null], ['remote', 'r1', 'h2']]);
});

test('the summary puts each section on its own line', async () => {
  const p = await project();
  const text = statusText(await buildStatus(p.manifest, p.backend.docs, { now: NOW, host: 'h1' }));
  const starts = text.split('\n').filter((line) => !line.startsWith(' ')).map((line) => line.split(/[: ]/)[0]);
  assert.deepEqual(starts, ['project', 'paused', 'root', 'slots', 'queue', 'attention', 'failures', 'providers', 'hosts', 'operations']);
  assert.match(text, /^ {2}h1: no report \(stale\)$/m);
});

test('service projects come from the env files, and only their OPERATOR_MANIFEST line is taken', async () => {
  const home = await mkdtemp(join(tmpdir(), 'operator-status-home-'));
  dirs.push(home);
  const dir = join(home, '.config', 'operator');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'a.env'), 'OPERATOR_MANIFEST=~/a/operator.yaml\nAINOFLOW_API_KEY=key-value\n');
  await writeFile(join(dir, 'b.env'), 'PATH=/usr/bin\n');
  await writeFile(join(dir, 'a.credentials'), 'AINOFLOW_API_KEY=key-value\n');
  const found = serviceProjects(home);
  assert.deepEqual(found.map((entry) => [entry.project, entry.manifest]), [['a', join(home, 'a', 'operator.yaml')], ['b', undefined]]);
  assert.match(found[1]?.error ?? '', /names no OPERATOR_MANIFEST/);
  assert.ok(!JSON.stringify(found).includes('key-value'));
  assert.deepEqual(serviceProjects(join(home, 'missing')), []);
});

test('operator status --all: one snapshot per service, a missing manifest is an entry with an error, exit 0', async () => {
  const p = await project();
  const home = await mkdtemp(join(tmpdir(), 'operator-status-home-'));
  dirs.push(home);
  const dir = join(home, '.config', 'operator');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'demo.env'), 'OPERATOR_MANIFEST=' + join(p.root, 'operator.yaml') + '\nOTHER_SECRET=do-not-print\n');
  await writeFile(join(dir, 'gone.env'), 'OPERATOR_MANIFEST=' + join(home, 'nowhere', 'operator.yaml') + '\n');
  const env: Record<string, string | undefined> = { ...process.env, HOME: home };
  delete env['OPERATOR_MANIFEST'];
  const json = await run(process.execPath, [CLI_ENTRY, 'status', '--all', '--json'], { env });
  const entries = JSON.parse(json.stdout) as (StatusSnapshot | ProjectError)[];
  assert.equal(entries.length, 2);
  // Every entry names its project the same way, a failed one included.
  assert.deepEqual(entries.map((entry) => entry.project.name), ['demo', 'gone']);
  const demo = entries[0] as StatusSnapshot;
  assert.equal(demo.schema, 1);
  assert.match((entries[1] as ProjectError).error, /manifest not found/);
  assert.deepEqual(Object.keys(entries[1] ?? {}), ['project', 'error']);
  assert.ok(!json.stdout.includes('do-not-print'));
  const text = await run(process.execPath, [CLI_ENTRY, 'status', '--all'], { env });
  assert.match(text.stdout, /^project demo: operator /m);
  assert.match(text.stdout, /^project gone: error: manifest not found/m);
});

test('a manifest without hosts reports its slots on the host that left a health record, or as unknown with several', async () => {
  const p = await project();
  const record = (host: string): HostHealth => ({ schema: 1, host, at: ago(MIN), startedAt: ago(5 * MIN), version: '0.19.0', disk: { freeBytes: 1, totalBytes: 2 }, errors: { lastHour: 0, spans: 0, recent: [] }, starts: [] });
  await p.backend.docs.replace(HOST_HEALTH_COLLECTION, 'h9', record('h9'));
  const status = await buildStatus(p.manifest, p.backend.docs, { now: NOW, host: 'h1' });
  assert.deepEqual(status.slots.map((s) => s.host), ['h9']);
  assert.match(statusText(status), /^ {2}agent-slot\/slot-a {2}host h9 {2}free$/m);
  await p.backend.docs.replace(HOST_HEALTH_COLLECTION, 'h8', record('h8'));
  const two = await buildStatus(p.manifest, p.backend.docs, { now: NOW, host: 'h1' });
  assert.deepEqual(two.slots.map((s) => s.host), [null]);
});

test('the monitor reads as running on events, also before it ran once', async () => {
  const p = await createTestProject({ topLevel: 'root:\n  monitor: { stuckAfter: 30m }' });
  projects.push(p);
  const status = await buildStatus(p.manifest, p.backend.docs, { now: NOW, host: 'h1' });
  assert.equal(status.root.monitorLastRunAt, null);
  const text = statusText(status);
  assert.match(text, /^root: monitor on \(runs on events; none kept\),/m);
  assert.ok(!text.includes('never'));
});

test('a wait question is the question alone, without the asking run and the runtime hint, also when the notice was cut short', () => {
  const notice = waitNotice('item-1 op:ask', 'which file?');
  assert.equal(waitQuestion(notice), 'which file?');
  assert.equal(waitQuestion(waitNotice('op:ask', 'which file?')), 'which file?');
  assert.equal(waitQuestion(notice.slice(0, notice.length - WAIT_QUESTION_HINT.length + 12) + '…'), 'which file?');
  assert.equal(waitQuestion('item-1 op:ask asks the person: a long question cut…'), 'a long question cut…');
  assert.equal(waitQuestion('a notice in no known shape'), 'a notice in no known shape');
  assert.equal(waitQuestion(undefined), null);
});

test('the lists stop at their bounds: waits, blocked runs, slots and operations', async () => {
  const p = await project();
  const docs = p.backend.docs;
  const waits = new WaitStore(docs);
  for (let index = 0; index <= STATUS_LIMITS.waits; index += 1) await waits.open('demo', 'demo', 'j-ask-' + index, 1, { on: 'answer', subject: 'item-' + index, resume: 'answered', input: {} });
  const runs = [];
  for (let index = 0; index <= STATUS_LIMITS.blocked; index += 1) {
    const id = 'j-block-' + index;
    await docs.create('jobs', id, job(id, { status: 'running', run: { attempt: 1, host: 'h1', runDir: '/tmp/r', startedAt: ago(MIN), placement: { kind: 'headless' } } }));
    runs.push({ job: id, operation: 'work', subject: 'item-1', status: 'blocked' });
  }
  await docs.replace(HOST_ACTIVITY_COLLECTION, 'h1', { host: 'h1', at: ago(MIN), runs });
  for (let index = 0; index <= STATUS_LIMITS.operations; index += 1) {
    const id = 'j-op-' + index;
    await docs.create('jobs', id, job(id, { status: 'done', operation: 'op-' + String(index).padStart(3, '0'), run: { attempt: 1, host: 'h1', runDir: '/tmp/r', startedAt: ago(2 * MIN), placement: { kind: 'headless' } },
      outcome: { finishedAt: ago(MIN), status: 'done', evidence: [], next: [] } }));
  }
  for (let index = 0; index < STATUS_LIMITS.slots; index += 1) {
    const slot: ExtraSlot = { pool: 'agent-slot', name: 'extra-' + index, cwd: '.', herdr: 'extra-' + index, clean: [], subject: 'item-' + index, createdAt: ago(MIN) };
    await docs.create(EXTRA_SLOTS_COLLECTION, 'agent-slot.extra-' + index, slot);
  }
  const status = await buildStatus(p.manifest, docs, { now: NOW, host: 'h1' });
  assert.equal(status.attention.waits.count, STATUS_LIMITS.waits + 1);
  assert.equal(status.attention.waits.items.length, STATUS_LIMITS.waits);
  assert.equal(status.attention.blocked.length, STATUS_LIMITS.blocked);
  assert.equal(status.operations.length, STATUS_LIMITS.operations);
  assert.equal(status.operations.at(-1)?.operation, 'op-' + String(STATUS_LIMITS.operations - 1).padStart(3, '0'));
  // The manifest's one member and every on-demand slot: one more than the bound.
  assert.equal(status.slots.length, STATUS_LIMITS.slots);
  assert.equal(status.slots[0]?.member, 'slot-a');
});

test('the median of an even number of runs is the mean of the middle two', async () => {
  const p = await project();
  for (const [index, secondsTaken] of [60, 120, 180, 600].entries()) {
    const id = 'j-even-' + index;
    await p.backend.docs.create('jobs', id, job(id, { status: 'done', run: { attempt: 1, host: 'h1', runDir: '/tmp/r', startedAt: ago(MIN + secondsTaken * 1000), placement: { kind: 'headless' } },
      outcome: { finishedAt: ago(MIN), status: 'done', evidence: [], next: [] } }));
  }
  const status = await buildStatus(p.manifest, p.backend.docs, { now: NOW, host: 'h1' });
  assert.deepEqual(status.operations, [{ workflow: 'demo', operation: 'work', runs: 4, medianSeconds: 150, maxSeconds: 600 }]);
});

test('the summary of --all names a failed project by its name', () => {
  assert.equal(allStatusText([{ project: { name: 'gone' }, error: 'manifest not found' }]), 'project gone: error: manifest not found');
});
