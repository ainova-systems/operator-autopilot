import { createHash, randomBytes } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { HOST_HEALTH_COLLECTION, HOST_SILENT_MS, isHealthRecord, scrubText, type HostHealth } from './health.ts';
import { JobStore, type JobRecord } from './jobs.ts';
import { OperatorError } from './errors.ts';
import { declaredHosts, namesHosts, type Manifest } from './manifest.ts';
import { readPause } from './pause.ts';
import { cooldownKey, PROVIDER_COOLDOWNS, type QuotaWait } from './provider-quota.ts';
import { readSlotPins, type SlotPin } from './slot-holds.ts';
import { listExtraSlots } from './slots.ts';
import type { DocStore } from './state/types.ts';
import { SUBJECT_TABS_COLLECTION, TABS_COLLECTION, type SubjectTab } from './subject-tabs.ts';
import type { TerminalKind } from './terminal.ts';
import { RUNTIME_VERSION } from './version.ts';
import { WaitStore, type WaitRecord } from './waits.ts';

/**
 * The project's task list (docs/tasks.md): the cards one operation of the project publishes in its
 * result, kept as the last valid list, and read back with the facts the runtime's own records hold
 * about each card's subjects. The runtime never reads a tracker and never infers a task's phase: the
 * project says what a task is, the runtime only says what it runs for it.
 */
export const TASKS_SCHEMA = 1;
export const TASKS_COLLECTION = 'tasks';
/** The state record, written on every publication; the cards are in bodies it names (`BODY_PREFIX`). */
export const TASKS_STATE_KEY = 'state';

export const TASK_PHASES = ['backlog', 'ready', 'in_progress', 'review', 'done', 'cancelled'] as const;
export type TaskPhase = (typeof TASK_PHASES)[number];
/** The phases shown last, in this order. */
const FINAL_PHASES: readonly TaskPhase[] = ['done', 'cancelled'];

/** Every limit docs/tasks.md names. Texts are counted in characters. */
export const TASK_LIMITS = {
  tasks: 1000,
  bytes: 1024 * 1024,
  id: 200,
  title: 300,
  stage: 60,
  outcome: 60,
  why: 500,
  next: 300,
  description: 2000,
  links: 10,
  linkName: 60,
  linkRef: 500,
  subjects: 20,
  workflow: 100,
  subject: 200,
  listDefault: 200,
  listMax: 1000,
  jobs: 10,
  waits: 10,
} as const;

/** Why a publication was not kept; the attempt records it. */
export const TASKS_REFUSALS = ['run-failed', 'invalid', 'duplicate-id', 'too-many', 'too-large', 'other-source'] as const;
export type TasksRefusal = (typeof TASKS_REFUSALS)[number];

export interface TaskLink { name: string; ref: string }
export interface TaskSubject { workflow: string; subject: string }

/** A task as the project published it, its texts scrubbed and every optional field present. */
export interface PublishedTask {
  id: string;
  title: string;
  phase: TaskPhase;
  stage: string | null;
  outcome: string | null;
  needsOwner: boolean;
  why: string | null;
  next: string | null;
  updatedAt: string | null;
  description: string | null;
  links: TaskLink[];
  subjects: TaskSubject[];
}

/**
 * A kept card. `seenAt` is stored only on a card a partial list carried over; a card of the latest
 * publication reads as seen when its body was last published (`BodyRef.at`), so a repeated list
 * writes no new body.
 */
export interface KeptTask extends PublishedTask { seenAt?: string }

/** A task as read back: `seenAt` is when it was last in a published list. */
export interface StoredTask extends PublishedTask { seenAt: string }

export type TasksPublication =
  | { ok: true; tasks: PublishedTask[]; complete: boolean }
  | { ok: false; code: TasksRefusal; detail: string };

/** The operation whose lists are kept. */
export interface TaskSource { workflow: string; operation: string }

/** The last publication the source made or failed to make; `detail` says what was wrong, scrubbed. */
export interface TasksAttempt { at: string; ok: boolean; error: TasksRefusal | null; detail: string | null }

/** Where one kept version of the cards is: its body's key, hash and generation, and when and how it was published. */
export interface BodyRef { key: string; hash: string; generation: number; at: string; complete: boolean; count: number }

/**
 * Collection `tasks`, key `state`: written compare-and-set on every publication, each write one
 * `generation` higher. `body` names the cards now kept and `previous` the ones before them, the
 * fallback while the current body cannot be read. `source` and `at` are null while only refused lists
 * arrived: a refused list never makes its operation the source.
 */
export interface TasksState {
  schema: typeof TASKS_SCHEMA;
  generation: number;
  source: TaskSource | null;
  at: string | null;
  complete: boolean;
  attempt: TasksAttempt;
  body: BodyRef | null;
  previous: BodyRef | null;
}

/**
 * Collection `tasks`, key `body-<generation>-<hash>`: one version of the cards, written create-only and
 * never changed. A reader takes it only when the state names it and its generation and hash agree.
 */
export interface TasksBody { schema: typeof TASKS_SCHEMA; generation: number; hash: string; source: TaskSource; tasks: KeptTask[] }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Control characters: C0, DEL and C1. */
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
const CONTROL_ALL = /[\x00-\x1f\x7f-\x9f]/g;
/** The same, less the line feed a description keeps. */
const CONTROL_BUT_NEWLINE = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/g;
const DETAIL_LIMIT = 300;
const ERRORS_SHOWN = 5;

/** One line of free text: whitespace runs become one space, other control characters go, credentials are scrubbed. */
function line(text: string, limit: number): string {
  return scrubText(text.replace(/\s+/g, ' ').replace(CONTROL_ALL, '').trim(), limit);
}

