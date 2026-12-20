import { after, test, type TestContext } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JobRecord } from './jobs.ts';
import { droppedDetail, ENDED_SUBJECT, NOTE_LIMITS, NOTE_TOMBSTONE_MS, NOTES_COLLECTION, noteKey, noteLine, NoteStore, notesSummary, parseNotes, UNKNOWN_SUBJECT, type NoteRecord } from './notes.ts';
import { createFileBackend } from './state/file.ts';
import type { DocStore } from './state/types.ts';

const dirs: string[] = [];
after(async () => { for (const dir of dirs) await rm(dir, { recursive: true, force: true }); });

const RETENTION = { done: 86_400_000, noop: 86_400_000, failed: 86_400_000, waiting: 86_400_000 };
const WORKFLOWS = new Set(['demo']);

async function docs(): Promise<DocStore> {
  const dir = await mkdtemp(join(tmpdir(), 'operator-notes-'));
  dirs.push(dir);
  return createFileBackend(dir, 'op-demo').docs;
}

function job(id: string, subject: string, extra: Partial<JobRecord> = {}): JobRecord {
  const at = extra.createdAt ?? '2026-12-01T10:00:00.000Z';
  return { id, project: 'demo', workflow: 'demo', operation: 'work', subject, input: {}, trigger: { id, name: 'test', kind: 'manual' }, status: 'done', attempt: 1, createdAt: at, updatedAt: at, history: [], ...extra };
}

test('parseNotes keeps the valid notes and names, for each other, the rule it broke without its text', () => {
  const { notes, dropped } = parseNotes([
    { id: 'c-1', workflow: 'demo', subject: 'item-1', text: 'Fine.' },
    { id: '', workflow: 'demo', subject: 'item-1', text: 'secret' },
    { id: 'x'.repeat(NOTE_LIMITS.id + 1), workflow: 'demo', subject: 'item-1', text: 'secret' },
    { id: 'a\x07b', workflow: 'demo', subject: 'item-1', text: 'secret' },
    { id: 'c-2', workflow: 'other', subject: 'item-1', text: 'secret' },
    { id: 'c-3', workflow: 'demo', subject: 7, text: 'secret' },
    { id: 'c-4', workflow: 'demo', subject: 'item-1', text: '   ' },
    { id: 'c-5', workflow: 'demo', subject: 'item-1', text: 's'.repeat(NOTE_LIMITS.text + 1) },
    { id: 'c-6', workflow: 'demo', subject: '', text: 's'.repeat(NOTE_LIMITS.text) },
    'secret',
  ], WORKFLOWS);
  assert.deepEqual(notes.map((kept) => kept.id), ['c-1', 'c-6']);
  assert.deepEqual(dropped.map((reason) => reason.split(':')[0]), ['notes[1].id', 'notes[2].id', 'notes[3].id', 'notes[4].workflow', 'notes[5].subject', 'notes[6].text', 'notes[7].text', 'notes[9]']);
  assert.ok(dropped.every((reason) => !reason.includes('secret')));
  assert.deepEqual(parseNotes(undefined, WORKFLOWS), { notes: [], dropped: [] });
  assert.deepEqual(parseNotes({ id: 'c-1' }, WORKFLOWS), { notes: [], dropped: ['notes: expected an array'] });
});

test('parseNotes reads at most 100 notes of one result and says how many it dropped', () => {
  const list = Array.from({ length: 103 }, (_, index) => ({ id: 'n-' + index, workflow: 'demo', subject: 'item-1', text: 'note ' + index }));
  const { notes, dropped } = parseNotes(list, WORKFLOWS);
  assert.equal(notes.length, NOTE_LIMITS.perResult);
  assert.equal(notes.at(-1)?.id, 'n-99');
  assert.deepEqual(dropped, ['notes: 3 beyond the first 100 dropped']);
  assert.match(droppedDetail(Array.from({ length: 7 }, (_, index) => 'r' + index)), /^7 note\(s\) dropped: r0; r1; r2; r3; r4; and 2 more$/);
});

test('a typed note is one line: its id, then its text with every run of whitespace one space and no control characters', () => {
  assert.equal(noteLine({ id: 'c-1', text: '  Check\r\n the\tfooter\x1b[31m  please ' }), '[operator note c-1] Check the footer [31m please');
});

