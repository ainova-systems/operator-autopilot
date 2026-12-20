import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { OperationInput } from './contract.ts';
import type { Daemon } from './daemon.ts';
import { OperatorError } from './errors.ts';
import type { Herdr } from './herdr.ts';
import { enqueue, type JobRecord } from './jobs.ts';
import { ENDED_SUBJECT, NOTES_COLLECTION, noteKey, UNKNOWN_SUBJECT, type NoteRecord } from './notes.ts';
import { ROOT_INBOX_COLLECTION, type InboxItem } from './root.ts';
import { runPath } from './runfiles.ts';
import { fireTrigger } from './triggers.ts';
import { absentHerdr, createTestProject, jobsBy, pollUntil, type TestProject } from './test-support/project.ts';

/** `publish` writes the result its input names, as a project's discovery would; `session` is an interactive run that waits for a release file. */
const OPERATIONS = [
  '      publish:  { kind: script, command: node scripts/publish.mjs }',
  '      session:  { kind: interactive, engine: command, command: node scripts/hold.mjs, placement: herdr, timeout: 5m }',
  '      noted:    { kind: script, command: node scripts/noted.mjs, pool: agent-slot }',
].join('\n');

const projects: TestProject[] = [];
after(async () => { for (const p of projects) await p.cleanup(); });

async function project(topLevel?: string): Promise<TestProject> {
  const p = await createTestProject({ extraOperations: OPERATIONS, ...(topLevel ? { topLevel } : {}) });
  projects.push(p);
  await writeFile(join(p.root, 'scripts', 'publish.mjs'), [
    "import { describeIfAsked, readInput, writeResult } from './lib.mjs';",
    'describeIfAsked();',
    'writeResult(readInput().input.result);',
  ].join('\n'));
  await writeFile(join(p.root, 'scripts', 'hold.mjs'), [
    "import { existsSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "import { dataDir, describeIfAsked, readInput } from './lib.mjs';",
    "import { writeResult } from './lib.mjs';",
    'describeIfAsked();',
    'const input = readInput();',
    "const release = join(dataDir(), 'release-' + input.subject);",
    "const timer = setInterval(() => { if (existsSync(release)) { writeResult({ status: 'done', message: 'released' }); clearInterval(timer); } }, 100);",
  ].join('\n'));
  await writeFile(join(p.root, 'scripts', 'noted.mjs'), [
    "import { describeIfAsked, writeResult } from './lib.mjs';",
    'describeIfAsked();',
    "writeResult({ status: 'done', message: 'read the notes' });",
  ].join('\n'));
  // Nudges would be typed into the same pane; these tests watch only the notes.
  p.manifest.runtime.idleNudgeMs = 0;
  return p;
}

/** A herdr that hosts tabs and records every note line typed into a pane; `status` is what its pane reports. */
function notesHerdr(typed: string[], status: () => string | undefined | Error): Herdr {
  return {
    ...absentHerdr,
    available: async () => true,
    findWorkspace: async () => 'wT',
    createTab: async () => ({ tabId: 'wT:t1', paneId: 'wT:p1', workspaceId: 'wT' }),
    runInPane: async (_pane, command) => {
      if (command.startsWith('[operator note')) typed.push(command);
      else spawn('sh', ['-c', command], { detached: true, stdio: 'ignore' }).unref();
    },
    closeTab: async () => 'closed',
    agentStatus: async () => { const value = status(); if (value instanceof Error) throw value; return value; },
  };
}

let published = 0;
/** Runs `publish` once with this result and waits until it has been collected. */
async function publish(daemon: Daemon, result: Record<string, unknown>, subject = ''): Promise<JobRecord> {
  published += 1;
  const { id } = await enqueue(daemon.jobs, { project: 'demo', workflow: 'demo', operation: 'publish', subject, input: { result: { contract: 1, status: 'done', ...result } }, trigger: { id: 'publish-' + published, name: 'test', kind: 'manual' } });
  await pollUntil(daemon, async () => !['queued', 'running'].includes((await daemon.jobs.get(id))?.status ?? 'queued'));
  const job = await daemon.jobs.get(id);
  assert.ok(job);
  return job;
}