/** Free text that keeps its line breaks. */
function block(text: string, limit: number): string {
  return scrubText(text.replace(/\r\n?/g, '\n').replace(CONTROL_BUT_NEWLINE, '').trim(), limit);
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function refused(code: TasksRefusal, detail: string): TasksPublication {
  return { ok: false, code, detail: line(detail, DETAIL_LIMIT) };
}

function listedErrors(errors: string[]): string {
  return errors.slice(0, ERRORS_SHOWN).join('; ') + (errors.length > ERRORS_SHOWN ? '; and ' + (errors.length - ERRORS_SHOWN) + ' more' : '');
}

/** Reads one task; problems go to `errors` under `path`. */
function readTask(raw: unknown, path: string, errors: string[]): PublishedTask | undefined {
  if (!isObject(raw)) { errors.push(path + ': expected an object'); return undefined; }
  const before = errors.length;
  const text = (key: string, limit: number, required: boolean): string | null => {
    const value = raw[key];
    if (value === undefined || value === null) {
      if (required) errors.push(path + '.' + key + ': required');
      return null;
    }
    if (typeof value !== 'string') { errors.push(path + '.' + key + ': expected a string'); return null; }
    if (value.length > limit) { errors.push(path + '.' + key + ': at most ' + limit + ' characters'); return null; }
    if (required && value.trim() === '') { errors.push(path + '.' + key + ': must not be empty'); return null; }
    return value;
  };
  const id = raw['id'];
  if (typeof id !== 'string' || id.length < 1 || id.length > TASK_LIMITS.id || CONTROL.test(id)) errors.push(path + '.id: expected 1 to ' + TASK_LIMITS.id + ' characters without control characters');
  const title = text('title', TASK_LIMITS.title, true);
  const phase = raw['phase'];
  if (typeof phase !== 'string' || !TASK_PHASES.includes(phase as TaskPhase)) errors.push(path + '.phase: expected one of ' + TASK_PHASES.join(', '));
  const stage = text('stage', TASK_LIMITS.stage, false);
  const outcome = text('outcome', TASK_LIMITS.outcome, false);
  const why = text('why', TASK_LIMITS.why, false);
  const next = text('next', TASK_LIMITS.next, false);
  const description = text('description', TASK_LIMITS.description, false);
  const needsOwner = raw['needsOwner'];
  if (needsOwner !== undefined && typeof needsOwner !== 'boolean') errors.push(path + '.needsOwner: expected true or false');
  const updatedAt = raw['updatedAt'];
  if (updatedAt !== undefined && updatedAt !== null && !isIsoDate(updatedAt)) errors.push(path + '.updatedAt: expected an ISO 8601 date');
  const links: TaskLink[] = [];
  const rawLinks = raw['links'];
  if (rawLinks !== undefined && rawLinks !== null) {
    if (!Array.isArray(rawLinks)) errors.push(path + '.links: expected an array');
    else if (rawLinks.length > TASK_LIMITS.links) errors.push(path + '.links: at most ' + TASK_LIMITS.links);
    else rawLinks.forEach((link: unknown, index: number) => {
      const at = path + '.links[' + index + ']';
      if (!isObject(link)) { errors.push(at + ': expected {name, ref}'); return; }
      const name = link['name'];
      const ref = link['ref'];
      if (typeof name !== 'string' || name.trim() === '' || name.length > TASK_LIMITS.linkName) errors.push(at + '.name: expected 1 to ' + TASK_LIMITS.linkName + ' characters');
      else if (typeof ref !== 'string' || ref.trim() === '' || ref.length > TASK_LIMITS.linkRef) errors.push(at + '.ref: expected 1 to ' + TASK_LIMITS.linkRef + ' characters');
      else links.push({ name: line(name, TASK_LIMITS.linkName), ref: line(ref, TASK_LIMITS.linkRef) });
    });
  }
  const subjects: TaskSubject[] = [];
  const rawSubjects = raw['subjects'];
  if (rawSubjects !== undefined && rawSubjects !== null) {
    if (!Array.isArray(rawSubjects)) errors.push(path + '.subjects: expected an array');
    else if (rawSubjects.length > TASK_LIMITS.subjects) errors.push(path + '.subjects: at most ' + TASK_LIMITS.subjects);
    else rawSubjects.forEach((pair: unknown, index: number) => {
      const at = path + '.subjects[' + index + ']';
      if (!isObject(pair)) { errors.push(at + ': expected {workflow, subject}'); return; }
      const workflow = pair['workflow'];
      const subject = pair['subject'];
      if (typeof workflow !== 'string' || workflow === '' || workflow.length > TASK_LIMITS.workflow || CONTROL.test(workflow)) errors.push(at + '.workflow: expected a workflow name');
      else if (typeof subject !== 'string' || subject.length > TASK_LIMITS.subject || CONTROL.test(subject)) errors.push(at + '.subject: expected a string of at most ' + TASK_LIMITS.subject + ' characters');
      // The same pair twice adds nothing: the overlay matches pairs, not positions.
      else if (!subjects.some((known) => known.workflow === workflow && known.subject === subject)) subjects.push({ workflow, subject });
    });
  }
  if (errors.length > before) return undefined;
  return {
    // Ids and subject pairs are keys, compared as written: scrubbing could make two of them one.
    id: id as string,
    title: line(title ?? '', TASK_LIMITS.title),
    phase: phase as TaskPhase,
    stage: stage === null ? null : line(stage, TASK_LIMITS.stage),
    outcome: outcome === null ? null : line(outcome, TASK_LIMITS.outcome),
    needsOwner: needsOwner === true,
    why: why === null ? null : line(why, TASK_LIMITS.why),
    next: next === null ? null : line(next, TASK_LIMITS.next),
    updatedAt: typeof updatedAt === 'string' ? new Date(updatedAt).toISOString() : null,
    description: description === null ? null : block(description, TASK_LIMITS.description),
    links,
    subjects,
  };
}

/**
 * Judges a result's `tasks` and `tasksComplete` as the result carried them (contract.ts): the list
 * to keep, or why none is kept. Undefined when the result carries neither.
 */
export function parseTasks(carried: { list: unknown; complete: unknown } | undefined): TasksPublication | undefined {
  if (carried === undefined || (carried.list === undefined && carried.complete === undefined)) return undefined;
  const { list, complete } = carried;
  if (!Array.isArray(list)) return refused('invalid', 'tasks: expected an array' + (list === undefined ? ' with tasksComplete' : ''));
  if (typeof complete !== 'boolean') return refused('invalid', 'tasksComplete: expected true or false with tasks');
  if (list.length > TASK_LIMITS.tasks) return refused('too-many', 'tasks: ' + list.length + ' tasks, at most ' + TASK_LIMITS.tasks);
  const errors: string[] = [];
  const tasks: PublishedTask[] = [];
  list.forEach((raw: unknown, index: number) => {
    const task = readTask(raw, 'tasks[' + index + ']', errors);
    if (task) tasks.push(task);
  });
  if (errors.length > 0) return refused('invalid', listedErrors(errors));
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const task of tasks) (seen.has(task.id) ? duplicates : seen).add(task.id);
  // The count only: an id is the project's own key, and the detail reaches a log line and the attempt record.
  if (duplicates.size > 0) return refused('duplicate-id', 'tasks: ' + duplicates.size + (duplicates.size === 1 ? ' id is' : ' ids are') + ' listed more than once');
  const bytes = Buffer.byteLength(JSON.stringify(tasks));
  if (bytes > TASK_LIMITS.bytes) return refused('too-large', 'tasks: ' + bytes + ' bytes, at most ' + TASK_LIMITS.bytes);
  return { ok: true, tasks, complete };
}