test('the same workflow, subject and id is one note however often it arrives; a known subject keeps it pending', async () => {
  const store = new NoteStore(await docs(), RETENTION);
  await store.docs.create('jobs', 'j1', job('j1', 'item-1'));
  const first = await store.apply([{ id: 'c-1', workflow: 'demo', subject: 'item-1', text: 'One.' }], { by: 'j9' });
  const again = await store.apply([{ id: 'c-1', workflow: 'demo', subject: 'item-1', text: 'Changed.' }], { by: 'cli' });
  assert.deepEqual(first.map((applied) => [applied.outcome, applied.note.state, applied.note.by]), [['stored', 'pending', 'j9']]);
  assert.deepEqual(again.map((applied) => [applied.outcome, applied.note.text]), [['known', 'One.']]);
  assert.equal((await store.docs.list(NOTES_COLLECTION)).length, 1);
  // The same id on another subject is another note.
  await store.docs.create('jobs', 'j2', job('j2', 'item-2'));
  assert.equal((await store.apply([{ id: 'c-1', workflow: 'demo', subject: 'item-2', text: 'Two.' }], { by: 'cli' }))[0]?.outcome, 'stored');
});

test('a note for a subject nothing names is dropped as unknown, unless the same result starts that subject', async () => {
  const store = new NoteStore(await docs(), RETENTION);
  const [unknown] = await store.apply([{ id: 'c-1', workflow: 'demo', subject: 'item-9', text: 'x' }], { by: 'cli' });
  assert.deepEqual([unknown?.note.state, unknown?.note.reason, unknown?.note.announce], ['dropped', UNKNOWN_SUBJECT, 'due']);
  const [started] = await store.apply([{ id: 'c-2', workflow: 'demo', subject: 'item-9', text: 'x' }], { by: 'j1', starts: { workflow: 'demo', subjects: ['item-9'] } });
  assert.equal(started?.note.state, 'pending');
  // An open wait names a subject too.
  await store.docs.create('waits', 'w1', { id: 'w1', workflow: 'demo', subject: 'item-8', status: 'open', createdAt: '2026-12-01T10:00:00.000Z' });
  assert.equal((await store.apply([{ id: 'c-3', workflow: 'demo', subject: 'item-8', text: 'x' }], { by: 'cli' }))[0]?.note.state, 'pending');
});

test('a note for a subject a result ended, with nothing naming it since, is dropped as ended', async () => {
  const store = new NoteStore(await docs(), RETENTION);
  await store.docs.create('jobs', 'j1', job('j1', 'item-1', { createdAt: '2026-12-01T10:00:00.000Z' }));
  await store.docs.create('jobs', 'j2', job('j2', '', { createdAt: '2026-12-01T11:00:00.000Z', outcome: { finishedAt: '2026-12-01T11:00:05.000Z', status: 'done', evidence: [], next: [], endSubjects: ['item-1', 'item-2'] } }));
  await store.docs.create('jobs', 'j3', job('j3', 'item-2', { createdAt: '2026-12-01T12:00:00.000Z' }));
  const applied = await store.apply([
    { id: 'c-1', workflow: 'demo', subject: 'item-1', text: 'x' },
    { id: 'c-2', workflow: 'demo', subject: 'item-2', text: 'x' },
  ], { by: 'cli' });
  assert.deepEqual(applied.map((one) => [one.note.subject, one.note.state, one.note.reason ?? null]), [['item-1', 'dropped', ENDED_SUBJECT], ['item-2', 'pending', null]]);
});

test('a run takes the pending notes of its subject oldest first, at most 100, and a retry of the same job takes those it was handed', async () => {
  const store = new NoteStore(await docs(), RETENTION);
  await store.docs.create('jobs', 'j0', job('j0', 'item-1'));
  await store.apply(Array.from({ length: 60 }, (_, index) => ({ id: 'a-' + index, workflow: 'demo', subject: 'item-1', text: 'a' })), { by: 'j1' });
  await store.apply(Array.from({ length: 60 }, (_, index) => ({ id: 'b-' + index, workflow: 'demo', subject: 'item-1', text: 'b' })), { by: 'j2' });
  const taken = await store.forRun({ id: 'j5', workflow: 'demo', subject: 'item-1' });
  assert.equal(taken.length, NOTE_LIMITS.input);
  assert.deepEqual(taken.slice(0, 3).map((one) => one.id), ['a-0', 'a-1', 'a-2']);
  assert.equal(taken[60]?.id, 'b-0');
  const first = taken[0] as NoteRecord;
  assert.ok(await store.deliver(first, 'input', 'j5'));
  assert.equal(await store.deliver(first, 'typed', 'j6'), undefined, 'a delivered note is not delivered again');
  assert.equal((await store.forRun({ id: 'j5', workflow: 'demo', subject: 'item-1' }))[0]?.id, 'a-0');
  assert.equal((await store.forRun({ id: 'j7', workflow: 'demo', subject: 'item-1' }))[0]?.id, 'a-1');
  assert.deepEqual(await store.deliveredTo({ id: 'j5', workflow: 'demo', subject: 'item-1' }), [{ id: 'a-0', how: 'input', at: (await store.get(noteKey('demo', 'item-1', 'a-0')))?.deliveries[0]?.at }]);
  // A line the terminal refused is taken back, so a later poll types it.
  const second = taken[1] as NoteRecord;
  await store.deliver(second, 'typed', 'j6');
  await store.undeliver(second, 'typed', 'j6');
  assert.equal((await store.get(noteKey('demo', 'item-1', 'a-1')))?.state, 'pending');
});

