import { stableId, type JobRecord } from './jobs.ts';
import { OperatorError } from './errors.ts';
import type { Manifest } from './manifest.ts';
import type { DocStore } from './state/types.ts';
import { SUBJECT_TABS_COLLECTION, type SubjectTab } from './subject-tabs.ts';
import type { WaitRecord } from './waits.ts';

/**
 * Notes (docs/notes.md): a person's note about a task, handed to that task's run. A project's discovery
 * returns them in its result, or a person runs `operator note`; the runtime stores each once, by its
 * workflow, subject and id, and hands it to a live interactive session of its subject, else to the
 * input of the subject's next run. A note never answers a question, resolves a wait or decides
 * anything: it is text the run reads.
 */
export const NOTES_COLLECTION = 'notes';

/** Every limit docs/notes.md names. Texts are counted in characters. */
export const NOTE_LIMITS = { perResult: 100, id: 200, text: 2000, input: 100, droppedShown: 5 } as const;

/** A note no run has taken this long after it arrived is dropped: a pending note is never kept forever. */
export const NOTE_PENDING_MS = 7 * 86_400_000;
const DAY_MS = 86_400_000;

export interface NoteRequest { id: string; workflow: string; subject: string; text: string }

export type NoteState = 'pending' | 'delivered' | 'dropped';

/** `typed` into a live interactive session; in the `input` of the subject's next run; in the input of the run it `started`. */
export type NoteHow = 'typed' | 'input' | 'started';

export interface NoteDelivery { how: NoteHow; job: string; at: string }

/** Collection `notes`, key `noteKey(workflow, subject, id)`: written create-only, so one id is one note. */
export interface NoteRecord {
  id: string;
  workflow: string;
  subject: string;
  text: string;
  createdAt: string;
  /** The note's place in the list that brought it, so notes stored in the same millisecond keep their order. */
  order: number;
  /** The job whose result carried it, or `cli`. */
  by: string;
  state: NoteState;
  deliveries: NoteDelivery[];
  /** Why it was dropped. */
  reason?: string;
  droppedAt?: string;
  /** Set on a dropped note until a daemon has raised its notice. */
  announce?: 'due';
  updatedAt: string;
}

/** A note as a run's input file carries it. */
export interface NoteInput { id: string; text: string; createdAt: string }

/** What storing one note did: `stored` a new note (pending or dropped), or found it `known`. */
export interface NoteApplied { note: NoteRecord; outcome: 'stored' | 'known' }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Control characters: C0, DEL and C1. */
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
const CONTROL_ALL = /[\x00-\x1f\x7f-\x9f]/g;

export function noteKey(workflow: string, subject: string, id: string): string {
  return stableId('n', workflow, subject, id);
}

export function keyOf(note: Pick<NoteRecord, 'workflow' | 'subject' | 'id'>): string {
  return noteKey(note.workflow, note.subject, note.id);
}

/** Oldest first; notes of one list keep its order. */
export function noteOrder(a: NoteRecord, b: NoteRecord): number {
  return a.createdAt.localeCompare(b.createdAt) || a.order - b.order || a.id.localeCompare(b.id);
}