async function startSession(daemon: Daemon, subject: string): Promise<string> {
  const { id } = await enqueue(daemon.jobs, { project: 'demo', workflow: 'demo', operation: 'session', subject, input: {}, trigger: { id: 'session-' + subject, name: 'test', kind: 'manual' } });
  await pollUntil(daemon, async () => (await daemon.jobs.get(id))?.status === 'running');
  return id;
}

async function release(p: TestProject, daemon: Daemon, id: string, subject: string): Promise<void> {
  await writeFile(join(p.data, 'release-' + subject), '1');
  await pollUntil(daemon, async () => (await daemon.jobs.get(id))?.status === 'done', 30_000);
}

const note = (id: string, subject: string, text: string, workflow = 'demo'): Record<string, string> => ({ id, workflow, subject, text });
const stored = async (p: TestProject): Promise<NoteRecord[]> => (await p.backend.docs.list<NoteRecord>(NOTES_COLLECTION)).map((item) => item.value);
const record = async (p: TestProject, subject: string, id: string): Promise<NoteRecord | undefined> => (await p.backend.docs.get<NoteRecord>(NOTES_COLLECTION, noteKey('demo', subject, id)))?.value;
const inputOf = async (job: JobRecord | undefined): Promise<OperationInput> => JSON.parse(await readFile(runPath(job?.run?.runDir ?? '', 'input'), 'utf8')) as OperationInput;

test('AC1: a note returned while an interactive run of its subject is live and its pane is idle or working is typed into that session once', async () => {
  for (const status of ['idle', 'working']) {
    const p = await project();
    const typed: string[] = [];
    const daemon = p.daemon({ herdr: notesHerdr(typed, () => status) });
    await daemon.acquireLeader();
    const session = await startSession(daemon, 'item-1');
    await publish(daemon, { notes: [note('c-1', 'item-1', 'Please  also\n\tcheck the footer.')] });
    await pollUntil(daemon, async () => typed.length > 0);
    for (let i = 0; i < 3; i += 1) await daemon.poll();
    assert.deepEqual(typed, ['[operator note c-1] Please also check the footer.'], status);
    const kept = await record(p, 'item-1', 'c-1');
    assert.equal(kept?.state, 'delivered');
    assert.deepEqual(kept?.deliveries.map((delivery) => [delivery.how, delivery.job]), [['typed', session]]);
    assert.ok(p.lines.some((line) => line.includes('typed a note into the live session of its subject') && line.includes('note=c-1')));
    assert.ok(!p.lines.some((line) => line.includes('check the footer')), 'the text is never logged');
    await release(p, daemon, session, 'item-1');
  }
});

test('a note whose typing fails is retried by a later poll, and the terminal error that carries its line never puts the text in a log', async () => {
  const p = await project();
  const typed: string[] = [];
  let failures = 1;
  const herdr = notesHerdr(typed, () => 'working');
  const daemon = p.daemon({
    herdr: {
      ...herdr,
      runInPane: async (pane, command) => {
        if (command.startsWith('[operator note') && failures > 0) {
          failures -= 1;
          throw new OperatorError('HERDR_FAILED', `herdr pane run ${pane} ${command} failed`);
        }
        await herdr.runInPane(pane, command);
      },
    },
  });
  await daemon.acquireLeader();
  const session = await startSession(daemon, 'item-9');
  await publish(daemon, { notes: [note('c-9', 'item-9', 'Mind the secret footer.')] });
  await pollUntil(daemon, async () => typed.length > 0);
  for (let i = 0; i < 3; i += 1) await daemon.poll();
  assert.deepEqual(typed, ['[operator note c-9] Mind the secret footer.']);
  assert.equal((await record(p, 'item-9', 'c-9'))?.deliveries.length, 1);
  assert.ok(p.lines.some((line) => line.includes('could not type a note') && line.includes('error=HERDR_FAILED')));
  assert.ok(!p.lines.some((line) => line.includes('secret footer')), 'the text is never logged');
  await release(p, daemon, session, 'item-9');
});