test('dropped notes raise one notice each, and the status summary counts pending ones and shows the newest dropped five', async () => {
  const store = new NoteStore(await docs(), RETENTION);
  await store.docs.create('jobs', 'j0', job('j0', 'item-1'));
  await store.apply([{ id: 'p-1', workflow: 'demo', subject: 'item-1', text: 'x' }], { by: 'cli' });
  await store.apply(Array.from({ length: 7 }, (_, index) => ({ id: 'u-' + index, workflow: 'demo', subject: 'gone-' + index, text: 'secret' })), { by: 'cli' });
  const due = await store.due();
  assert.equal(due.length, 7);
  assert.ok(await store.claimNotice(due[0] as NoteRecord));
  assert.equal(await store.claimNotice(due[0] as NoteRecord), undefined, 'one daemon raises a notice');
  assert.equal((await store.due()).length, 6);
  const summary = await notesSummary(store.docs);
  assert.equal(summary.pending, 1);
  assert.equal(summary.dropped.length, NOTE_LIMITS.droppedShown);
  assert.deepEqual(Object.keys(summary.dropped[0] ?? {}), ['id', 'subject', 'reason']);
  assert.ok(!JSON.stringify(summary).includes('secret'));
});

const DAY = 86_400_000;

/** A clock the file driver's expiry and the store read alike. */
function clockOf(t: TestContext, start: string): { at(): Date; pass(ms: number): void } {
  let now = Date.parse(start);
  t.mock.method(Date, 'now', () => now);
  return { at: () => new Date(now), pass: (ms: number) => { now += ms; } };
}

test('a delivered note returned every cycle is never delivered again: not after the retention, nor 180 days after its delivery', async (t) => {
  const store = new NoteStore(await docs(), RETENTION);
  const clock = clockOf(t, '2027-01-01T00:00:00.000Z');
  await store.docs.create('jobs', 'j1', job('j1', 'item-1'));
  const request = { id: 'c-1', workflow: 'demo', subject: 'item-1', text: 'Ship it.' };
  const [first] = await store.apply([request], { by: 'j1', now: clock.at() });
  assert.ok(first && await store.deliver(first.note, 'typed', 'j2', clock.at()));
  // Each gap is past the one-day retention; together they pass 180 days twice over.
  for (const days of [3, 120, 120, 150]) {
    clock.pass(days * DAY);
    const [again] = await store.apply([request], { by: 'j3', now: clock.at() });
    assert.deepEqual([again?.outcome, again?.note.state, again?.note.deliveries.length], ['known', 'delivered', 1], 'after ' + days + ' days');
    assert.equal(again?.note.lastSeen, clock.at().toISOString());
  }
  assert.deepEqual(await store.pending(), []);
  assert.deepEqual(await store.forRun({ id: 'j9', workflow: 'demo', subject: 'item-1' }), []);
  // An id nothing returns for 180 days is forgotten: storage stays bounded.
  clock.pass(NOTE_TOMBSTONE_MS + DAY);
  assert.equal(await store.get(noteKey('demo', 'item-1', 'c-1')), undefined);
});

