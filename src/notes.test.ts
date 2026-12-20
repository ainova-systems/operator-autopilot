import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JobRecord } from './jobs.ts';
import { droppedDetail, ENDED_SUBJECT, NOTE_LIMITS, NOTES_COLLECTION, noteKey, noteLine, NoteStore, notesSummary, parseNotes, UNKNOWN_SUBJECT, type NoteRecord } from './notes.ts';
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