test('at most ten notes are typed into one session per poll, oldest first; the rest wait for the next poll', async () => {
  const p = await project();
  const typed: string[] = [];
  let status = 'blocked';
  const daemon = p.daemon({ herdr: notesHerdr(typed, () => status) });
  await daemon.acquireLeader();
  const session = await startSession(daemon, 'item-5');
  await publish(daemon, { notes: Array.from({ length: 12 }, (_, index) => note('c-' + index, 'item-5', 'Point ' + index + '.')) });
  await daemon.poll();
  assert.deepEqual(typed, [], 'a blocked pane gets none');
  status = 'working';
  await daemon.poll();
  assert.deepEqual(typed, Array.from({ length: 10 }, (_, index) => '[operator note c-' + index + '] Point ' + index + '.'));
  assert.deepEqual((await stored(p)).filter((one) => one.state === 'pending').map((one) => one.id).sort(), ['c-10', 'c-11']);
  await daemon.poll();
  assert.deepEqual(typed.slice(10), ['[operator note c-10] Point 10.', '[operator note c-11] Point 11.']);
  assert.ok((await stored(p)).every((one) => one.state === 'delivered' && one.text === undefined), 'a typed note keeps no text');
  await release(p, daemon, session, 'item-5');
});

test('AC2: the same note id returned in ten discovery cycles and once more after a restart is stored once and delivered once', async () => {
  const p = await project();
  const typed: string[] = [];
  const herdr = notesHerdr(typed, () => 'working');
  const daemon = p.daemon({ herdr });
  await daemon.acquireLeader();
  const session = await startSession(daemon, 'item-2');
  for (let cycle = 0; cycle < 10; cycle += 1) await publish(daemon, { notes: [note('c-2', 'item-2', 'Use the staging data.')] });
  await p.backend.locks.release('leader');
  const restarted = p.daemon({ herdr });
  assert.equal(await restarted.acquireLeader(), true);
  await publish(restarted, { notes: [note('c-2', 'item-2', 'Use the staging data.')] });
  for (let i = 0; i < 3; i += 1) await restarted.poll();
  assert.equal((await stored(p)).length, 1);
  assert.deepEqual(typed, ['[operator note c-2] Use the staging data.']);
  assert.equal((await record(p, 'item-2', 'c-2'))?.deliveries.length, 1);
  assert.equal(p.lines.filter((line) => line.includes('stored a note for its subject')).length, 1);
  await release(p, restarted, session, 'item-2');
});

test('AC3: while the pane reports blocked, unknown or nothing, the note is not typed; it is typed at the first poll after the pane reports idle or working', async () => {
  const p = await project();
  const typed: string[] = [];
  let status: string | Error = 'blocked';
  const daemon = p.daemon({ herdr: notesHerdr(typed, () => status) });
  await daemon.acquireLeader();
  const session = await startSession(daemon, 'item-3');
  await publish(daemon, { notes: [note('c-3', 'item-3', 'Wait for the review.')] });
  for (const read of ['blocked', 'unknown', new Error('herdr did not answer'), 'blocked']) {
    status = read;
    for (let i = 0; i < 2; i += 1) await daemon.poll();
    assert.deepEqual(typed, [], String(read));
  }
  assert.equal((await record(p, 'item-3', 'c-3'))?.state, 'pending');
  status = 'working';
  await daemon.poll();
  assert.deepEqual(typed, ['[operator note c-3] Wait for the review.']);
  status = 'idle';
  await release(p, daemon, session, 'item-3');
});