/**
 * The id two replicas of one project share and nothing else has: `p` and 16 hex characters of
 * SHA-256 over where the project's state lives - Ainoflow's base URL and namespace, or the file
 * state's host, directory and namespace.
 */
export function projectId(state: Manifest['state'], host: string): string {
  const parts = state.provider === 'ainoflow'
    ? ['ainoflow', state.baseUrl.replace(/\/+$/, ''), state.namespace]
    : ['file', host, state.dir ?? '', state.namespace];
  return 'p' + createHash('sha256').update(parts.join('\x00')).digest('hex').slice(0, 16);
}

export function isTasksState(value: unknown): value is TasksState {
  if (!isObject(value) || value['schema'] !== TASKS_SCHEMA || typeof value['generation'] !== 'number' || typeof value['complete'] !== 'boolean') return false;
  const attempt = value['attempt'];
  return isObject(attempt) && typeof attempt['at'] === 'string' && typeof attempt['ok'] === 'boolean';
}

const sameSource = (a: TaskSource | null | undefined, b: TaskSource): boolean => a !== null && a !== undefined && a.workflow === b.workflow && a.operation === b.operation;

/** JSON with every object's keys sorted, recursively, and arrays in their order: the same cards serialize the same whatever key order a store returns. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',') + ']';
  if (isObject(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

/** The hash a body is written and verified under, over the cards' canonical JSON. */
const contentHash = (tasks: KeptTask[]): string => createHash('sha256').update(canonicalJson(tasks)).digest('hex');

/** The prefix of every body key; the generation follows it. */
export const BODY_PREFIX = 'body-';
export const bodyKey = (generation: number, hash: string): string => BODY_PREFIX + generation + '-' + hash;
const bodyGeneration = (key: string): number | undefined => {
  const match = /^body-(\d+)-[0-9a-f]+$/.exec(key);
  return match ? Number(match[1]) : undefined;
};
/** How often, in generations, a publication that wrote no body still sweeps for bodies a crashed writer left. */
const SWEEP_EVERY = 12;

/** The cards a reference names, or undefined unless its body is there and its key, generation and hash all agree. */
async function verifiedBody(docs: DocStore, ref: BodyRef | null | undefined): Promise<KeptTask[] | undefined> {
  if (!ref) return undefined;
  const value = (await docs.get<unknown>(TASKS_COLLECTION, ref.key))?.value;
  if (!isObject(value) || value['schema'] !== TASKS_SCHEMA || value['generation'] !== ref.generation || value['hash'] !== ref.hash || !Array.isArray(value['tasks'])) return undefined;
  if (ref.key !== bodyKey(ref.generation, ref.hash)) return undefined;
  const tasks = value['tasks'] as KeptTask[];
  return contentHash(tasks) === ref.hash ? tasks : undefined;
}

/** The cards a state names, verified: the current body, else the previous one (`fallback`), else none. */
export async function keptCards(docs: DocStore, state: TasksState | undefined): Promise<{ ref: BodyRef; tasks: KeptTask[]; fallback: boolean } | { ref: null; tasks: []; fallback: boolean }> {
  if (!state?.body) return { ref: null, tasks: [], fallback: false };
  const current = await verifiedBody(docs, state.body);
  if (current) return { ref: state.body, tasks: current, fallback: false };
  const previous = await verifiedBody(docs, state.previous);
  if (previous && state.previous) return { ref: state.previous, tasks: previous, fallback: true };
  return { ref: null, tasks: [], fallback: true };
}

/** What applying one result did to the kept list, for the daemon's log line and the result file's `tasksApplied`. */
export type TasksApplied =
  | { outcome: 'unchanged' }
  | { outcome: 'stored'; tasks: number; complete: boolean; source: TaskSource; bodyWritten: boolean; generation: number; sweepError?: string }
  | { outcome: 'refused'; code: TasksRefusal; detail: string; generation: number; sweepError?: string };

/**
 * Applies one collected result of `from` to the kept list. A failed run of the source records
 * `run-failed`; a list from another operation than the source, or one breaking a rule, is refused
 * and recorded as the attempt; a complete list replaces the kept one, a partial one updates the tasks
 * it names and keeps the others with the time they were last seen. A result without a list changes
 * nothing.
 *
 * Read at generation N, the decision is written as generation N+1: cards that differ from the kept
 * ones first go to a new body, create-only, under a key of that generation; then the state moves to
 * N+1 compare-and-set, naming it. The source is decided and claimed inside that same write, so of two
 * first publishers one becomes the source and the other is refused. A lost write reads the state
 * again and decides anew for the generation after it, never pointing at the body it wrote before.
 * After a write, bodies of lower generations that the state names neither as current nor previous
 * are deleted - never one of this generation or later, which a publisher may still be about to name.
 */