test('tombstones carry no text: a typed or dropped note at once, a note handed in an input once its job can no longer retry', async (t) => {
  const store = new NoteStore(await docs(), RETENTION);
  const clock = clockOf(t, '2027-01-01T00:00:00.000Z');
  await store.docs.create('jobs', 'j0', job('j0', 'item-1'));
  const applied = await store.apply([
    { id: 'typed', workflow: 'demo', subject: 'item-1', text: 'secret one' },
    { id: 'dropped', workflow: 'demo', subject: 'item-1', text: 'secret two' },
    { id: 'input', workflow: 'demo', subject: 'item-1', text: 'secret three' },
    { id: 'healed', workflow: 'demo', subject: 'item-1', text: 'secret four' },
    { id: 'unknown', workflow: 'demo', subject: 'item-404', text: 'secret five' },
  ], { by: 'j0', now: clock.at() });
  const [typed, dropped, input, healed] = applied.map((one) => one.note);
  assert.ok(typed && dropped && input && healed);
  await store.deliver(typed, 'typed', 'j1');
  await store.drop(dropped, 'pending for more than 7 days: no run of its subject took it');
  // A job that may retry reads its notes again; once it ended for good, their text is gone.
  await store.docs.create('jobs', 'j5', job('j5', 'item-1', { status: 'running' }));
  await store.deliver(input, 'input', 'j5');
  assert.deepEqual((await store.forRun({ id: 'j5', workflow: 'demo', subject: 'item-1' })).map((one) => [one.id, one.text]), [['input', 'secret three'], ['healed', 'secret four']]);
  await store.settleJob({ id: 'j5', workflow: 'demo', subject: 'item-1' });
  assert.deepEqual((await store.forRun({ id: 'j5', workflow: 'demo', subject: 'item-1' })).map((one) => one.id), ['healed']);
  // A job that ended without being settled loses the text when the id returns.
  await store.docs.create('jobs', 'j6', job('j6', 'item-1', { status: 'failed' }));
  await store.deliver(healed, 'started', 'j6');
  await store.apply([{ id: 'healed', workflow: 'demo', subject: 'item-1', text: 'secret four' }], { by: 'j7', now: clock.at() });
  const all = (await store.docs.list<NoteRecord>(NOTES_COLLECTION)).map((item) => item.value);
  assert.equal(all.length, 5);
  assert.ok(all.every((one) => one.state !== 'pending' && !('text' in one)), JSON.stringify(all.map((one) => [one.id, one.state])));
  assert.ok(!JSON.stringify(all).includes('secret'));
  // A line the terminal refused is pending again, with its text.
  const [back] = await store.apply([{ id: 'back', workflow: 'demo', subject: 'item-1', text: 'secret six' }], { by: 'j0', now: clock.at() });
  assert.ok(back);
  await store.deliver(back.note, 'typed', 'j1');
  assert.equal((await store.undeliver(back.note, 'typed', 'j1'))?.text, 'secret six');
});

test('the tombstones of an ended subject expire a retention after the end, unless the subject is started again', async (t) => {
  const store = new NoteStore(await docs(), RETENTION);
  const clock = clockOf(t, '2027-01-01T00:00:00.000Z');
  for (const subject of ['item-1', 'item-2']) await store.docs.create('jobs', 'j-' + subject, job('j-' + subject, subject, { createdAt: clock.at().toISOString() }));
  const applied = await store.apply([
    { id: 'c-1', workflow: 'demo', subject: 'item-1', text: 'x' },
    { id: 'c-2', workflow: 'demo', subject: 'item-1', text: 'x' },
    { id: 'c-3', workflow: 'demo', subject: 'item-2', text: 'x' },
  ], { by: 'j0', now: clock.at() });
  await store.deliver(applied[0]?.note as NoteRecord, 'typed', 'j1');
  clock.pass(60_000);
  const endedAt = clock.at().toISOString();
  await store.docs.create('jobs', 'j-end', job('j-end', '', { createdAt: endedAt, outcome: { finishedAt: endedAt, status: 'done', evidence: [], next: [], endSubjects: ['item-1', 'item-2'] } }));
  assert.equal(await store.endSubject('demo', 'item-1', clock.at()), 1);
  await store.endSubject('demo', 'item-2', clock.at());
  const ended = await store.ofSubject('demo', 'item-1');
  assert.deepEqual(ended.map((one) => [one.id, one.state, one.reason ?? null, one.endedAt, 'text' in one]), [['c-1', 'delivered', null, endedAt, false], ['c-2', 'dropped', ENDED_SUBJECT, endedAt, false]]);
  // item-2 is started again: once its id returns, its tombstone is the subject's again.
  clock.pass(2 * DAY - 120_000);
  await store.docs.create('jobs', 'j-again', job('j-again', 'item-2', { createdAt: clock.at().toISOString() }));
  // Within the retention a returned id is still known, never stored again.
  clock.pass(60_000);
  assert.equal((await store.apply([{ id: 'c-3', workflow: 'demo', subject: 'item-2', text: 'x' }], { by: 'j9', now: clock.at() }))[0]?.note.endedAt, undefined);
  clock.pass(RETENTION.done);
  assert.deepEqual(await store.ofSubject('demo', 'item-1'), []);
  assert.deepEqual((await store.ofSubject('demo', 'item-2')).map((one) => one.id), ['c-3']);
});