test('AC4: a note returned while no run of its subject is live is in the next run\'s input, in order with the subject\'s other pending notes, and marked delivered with that job', async () => {
  const p = await project();
  const daemon = p.daemon();
  await daemon.acquireLeader();
  // The subject's next run is queued for later, so the runtime knows the subject and nothing runs it yet.
  const { id } = await enqueue(daemon.jobs, { project: 'demo', workflow: 'demo', operation: 'work', subject: 'item-4', input: { seconds: 1 }, trigger: { id: 'later', name: 'test', kind: 'manual' }, notBefore: new Date(Date.now() + 3_600_000).toISOString() });
  await publish(daemon, { notes: [note('c-41', 'item-4', 'First.'), note('c-42', 'item-4', 'Second.')] });
  await publish(daemon, { notes: [note('c-43', 'item-4', 'Third.')] });
  for (let i = 0; i < 2; i += 1) await daemon.poll();
  assert.deepEqual((await stored(p)).map((kept) => kept.state), ['pending', 'pending', 'pending']);
  await daemon.jobs.update(id, (job) => { delete job.notBefore; return job; });
  await pollUntil(daemon, async () => (await daemon.jobs.get(id))?.status === 'done');
  const input = await inputOf(await daemon.jobs.get(id));
  assert.deepEqual(input.notes?.map((handed) => [handed.id, handed.text]), [['c-41', 'First.'], ['c-42', 'Second.'], ['c-43', 'Third.']]);
  for (const handed of ['c-41', 'c-42', 'c-43']) {
    const kept = await record(p, 'item-4', handed);
    assert.equal(kept?.state, 'delivered');
    assert.deepEqual(kept?.deliveries.map((delivery) => [delivery.how, delivery.job]), [['input', id]]);
  }
  assert.equal(p.lines.filter((line) => line.includes('handed a note in the input of its subject')).length, 3);
  // A later run of the subject carries none of them again.
  const [finish] = await jobsBy(daemon, 'finish', 'item-4');
  await pollUntil(daemon, async () => (await daemon.jobs.get(finish?.id ?? ''))?.status === 'done');
  assert.equal((await inputOf(await daemon.jobs.get(finish?.id ?? ''))).notes, undefined);
});

const WAITING = { status: 'waiting', wait: { on: 'answer', subject: 'item-5', key: 'q5', resume: 'answered', member: 'slot-a' } };

test('AC5: with workflows.<wf>.notes.start set, a note on a subject that waits with no run starts the named operation once, in the subject\'s slot, with the note in its input', async () => {
  const p = await project();
  const workflow = p.manifest.workflows.get('demo');
  assert.ok(workflow);
  workflow.notes = { start: 'noted' };
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await publish(daemon, WAITING, 'item-5');
  await publish(daemon, { notes: [note('c-5', 'item-5', 'The client prefers blue.')] });
  await pollUntil(daemon, async () => (await jobsBy(daemon, 'noted', 'item-5'))[0]?.status === 'done');
  for (let i = 0; i < 3; i += 1) await daemon.poll();
  await publish(daemon, { notes: [note('c-5', 'item-5', 'The client prefers blue.')] });
  const started = await jobsBy(daemon, 'noted', 'item-5');
  assert.equal(started.length, 1);
  assert.equal(started[0]?.trigger.kind, 'note');
  assert.equal(started[0]?.member, 'slot-a');
  assert.equal(started[0]?.run?.slot?.member, 'slot-a');
  assert.deepEqual((await inputOf(started[0])).notes?.map((handed) => handed.id), ['c-5']);
  assert.deepEqual((await record(p, 'item-5', 'c-5'))?.deliveries.map((delivery) => [delivery.how, delivery.job]), [['started', started[0]?.id]]);
  assert.equal((await daemon.waits.listOpen({ subject: 'item-5' })).length, 1, 'a note never resolves the wait');
  assert.ok(p.lines.some((line) => line.includes('a note on a subject that waits started the operation')));
});

test('AC5: without workflows.<wf>.notes.start nothing starts, and the note waits for the subject\'s next run', async () => {
  const p = await project();
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await publish(daemon, WAITING, 'item-5');
  await publish(daemon, { notes: [note('c-5', 'item-5', 'The client prefers blue.')] });
  for (let i = 0; i < 5; i += 1) { await daemon.poll(); await sleep(50); }
  assert.deepEqual(await jobsBy(daemon, 'noted'), []);
  assert.equal((await record(p, 'item-5', 'c-5'))?.state, 'pending');
  const answered = await fireTrigger(p.manifest, daemon.jobs, daemon.waits, { workflow: 'demo', name: 'answer', subject: 'item-5', key: 'q5', input: { answer: 'yes' } });
  const resumed = answered.resumed[0]?.jobId ?? '';
  await pollUntil(daemon, async () => (await daemon.jobs.get(resumed))?.status === 'done');
  assert.deepEqual((await inputOf(await daemon.jobs.get(resumed))).notes?.map((handed) => handed.id), ['c-5']);
  assert.deepEqual((await record(p, 'item-5', 'c-5'))?.deliveries.map((delivery) => [delivery.how, delivery.job]), [['input', resumed]]);
});