export async function applyTasks(docs: DocStore, from: TaskSource, result: { failed: boolean; tasks?: { list: unknown; complete: unknown } | undefined }, now: Date = new Date()): Promise<TasksApplied> {
  const publication = result.failed ? undefined : parseTasks(result.tasks);
  const at = now.toISOString();
  let wroteBody = false;
  for (let round = 0; round < 8; round += 1) {
    const existing = await docs.get<unknown>(TASKS_COLLECTION, TASKS_STATE_KEY);
    const state = existing && isTasksState(existing.value) ? existing.value : undefined;
    const generation = (state?.generation ?? 0) + 1;
    type Step = { state: TasksState; applied: TasksApplied; newBody: boolean };
    const base: TasksState = state ?? { schema: TASKS_SCHEMA, generation: 0, source: null, at: null, complete: false, attempt: { at, ok: false, error: null, detail: null }, body: null, previous: null };
    const refuse = (code: TasksRefusal, detail: string): Step => ({
      applied: { outcome: 'refused', code, detail, generation },
      state: { ...base, generation, attempt: { at, ok: false, error: code, detail } },
      newBody: false,
    });
    let step: Step;
    if (result.failed) {
      // Only the source's failure says the list may be out of date; another operation's says nothing about it.
      if (!sameSource(state?.source, from)) return { outcome: 'unchanged' };
      step = refuse('run-failed', 'the run of ' + from.workflow + '/' + from.operation + ' failed; the kept list stays');
    } else if (!publication) {
      return { outcome: 'unchanged' };
    } else if (state?.source && !sameSource(state.source, from)) {
      step = refuse('other-source', 'a list from ' + from.workflow + '/' + from.operation + ' was refused: the source is ' + state.source.workflow + '/' + state.source.operation);
    } else if (!publication.ok) {
      step = refuse(publication.code, publication.detail);
    } else {
      let tasks: KeptTask[] = publication.tasks;
      if (!publication.complete) {
        // Merged only into cards that verify: the body the state names, else the one before it.
        const kept = await keptCards(docs, state);
        const fresh = new Map(publication.tasks.map((task) => [task.id, task]));
        const keptIds = new Set(kept.tasks.map((task) => task.id));
        // A carried card keeps when it was last seen: the time of the publication it was last part of.
        tasks = [
          ...kept.tasks.map((task) => fresh.get(task.id) ?? { ...task, seenAt: task.seenAt ?? kept.ref?.at ?? at }),
          ...publication.tasks.filter((task) => !keptIds.has(task.id)),
        ];
      }
      const bytes = Buffer.byteLength(JSON.stringify(tasks));
      if (tasks.length > TASK_LIMITS.tasks) step = refuse('too-many', 'tasks: the partial list would keep ' + tasks.length + ' tasks, at most ' + TASK_LIMITS.tasks);
      else if (bytes > TASK_LIMITS.bytes) step = refuse('too-large', 'tasks: the partial list would keep ' + bytes + ' bytes, at most ' + TASK_LIMITS.bytes);
      else {
        const source = state?.source ?? from;
        const hash = contentHash(tasks);
        // The cards the state names count as kept only while their body verifies: an identical list
        // over a missing or altered body writes a fresh body, so this publication repairs it.
        const currentOk = (await verifiedBody(docs, state?.body)) !== undefined;
        const same = currentOk && state?.body?.hash === hash;
        const ref: BodyRef = same && state?.body
          ? { ...state.body, at, complete: publication.complete }
          : { key: bodyKey(generation, hash), hash, generation, at, complete: publication.complete, count: tasks.length };
        if (!same) {
          // The body before the state, always: a state never names a body that is not there yet.
          const body: TasksBody = { schema: TASKS_SCHEMA, generation, hash, source, tasks };
          await docs.create(TASKS_COLLECTION, ref.key, body);
          wroteBody = true;
        }
        step = {
          applied: { outcome: 'stored', tasks: tasks.length, complete: publication.complete, source, bodyWritten: !same, generation },
          state: { schema: TASKS_SCHEMA, generation, source, at, complete: publication.complete, attempt: { at, ok: true, error: null, detail: null }, body: ref, previous: same || !currentOk ? state?.previous ?? null : state?.body ?? null },
          newBody: !same,
        };
      }
    }
    const written = existing
      ? await docs.replace(TASKS_COLLECTION, TASKS_STATE_KEY, step.state, { etag: existing.etag, missingIsConflict: true })
      : (await docs.create(TASKS_COLLECTION, TASKS_STATE_KEY, step.state)) === 'created' ? 'written' : 'conflict';
    if (written !== 'written') continue;
    // A sweep reads every body, so it runs when bodies may be left over: this publisher wrote one, or now and then for a crashed writer's.
    if (wroteBody || step.newBody || generation % SWEEP_EVERY === 0) {
      try { await sweepBodies(docs, step.state); } catch (error) {
        return { ...step.applied, sweepError: error instanceof Error ? error.message : String(error) } as TasksApplied;
      }
    }
    return step.applied;
  }
  throw new OperatorError('STATE_CONTENTION', 'the task list kept changing under eight consecutive writes');
}

/**
 * Deletes the bodies a state at generation G no longer needs: those of a lower generation it names
 * neither as current nor previous. A body of generation G or later may belong to a publisher that has
 * not named it yet, so it stays; one that lost its race goes with a later sweep.
 */
export async function sweepBodies(docs: DocStore, state: TasksState): Promise<number> {
  const keep = new Set([state.body?.key, state.previous?.key].filter((key): key is string => key !== undefined));
  let deleted = 0;
  for (const { key } of await docs.list<unknown>(TASKS_COLLECTION, { prefix: BODY_PREFIX })) {
    const generation = bodyGeneration(key);
    if (generation === undefined || generation >= state.generation || keep.has(key)) continue;
    if (await docs.delete(TASKS_COLLECTION, key)) deleted += 1;
  }
  return deleted;
}