/** The line typed into a live session: the id, then the text on one line. */
export function noteLine(note: Pick<NoteRecord, 'id' | 'text'>): string {
  return '[operator note ' + note.id + '] ' + note.text.replace(CONTROL_ALL, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Reads a result's `notes` (or the one note `operator note` makes): the notes to store, and why each
 * other one was dropped. A reason names the note's place and the rule it broke, never its text.
 */
export function parseNotes(raw: unknown, workflows: { has(name: string): boolean }): { notes: NoteRequest[]; dropped: string[] } {
  if (raw === undefined || raw === null) return { notes: [], dropped: [] };
  if (!Array.isArray(raw)) return { notes: [], dropped: ['notes: expected an array'] };
  const notes: NoteRequest[] = [];
  const dropped: string[] = [];
  raw.slice(0, NOTE_LIMITS.perResult).forEach((item: unknown, index: number) => {
    const path = 'notes[' + index + ']';
    if (!isObject(item)) { dropped.push(path + ': expected {id, workflow, subject, text}'); return; }
    const { id, workflow, subject, text } = item;
    if (typeof id !== 'string' || id.length < 1 || id.length > NOTE_LIMITS.id || CONTROL.test(id)) dropped.push(path + '.id: expected 1 to ' + NOTE_LIMITS.id + ' characters without control characters');
    else if (typeof workflow !== 'string' || !workflows.has(workflow)) dropped.push(path + '.workflow: expected a workflow of the manifest');
    else if (typeof subject !== 'string') dropped.push(path + '.subject: expected a string');
    else if (typeof text !== 'string' || text.trim() === '' || text.length > NOTE_LIMITS.text) dropped.push(path + '.text: expected 1 to ' + NOTE_LIMITS.text + ' characters');
    else notes.push({ id, workflow, subject, text });
  });
  if (raw.length > NOTE_LIMITS.perResult) dropped.push('notes: ' + (raw.length - NOTE_LIMITS.perResult) + ' beyond the first ' + NOTE_LIMITS.perResult + ' dropped');
  return { notes, dropped };
}

/** The reasons as one line for a job's history: the first five, and how many more. */
export function droppedDetail(dropped: string[]): string {
  const shown = 5;
  return dropped.length + ' note(s) dropped: ' + dropped.slice(0, shown).join('; ') + (dropped.length > shown ? '; and ' + (dropped.length - shown) + ' more' : '');
}

/** How long a note record is kept: a pending one past its seven days, the others as the runtime keeps jobs. */
function ttlFor(state: NoteState, retention: Manifest['runtime']['retentionMs']): number {
  switch (state) {
    case 'pending': return Math.max(retention.waiting, NOTE_PENDING_MS + DAY_MS);
    case 'delivered': return retention.done;
    case 'dropped': return retention.failed;
  }
}

/**
 * What the runtime knows of a subject in a workflow, from its own records: `known` while a job, an
 * open wait or a kept tab names it; `ended` once a result ended it (`endSubjects`) and nothing named it
 * since; `unknown` when nothing does.
 */
export type SubjectStanding = 'known' | 'ended' | 'unknown';

/** The runtime's records of one workflow's subjects, read once for every note of one list. */
class SubjectBook {
  readonly lastJob = new Map<string, string>();
  readonly lastEnd = new Map<string, string>();
  readonly open = new Set<string>();

  constructor(jobs: JobRecord[], waits: WaitRecord[], tabs: SubjectTab[]) {
    for (const job of jobs) {
      const seen = this.lastJob.get(job.subject);
      if (seen === undefined || job.createdAt > seen) this.lastJob.set(job.subject, job.createdAt);
      if (job.outcome && job.outcome.status !== 'failed') {
        for (const subject of job.outcome.endSubjects ?? []) {
          const ended = this.lastEnd.get(subject);
          if (ended === undefined || job.outcome.finishedAt > ended) this.lastEnd.set(subject, job.outcome.finishedAt);
        }
      }
    }
    for (const wait of waits) this.open.add(wait.subject);
    for (const tab of tabs) this.open.add(tab.subject);
  }

  standing(subject: string): SubjectStanding {
    if (this.open.has(subject)) return 'known';
    const job = this.lastJob.get(subject);
    const ended = this.lastEnd.get(subject);
    if (ended !== undefined && (job === undefined || job <= ended)) return 'ended';
    return job !== undefined ? 'known' : 'unknown';
  }
}

async function readBook(docs: DocStore, workflow: string): Promise<SubjectBook> {
  const [jobs, waits, tabs] = await Promise.all([
    docs.list<JobRecord>('jobs', { where: { workflow } }),
    docs.list<WaitRecord>('waits', { where: { status: 'open', workflow } }),
    docs.list<SubjectTab>(SUBJECT_TABS_COLLECTION),
  ]);
  return new SubjectBook(jobs.map((item) => item.value), waits.map((item) => item.value), tabs.map((item) => item.value).filter((tab) => tab.workflow === workflow));
}

export const UNKNOWN_SUBJECT = 'unknown subject: the runtime has no record of it';
export const ENDED_SUBJECT = 'its subject ended';

/** The notes of the runtime's state. */
export class NoteStore {
  readonly docs: DocStore;
  readonly retention: Manifest['runtime']['retentionMs'];

  constructor(docs: DocStore, retention: Manifest['runtime']['retentionMs']) {
    this.docs = docs;
    this.retention = retention;
  }

  async get(key: string): Promise<NoteRecord | undefined> {
    return (await this.docs.get<NoteRecord>(NOTES_COLLECTION, key))?.value;
  }

  /**
   * Stores each note unless one with its workflow, subject and id is there already. A note for a
   * subject the runtime has no record of is dropped as unknown, unless `starts` - the subjects the
   * same result's `next` starts in its workflow - names it; one for an ended subject is dropped.
   */
  async apply(requests: NoteRequest[], context: { by: string; starts?: { workflow: string; subjects: string[] }; now?: Date }): Promise<NoteApplied[]> {
    const now = (context.now ?? new Date()).toISOString();
    const books = new Map<string, SubjectBook>();
    const applied: NoteApplied[] = [];
    for (const [order, request] of requests.entries()) {
      const key = keyOf(request);
      const known = await this.get(key);
      if (known) { applied.push({ note: known, outcome: 'known' }); continue; }
      const started = context.starts?.workflow === request.workflow && context.starts.subjects.includes(request.subject);
      let book = books.get(request.workflow);
      if (!book && !started) { book = await readBook(this.docs, request.workflow); books.set(request.workflow, book); }
      const standing: SubjectStanding = started ? 'known' : book?.standing(request.subject) ?? 'unknown';
      const note: NoteRecord = {
        id: request.id,
        workflow: request.workflow,
        subject: request.subject,
        text: request.text,
        createdAt: now,
        order,
        by: context.by,
        state: standing === 'known' ? 'pending' : 'dropped',
        deliveries: [],
        updatedAt: now,
        ...(standing === 'known' ? {} : { reason: standing === 'ended' ? ENDED_SUBJECT : UNKNOWN_SUBJECT, droppedAt: now, announce: 'due' as const }),
      };
      if ((await this.docs.create(NOTES_COLLECTION, key, note, ttlFor(note.state, this.retention))) === 'created') applied.push({ note, outcome: 'stored' });
      else applied.push({ note: (await this.get(key)) ?? note, outcome: 'known' });
    }
    return applied;
  }

  /** Read-modify-write with compare-and-swap, as JobStore.update; undefined leaves the note as it is. */
  async update(key: string, mutate: (note: NoteRecord) => NoteRecord | undefined): Promise<NoteRecord | undefined> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const current = await this.docs.get<NoteRecord>(NOTES_COLLECTION, key);
      if (!current) return undefined;
      const next = mutate(structuredClone(current.value));
      if (!next) return undefined;
      next.updatedAt = new Date().toISOString();
      if ((await this.docs.replace(NOTES_COLLECTION, key, next, { etag: current.etag, ttlMs: ttlFor(next.state, this.retention), missingIsConflict: true })) === 'written') return next;
    }
    throw new OperatorError('STATE_CONTENTION', 'note ' + key + ' kept changing under eight consecutive updates');
  }

  /** Every pending note, oldest first; `filter` narrows to a workflow, or a workflow and subject. */
  async pending(filter: { workflow?: string; subject?: string } = {}): Promise<NoteRecord[]> {
    const where: Record<string, string> = { state: 'pending' };
    if (filter.workflow !== undefined) where['workflow'] = filter.workflow;
    if (filter.subject !== undefined) where['subject'] = filter.subject;
    return (await this.docs.list<NoteRecord>(NOTES_COLLECTION, { where })).map((item) => item.value).sort(noteOrder);
  }

  /** The notes of a workflow and subject, whatever their state, oldest first. */
  async ofSubject(workflow: string, subject: string): Promise<NoteRecord[]> {
    return (await this.docs.list<NoteRecord>(NOTES_COLLECTION, { where: { workflow, subject } })).map((item) => item.value).sort(noteOrder);
  }

  /**
   * The notes a run's input carries: the subject's pending ones, and those an earlier attempt of the
   * same job took in its input, so a retry reads them too. At most 100, oldest first.
   */
  async forRun(job: Pick<JobRecord, 'id' | 'workflow' | 'subject'>): Promise<NoteRecord[]> {
    return (await this.ofSubject(job.workflow, job.subject))
      .filter((note) => note.state === 'pending' || (note.state === 'delivered' && note.deliveries.some((delivery) => delivery.job === job.id && delivery.how !== 'typed')))
      .slice(0, NOTE_LIMITS.input);
  }

  /** Marks a pending note delivered; undefined when it was no longer pending. */
  deliver(note: NoteRecord, how: NoteHow, job: string, now = new Date()): Promise<NoteRecord | undefined> {
    return this.update(keyOf(note), (current) => {
      if (current.state !== 'pending') return undefined;
      current.state = 'delivered';
      current.deliveries.push({ how, job, at: now.toISOString() });
      return current;
    });
  }

  /** Takes back a delivery that did not happen, e.g. a line the terminal refused, so a later poll tries again. */
  undeliver(note: NoteRecord, how: NoteHow, job: string): Promise<NoteRecord | undefined> {
    return this.update(keyOf(note), (current) => {
      const last = current.deliveries.at(-1);
      if (current.state !== 'delivered' || last?.how !== how || last.job !== job) return undefined;
      current.deliveries.pop();
      current.state = current.deliveries.length > 0 ? 'delivered' : 'pending';
      return current;
    });
  }

  /** Drops a pending note with its reason; its notice is due. Undefined when it was no longer pending. */
  drop(note: NoteRecord, reason: string, now = new Date()): Promise<NoteRecord | undefined> {
    return this.update(keyOf(note), (current) => {
      if (current.state !== 'pending') return undefined;
      current.state = 'dropped';
      current.reason = reason;
      current.droppedAt = now.toISOString();
      current.announce = 'due';
      return current;
    });
  }

  /** Dropped notes whose notice no daemon raised yet. */
  async due(): Promise<NoteRecord[]> {
    return (await this.docs.list<NoteRecord>(NOTES_COLLECTION, { where: { announce: 'due' } })).map((item) => item.value).sort(noteOrder);
  }

  /** Claims the notice of a dropped note, so one daemon raises it; `again` hands it back. */
  claimNotice(note: NoteRecord, again = false): Promise<NoteRecord | undefined> {
    return this.update(keyOf(note), (current) => {
      if (again) { if (current.state !== 'dropped' || current.announce === 'due') return undefined; current.announce = 'due'; return current; }
      if (current.announce !== 'due') return undefined;
      delete current.announce;
      return current;
    });
  }

  /** The deliveries to one job, without the notes' text: what `operator job` shows. */
  async deliveredTo(job: Pick<JobRecord, 'id' | 'workflow' | 'subject'>): Promise<{ id: string; how: NoteHow; at: string }[]> {
    return (await this.ofSubject(job.workflow, job.subject)).flatMap((note) => note.deliveries.filter((delivery) => delivery.job === job.id).map((delivery) => ({ id: note.id, how: delivery.how, at: delivery.at })));
  }
}

/** The notes part of `operator status`: how many wait for a run, and the newest dropped ones. */
export interface NotesSummary { pending: number; dropped: { id: string; subject: string; reason: string }[] }

export async function notesSummary(docs: DocStore): Promise<NotesSummary> {
  const [pending, dropped] = await Promise.all([
    docs.list<NoteRecord>(NOTES_COLLECTION, { where: { state: 'pending' } }),
    docs.list<NoteRecord>(NOTES_COLLECTION, { where: { state: 'dropped' } }),
  ]);
  return {
    pending: pending.length,
    dropped: dropped.map((item) => item.value).sort((a, b) => (b.droppedAt ?? b.updatedAt).localeCompare(a.droppedAt ?? a.updatedAt)).slice(0, NOTE_LIMITS.droppedShown)
      .map((note) => ({ id: note.id, subject: note.subject, reason: note.reason ?? 'dropped' })),
  };
}