test('AC6: a result with an invalid note keeps its next and wait, and drops that note with the reason on the job', async () => {
  const p = await project();
  const daemon = p.daemon();
  await daemon.acquireLeader();
  const job = await publish(daemon, {
    status: 'waiting',
    wait: { on: 'answer', subject: 'item-6', key: 'q6', resume: 'answered' },
    next: [{ operation: 'publish', subject: 'item-6', input: { result: { contract: 1, status: 'noop' } } }],
    notes: [note('ok-1', 'item-6', 'Fine.'), note('', 'item-6', 'secret words'), note('n-2', 'item-6', 'secret words', 'nope'), note('n-3', 'item-6', 'y'.repeat(2001)), 'not a note'],
  });
  assert.equal(job.status, 'waiting');
  assert.equal(job.outcome?.next.length, 1);
  assert.equal((await daemon.waits.listOpen({ subject: 'item-6' })).length, 1);
  const history = job.history.find((entry) => entry.event === 'notes dropped')?.detail ?? '';
  assert.match(history, /^4 note\(s\) dropped: notes\[1\]\.id: .*notes\[2\]\.workflow: .*notes\[3\]\.text: .*notes\[4\]: /);
  assert.ok(!history.includes('secret') && !history.includes('yyy'));
  // The valid note is kept; the request the same result made may already have taken it.
  assert.deepEqual((await stored(p)).map((kept) => [kept.id, kept.state === 'dropped']), [['ok-1', false]]);
});

test('AC6: a note for an ended or unknown subject is dropped with a reason and raises a root inbox notice', async () => {
  const p = await project('root: { monitor: false }');
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await publish(daemon, { status: 'noop' }, 'item-7');
  await publish(daemon, { notes: [note('n-7', 'item-7', 'Before the end.')] });
  assert.equal((await record(p, 'item-7', 'n-7'))?.state, 'pending');
  await publish(daemon, { endSubjects: ['item-7'] });
  await publish(daemon, { notes: [note('n-8', 'item-7', 'After the end.'), note('n-9', 'item-404', 'Nobody knows it.')] });
  for (let i = 0; i < 2; i += 1) await daemon.poll();
  assert.deepEqual([await record(p, 'item-7', 'n-7'), await record(p, 'item-7', 'n-8'), await record(p, 'item-404', 'n-9')].map((kept) => [kept?.state, kept?.reason]),
    [['dropped', ENDED_SUBJECT], ['dropped', ENDED_SUBJECT], ['dropped', UNKNOWN_SUBJECT]]);
  const notices = (await p.backend.docs.list<InboxItem>(ROOT_INBOX_COLLECTION)).map((item) => item.value.text).filter((text) => text.includes('dropped')).sort();
  assert.equal(notices.length, 3);
  assert.match(notices.join('\n'), /note n-9 for demo\/item-404 was dropped \(unknown subject/);
  assert.ok(notices.every((text) => !/Before the end|After the end|Nobody knows/.test(text)));
  const warned = p.lines.filter((line) => line.includes(' WARN ') && line.includes('dropped a note'));
  assert.equal(warned.length, 3);
  assert.ok(warned.every((line) => !/Before the end|After the end|Nobody knows/.test(line)));
});

test('a pending note is dropped after seven days, and a dropped note is never handed to a run', async () => {
  const p = await project();
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await publish(daemon, { status: 'noop' }, 'item-8');
  await publish(daemon, { notes: [note('old', 'item-8', 'Stale.')] });
  await daemon.poll(new Date(Date.now() + 6 * 86_400_000));
  assert.equal((await record(p, 'item-8', 'old'))?.state, 'pending');
  await daemon.poll(new Date(Date.now() + 8 * 86_400_000));
  const kept = await record(p, 'item-8', 'old');
  assert.equal(kept?.state, 'dropped');
  assert.match(kept?.reason ?? '', /pending for more than 7 days/);
  const next = await publish(daemon, { status: 'noop' }, 'item-8');
  assert.equal((await inputOf(next)).notes, undefined);
});