/** Forgets the kept list, every body and the source, so the next operation that publishes becomes the source. */
export async function clearTasks(docs: DocStore): Promise<boolean> {
  const bodies = await docs.list<unknown>(TASKS_COLLECTION, { prefix: BODY_PREFIX });
  const deleted = await Promise.all([docs.delete(TASKS_COLLECTION, TASKS_STATE_KEY), ...bodies.map(({ key }) => docs.delete(TASKS_COLLECTION, key))]);
  return deleted.some(Boolean);
}

/** What a result file says about its task list once the runtime has applied it. */
export interface TasksAppliedNote { count: number; outcome: 'stored' | 'refused' | 'unchanged'; code?: TasksRefusal }

/**
 * Takes the task list out of a run's result file once it is applied - stored, or its refusal
 * recorded - and notes there what became of it as `tasksApplied`: the list is kept once, in the
 * state backend, never again in every run directory. Every other field stays as it was; the file is
 * replaced in one rename. A file without `tasks` is left alone, so a second pass changes nothing.
 * Answers whether it rewrote the file.
 */
export async function stripPublishedTasks(path: string, applied: TasksApplied): Promise<boolean> {
  let raw: unknown;
  try { raw = JSON.parse(await readFile(path, 'utf8')); } catch { return false; }
  if (!isObject(raw) || !('tasks' in raw)) return false;
  const { tasks, ...rest } = raw;
  const note: TasksAppliedNote = { count: Array.isArray(tasks) ? tasks.length : 0, outcome: applied.outcome, ...(applied.outcome === 'refused' ? { code: applied.code } : {}) };
  const temp = path + '.' + randomBytes(4).toString('hex') + '.tmp';
  await writeFile(temp, JSON.stringify({ ...rest, tasksApplied: note }));
  await rename(temp, path);
  return true;
}

// ---- the read side ----

export type NotRunning = 'paused' | 'base-not-checked-out' | 'host-stale';

export interface SnapshotView {
  /** When the cards shown were last published, and whether that list was complete. */
  at: string | null;
  complete: boolean;
  /** `body-missing`: the current cards could not be read or verified; the previous ones are shown, or none. */
  error: 'body-missing' | null;
  source: TaskSource | null;
  attempt: TasksAttempt;
  notRunning: NotRunning | null;
}

export interface TasksHeader {
  schema: typeof TASKS_SCHEMA;
  at: string;
  project: { id: string; name: string };
  replica: { host: string; version: string };
  snapshot: SnapshotView | null;
}

export interface JobFact { operation: string; state: 'queued' | 'running'; since: string; host: string | null; member: string | null }
export interface WaitFact { resume: string; since: string; expiresAt: string | null }
export interface SlotFact { pool: string; member: string; host: string | null; held: boolean }
export interface TerminalFact { kind: TerminalKind; address: string; host: string | null }
export interface CooldownFact { provider: string; until: string; host: string | null }
export interface RuntimeFacts { jobs: JobFact[]; waits: WaitFact[]; slot: SlotFact | null; terminal: TerminalFact | null; cooldown: CooldownFact | null }

export interface TaskView extends Omit<StoredTask, 'description' | 'subjects'> { subjects: (TaskSubject & { runtime: RuntimeFacts })[] }
export interface TaskDetailTask extends TaskView { description: string | null }

export interface TasksList extends TasksHeader { truncated: boolean; tasks: TaskView[] }
export interface TaskDetail extends TasksHeader { task: TaskDetailTask }

/** An entry of `operator tasks --all`: a project's list, or why it has none. */
export type ProjectTasks = TasksList | { project: { name: string }; error: string };

export interface ReadOptions { host: string; now?: Date }

/** A tab the daemon keeps open after its run, as it records it: only what is read here. */
interface KeptTabRecord { tabId: string; jobId: string; paneId?: string; host?: string; closeAt?: string }

const NO_FACTS: RuntimeFacts = { jobs: [], waits: [], slot: null, terminal: null, cooldown: null };

/** When a queued job joined the queue for its current attempt, as `operator status` reads it. */
function queuedSince(job: JobRecord): string {
  return job.history.findLast((entry) => entry.event === 'queued' || entry.event === 'interrupted' || entry.event === 'retry scheduled')?.at ?? job.createdAt;
}

/** The hosts the project reports on, as `operator status` names them. */
function projectHosts(manifest: Manifest, health: HostHealth[], here: string): string[] {
  if (namesHosts(manifest)) return [...new Set([...declaredHosts(manifest), ...(manifest.primary ? [manifest.primary] : [])])].sort();
  const recorded = [...new Set(health.map((record) => record.host))].sort();
  return recorded.length > 0 ? recorded : [here];
}

/** Every runtime record the overlay reads, read once per command. */
interface RuntimeRecords {
  jobs: JobRecord[];
  waits: WaitRecord[];
  subjectTabs: SubjectTab[];
  keptTabs: KeptTabRecord[];
  cooldowns: { key: string; value: QuotaWait }[];
  pins: Awaited<ReturnType<typeof readSlotPins>>['pins'];
  extraHosts: Map<string, string | undefined>;
  hosts: string[];
}

async function readRecords(manifest: Manifest, docs: DocStore, hosts: string[]): Promise<RuntimeRecords> {
  const [jobs, waits, subjectTabs, keptTabs, cooldowns, extras] = await Promise.all([
    new JobStore(docs, manifest.runtime.retentionMs).list(),
    new WaitStore(docs).listOpen(),
    docs.list<SubjectTab>(SUBJECT_TABS_COLLECTION),
    docs.list<KeptTabRecord>(TABS_COLLECTION),
    docs.list<QuotaWait>(PROVIDER_COOLDOWNS),
    listExtraSlots(docs),
  ]);
  // Read only, as status reads them: a member a hold pool would adopt is judged, never written.
  const { pins } = await readSlotPins(manifest, docs, undefined, jobs);
  return {
    jobs,
    waits,
    subjectTabs: subjectTabs.map((item) => item.value),
    keptTabs: keptTabs.map((item) => item.value),
    cooldowns,
    pins,
    extraHosts: new Map(extras.map((slot) => [slot.pool + '/' + slot.name, slot.host])),
    hosts,
  };
}

/**
 * The workflow whose record put a pin on a member: the wait, the queued job, the kept per-subject tab,
 * or the run that started a subject hold. Undefined only for a hold whose run is no longer retained;
 * a pin whose record is gone otherwise names no workflow this read can match, so it is `null`.
 */
function pinWorkflow(records: RuntimeRecords, pin: SlotPin): string | null | undefined {
  switch (pin.kind) {
    case 'wait': return records.waits.find((wait) => wait.id === pin.id)?.workflow ?? null;
    case 'queued': return records.jobs.find((job) => job.id === pin.id)?.workflow ?? null;
    case 'tab': return records.subjectTabs.find((tab) => tab.tabId === pin.id && tab.subject === pin.subject)?.workflow ?? null;
    case 'hold': return records.jobs.find((job) => job.id === pin.id)?.workflow;
  }
}

/** The pools the operations of one workflow run in. */
function workflowPools(manifest: Manifest, workflow: string): Set<string> {
  const pools = new Set<string>();
  for (const op of manifest.workflows.get(workflow)?.operations.values() ?? []) if (op.pool) pools.add(op.pool);
  return pools;
}

/**
 * What the runtime's own records say about one workflow and subject, matched on both exactly. Never a
 * job's input or command, a session id, a wait's question or what a terminal shows.
 */
function runtimeFacts(manifest: Manifest, records: RuntimeRecords, pair: TaskSubject, time: number): RuntimeFacts {
  const own = (job: JobRecord): boolean => job.workflow === pair.workflow && job.subject === pair.subject;
  const active = records.jobs.filter((job) => own(job) && (job.status === 'queued' || job.status === 'running'));
  const running = active.filter((job) => job.status === 'running');
  const hostScoped = namesHosts(manifest);
  const memberHost = (pool: string, member: string): string | null => {
    const spec = manifest.pools.get(pool);
    const declared = spec?.kind === 'workspaces' ? spec.members.find((candidate) => candidate.name === member) : undefined;
    const named = declared ? declared.host : records.extraHosts.get(pool + '/' + member);
    if (named !== undefined) return named;
    // A manifest that names no hosts runs every slot on its one host; with several recorded, which one is not known.
    return !hostScoped && records.hosts.length === 1 ? records.hosts[0] ?? null : null;
  };
  const jobs: JobFact[] = active.map((job) => ({
    operation: job.operation,
    state: job.status === 'running' ? 'running' as const : 'queued' as const,
    since: job.status === 'running' ? job.run?.startedAt ?? job.updatedAt : queuedSince(job),
    host: job.status === 'running' ? job.run?.host ?? null : null,
    member: job.run?.slot?.member ?? job.member ?? null,
  })).sort((a, b) => a.since.localeCompare(b.since)).slice(0, TASK_LIMITS.jobs);
  const waits: WaitFact[] = records.waits.filter((wait) => wait.workflow === pair.workflow && wait.subject === pair.subject)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(0, TASK_LIMITS.waits)
    .map((wait) => ({ resume: wait.resume, since: wait.createdAt, expiresAt: wait.expiresAt ?? null }));

  const pinned = (pool: string, member: string): boolean => (records.pins.get(pool)?.get(member) ?? []).some((pin) => pin.subject === pair.subject);
  let slot: SlotFact | null = null;
  // A read placement shares the directory; the run holding the member's lease is the one that counts.
  const inSlot = running.find((job) => job.run?.slot?.kind === 'workspaces' && job.run.slot.member !== undefined && !job.run.slot.read)
    ?? running.find((job) => job.run?.slot?.kind === 'workspaces' && job.run.slot.member !== undefined);
  const placedSlot = inSlot?.run?.slot;
  if (inSlot?.run && placedSlot?.member !== undefined) {
    slot = { pool: placedSlot.pool, member: placedSlot.member, host: inSlot.run.host, held: pinned(placedSlot.pool, placedSlot.member) };
  } else {
    // A pin names a subject and a member, and its record names the workflow: a wait, a queued job or a
    // kept tab its own, a subject hold the run that started it. A hold whose run is no longer retained
    // names no workflow any more, so it counts in a pool this workflow's operations use.
    const pools = workflowPools(manifest, pair.workflow);
    const ofPair = (pin: SlotPin): boolean => {
      if (pin.subject !== pair.subject) return false;
      const workflow = pinWorkflow(records, pin);
      return workflow === pair.workflow || workflow === undefined;
    };
    for (const [pool, members] of records.pins) {
      if (!pools.has(pool)) continue;
      const member = [...members.entries()].find(([, list]) => list.some(ofPair))?.[0];
      if (member !== undefined) { slot = { pool, member, host: memberHost(pool, member), held: true }; break; }
    }
  }

  let terminal: TerminalFact | null = null;
  const placed = running.find((job) => job.run?.placement.kind === 'herdr' && job.run.placement.paneId !== undefined);
  if (placed?.run?.placement.paneId) terminal = { kind: manifest.terminal, address: placed.run.placement.paneId, host: placed.run.host };
  else {
    const tab = records.subjectTabs.filter((candidate) => candidate.workflow === pair.workflow && candidate.subject === pair.subject)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (tab) terminal = { kind: manifest.terminal, address: tab.paneId, host: tab.host };
    else {
      const ownJobs = new Set(records.jobs.filter(own).map((job) => job.id));
      const kept = records.keptTabs.find((candidate) => candidate.closeAt !== undefined && Date.parse(candidate.closeAt) > time && ownJobs.has(candidate.jobId));
      if (kept) terminal = { kind: manifest.terminal, address: kept.paneId ?? kept.tabId, host: kept.host ?? null };
    }
  }

  let cooldown: CooldownFact | null = null;
  for (const job of active) {
    if (job.status !== 'queued') continue;
    if (job.quotaWait && Date.parse(job.quotaWait.until) > time) { cooldown = { provider: job.quotaWait.provider, until: job.quotaWait.until, host: null }; break; }
    const provider = job.provider;
    if (!provider) continue;
    // A cooldown's key is the provider, with the host after a dot once the manifest names hosts.
    const found = records.cooldowns.find((item) => (item.key === cooldownKey(provider) || item.key.startsWith(cooldownKey(provider) + '.')) && Date.parse(item.value.until) > time);
    if (found) {
      const dot = found.key.indexOf('.');
      cooldown = { provider, until: found.value.until, host: dot < 0 ? null : found.key.slice(dot + 1) };
      break;
    }
  }
  return { jobs, waits, slot, terminal, cooldown };
}

/**
 * Why the source operation is not running now, when the runtime knows: every host that would run it
 * has no live daemon, is paused, or holds because its main checkout is off the base branch - judged
 * from the records `operator status` reads. Null when one of them could run it.
 */
async function notRunning(manifest: Manifest, docs: DocStore, source: TaskSource | null, health: HostHealth[], hosts: string[], time: number): Promise<NotRunning | null> {
  if (!source) return null;
  const op = manifest.workflows.get(source.workflow)?.operations.get(source.operation);
  if (!op) return null;
  const hostScoped = namesHosts(manifest);
  const pool = manifest.pools.get(op.pool ?? '');
  let candidates: string[];
  if (pool?.kind === 'workspaces' && hostScoped) {
    const named = [...new Set(pool.members.map((member) => member.host).filter((host): host is string => host !== undefined))].sort();
    candidates = named.length > 0 ? named : hosts;
  } else if (manifest.primary !== undefined) candidates = [manifest.primary];
  else candidates = hosts;
  const projectPause = hostScoped ? undefined : await readPause(docs);
  const reasons: NotRunning[] = [];
  for (const host of candidates) {
    const record = health.find((candidate) => candidate.host === host);
    if (!record || !(time - Date.parse(record.at) < HOST_SILENT_MS)) { reasons.push('host-stale'); continue; }
    if (projectPause || (hostScoped && await readPause(docs, host))) { reasons.push('paused'); continue; }
    if (record.offBase !== undefined) { reasons.push('base-not-checked-out'); continue; }
    return null;
  }
  return reasons[0] ?? null;
}

function phaseOrder(tasks: StoredTask[]): StoredTask[] {
  return [...tasks.filter((task) => !FINAL_PHASES.includes(task.phase)), ...FINAL_PHASES.flatMap((phase) => tasks.filter((task) => task.phase === phase))];
}

/** The header every read answers with, and what the rest of the read needs. */
async function readHeader(manifest: Manifest, docs: DocStore, options: ReadOptions): Promise<{ header: TasksHeader; tasks: StoredTask[]; hosts: string[]; time: number }> {
  const now = options.now ?? new Date();
  const time = now.getTime();
  const [storedState, healthDocs] = await Promise.all([docs.get<unknown>(TASKS_COLLECTION, TASKS_STATE_KEY), docs.list<unknown>(HOST_HEALTH_COLLECTION)]);
  const record = storedState && isTasksState(storedState.value) ? storedState.value : undefined;
  // The state first, then only the cards it names and that verify.
  const kept = await keptCards(docs, record);
  const tasks: StoredTask[] = kept.tasks.map((card) => ({ ...card, seenAt: card.seenAt ?? kept.ref?.at ?? '' }));
  const health = healthDocs.map((item) => item.value).filter(isHealthRecord);
  const hosts = projectHosts(manifest, health, options.host);
  const header: TasksHeader = {
    schema: TASKS_SCHEMA,
    at: now.toISOString(),
    project: { id: projectId(manifest.state, options.host), name: manifest.project },
    replica: { host: options.host, version: RUNTIME_VERSION },
    snapshot: record ? {
      at: kept.ref?.at ?? null,
      complete: kept.ref?.complete ?? false,
      error: kept.fallback ? 'body-missing' : null,
      source: record.source,
      attempt: { at: record.attempt.at, ok: record.attempt.ok, error: record.attempt.error ?? null, detail: record.attempt.detail ?? null },
      notRunning: await notRunning(manifest, docs, record.source, health, hosts, time),
    } : null,
  };
  return { header, tasks, hosts, time };
}

function taskView(task: StoredTask, facts: (pair: TaskSubject) => RuntimeFacts): TaskView {
  const { description: _description, subjects, ...card } = task;
  return { ...card, subjects: subjects.map((pair) => ({ workflow: pair.workflow, subject: pair.subject, runtime: facts(pair) })) };
}

/** Reads `--limit`: 200 when not given, else a whole number from 1 to 1000; undefined for anything else. */
export function taskLimit(value: string | undefined): number | undefined {
  if (value === undefined) return TASK_LIMITS.listDefault;
  const number = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  return Number.isInteger(number) && number >= 1 && number <= TASK_LIMITS.listMax ? number : undefined;
}

/** Reads `--phase a,b`: the phases named, every phase when not given, undefined when one is not a phase. */
export function taskPhases(value: string | undefined): TaskPhase[] | undefined {
  if (value === undefined) return [...TASK_PHASES];
  const phases = value.split(',').map((phase) => phase.trim()).filter(Boolean);
  if (phases.length === 0 || phases.some((phase) => !TASK_PHASES.includes(phase as TaskPhase))) return undefined;
  return phases as TaskPhase[];
}

/**
 * `operator tasks`: the kept list, done and cancelled last, cut at `limit`, each card with the
 * runtime's facts about its subjects. Read-only; descriptions are left to the detail.
 */
export async function buildTasks(manifest: Manifest, docs: DocStore, options: ReadOptions & { limit?: number; phases?: readonly TaskPhase[] }): Promise<TasksList> {
  const { header, tasks, hosts, time } = await readHeader(manifest, docs, options);
  const limit = Math.min(Math.max(1, options.limit ?? TASK_LIMITS.listDefault), TASK_LIMITS.listMax);
  const phases = new Set<TaskPhase>(options.phases ?? TASK_PHASES);
  const ordered = phaseOrder(tasks.filter((task) => phases.has(task.phase)));
  const shown = ordered.slice(0, limit);
  const records = shown.some((task) => task.subjects.length > 0) ? await readRecords(manifest, docs, hosts) : undefined;
  const facts = (pair: TaskSubject): RuntimeFacts => (records ? runtimeFacts(manifest, records, pair, time) : NO_FACTS);
  return { ...header, truncated: ordered.length > shown.length, tasks: shown.map((task) => taskView(task, facts)) };
}

/** `operator task <projectId> <id>`: one card with its description, or undefined when the list has no such id. */
export async function buildTask(manifest: Manifest, docs: DocStore, id: string, options: ReadOptions): Promise<TaskDetail | undefined> {
  const { header, tasks, hosts, time } = await readHeader(manifest, docs, options);
  const task = tasks.find((candidate) => candidate.id === id);
  if (!task) return undefined;
  const records = task.subjects.length > 0 ? await readRecords(manifest, docs, hosts) : undefined;
  const view = taskView(task, (pair) => (records ? runtimeFacts(manifest, records, pair, time) : NO_FACTS));
  return { ...header, task: { ...view, description: task.description } };
}

// ---- text ----

function ago(from: string, to: string): string {
  const seconds = Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
  if (seconds < 120) return seconds + 's ago';
  if (seconds < 7_200) return Math.round(seconds / 60) + 'm ago';
  if (seconds < 172_800) return Math.round(seconds / 3_600) + 'h ago';
  return Math.round(seconds / 86_400) + 'd ago';
}

function headerLines(header: TasksHeader): string[] {
  const snapshot = header.snapshot;
  const lines = ['project ' + header.project.name + ' (' + header.project.id + ') on ' + header.replica.host + ', operator ' + header.replica.version];
  if (!snapshot) return [...lines, 'tasks: no list published yet'];
  const source = snapshot.source ? snapshot.source.workflow + '/' + snapshot.source.operation : 'no source yet';
  lines.push('tasks: ' + (snapshot.at ? 'stored ' + ago(snapshot.at, header.at) : 'none stored') + ' from ' + source + (snapshot.complete ? ', complete' : ', partial'));
  lines.push('last attempt ' + ago(snapshot.attempt.at, header.at) + ': ' + (snapshot.attempt.ok ? 'stored' : 'refused (' + (snapshot.attempt.error ?? 'unknown') + ')' + (snapshot.attempt.detail ? ': ' + snapshot.attempt.detail : '')));
  if (snapshot.error) lines.push('the current list cannot be read (' + snapshot.error + '); ' + (snapshot.at ? 'showing the one before it' : 'no list to show'));
  if (snapshot.notRunning) lines.push('the source is not running: ' + snapshot.notRunning);
  return lines;
}

function runtimeLine(pair: TaskSubject & { runtime: RuntimeFacts }): string | undefined {
  const facts = pair.runtime;
  const parts = [
    ...facts.jobs.map((job) => job.operation + ' ' + job.state + (job.member ? ' in ' + job.member : '') + (job.host ? ' on ' + job.host : '')),
    ...(facts.waits.length > 0 ? [facts.waits.length + ' open wait(s)'] : []),
    ...(facts.slot ? ['slot ' + facts.slot.pool + '/' + facts.slot.member + (facts.slot.held ? ' (held)' : '')] : []),
    ...(facts.terminal ? ['terminal ' + facts.terminal.address + (facts.terminal.host ? ' on ' + facts.terminal.host : '')] : []),
    ...(facts.cooldown ? [facts.cooldown.provider + ' cooling down until ' + facts.cooldown.until] : []),
  ];
  return parts.length > 0 ? '      ' + pair.workflow + '/' + (pair.subject || '-') + ': ' + parts.join(', ') : undefined;
}

function cardLines(task: TaskView): string[] {
  const head = '  ' + task.phase.padEnd(11) + ' ' + task.id + '  ' + task.title + (task.stage ? '  [' + task.stage + ']' : '') + (task.needsOwner ? '  needs owner' : '');
  return [head, ...(task.next ? ['      next: ' + task.next] : []), ...task.subjects.map(runtimeLine).filter((text): text is string => text !== undefined)];
}

/** The list as a short summary: the header, then one line per card with its runtime facts below it. */
export function tasksText(list: TasksList): string {
  const lines = headerLines(list);
  if (list.snapshot) {
    lines.push(list.tasks.length === 0 ? 'no tasks' : list.tasks.length + ' task(s)' + (list.truncated ? ', more not shown (raise --limit)' : ''));
    for (const task of list.tasks) lines.push(...cardLines(task));
  }
  return lines.join('\n');
}

export function allTasksText(entries: ProjectTasks[]): string {
  if (entries.length === 0) return 'no operator service is set up for this user (~/.config/operator/*.env)';
  return entries.map((entry) => ('error' in entry ? 'project ' + entry.project.name + ': error: ' + entry.error : tasksText(entry))).join('\n\n');
}

export function taskText(detail: TaskDetail): string {
  const task = detail.task;
  return [
    ...headerLines(detail),
    ...cardLines(task),
    ...(task.outcome ? ['      outcome: ' + task.outcome] : []),
    ...(task.why ? ['      why: ' + task.why] : []),
    ...(task.updatedAt ? ['      updated ' + ago(task.updatedAt, detail.at)] : []),
    '      seen ' + ago(task.seenAt, detail.at),
    ...task.links.map((link) => '      ' + link.name + ': ' + link.ref),
    ...(task.description ? ['', ...task.description.split('\n').map((text) => '      ' + text)] : []),
  ].join('\n');
}
