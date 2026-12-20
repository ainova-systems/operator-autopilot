import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { HOST_ACTIVITY_COLLECTION } from './daemon.ts';
import { HOST_HEALTH_COLLECTION, HOST_SILENT_MS, isHealthRecord, scrub, type HostHealth } from './health.ts';
import { JobStore, type JobRecord, type JobStatus } from './jobs.ts';
import { declaredHosts, MONITOR_OPERATION, namesHosts, ROOT_WORKFLOW, type Manifest } from './manifest.ts';
import { readPause, type PauseRecord } from './pause.ts';
import { PROVIDER_COOLDOWNS, type QuotaWait } from './provider-quota.ts';
import { ROOT_INBOX_COLLECTION, ROOT_SESSIONS_COLLECTION, WAIT_QUESTION_HINT, WAIT_QUESTION_LEAD, type InboxItem, type RootSession } from './root.ts';
import { readSlotPins, slotHeldBy, slotHold, type SlotHeldByView, type SlotHoldView } from './slot-holds.ts';
import { listExtraSlots } from './slots.ts';
import type { DocStore } from './state/types.ts';
import type { TerminalKind } from './terminal.ts';
import { RUNTIME_VERSION } from './version.ts';
import { WaitStore } from './waits.ts';
import { notesSummary, NOTE_LIMITS } from './notes.ts';

/**
 * `operator status`: a bounded, read-only snapshot of a project's health and generic work summary.
 * Schema 1 is a contract other tools read (docs/status.md documents it field by field): a change to
 * the meaning of a field takes a new schema number, and nothing project-specific - no job input, no
 * session id, no run directory, no token - is ever part of it.
 */
export const STATUS_SCHEMA = 1;

/** The bounds of every list in the snapshot; docs/status.md names them. */
export const STATUS_LIMITS = { slots: 200, waits: 20, blocked: 20, failures: 5, operations: 100 } as const;
const FAILURE_WINDOW_MS = 86_400_000;
const OPERATIONS_WINDOW_MS = 7 * 86_400_000;
const HOUR_MS = 3_600_000;

export interface PauseView { since: string; by: string; reason: string | null; quietAt: string | null }

export interface SlotJobView {
  id: string;
  workflow: string;
  operation: string;
  subject: string;
  provider: string | null;
  startedAt: string | null;
  status: JobStatus;
  /** The agent's pane status as its host last recorded it (idle, working, blocked, ...). */
  agent: string | null;
  lastMessage: string | null;
}

/**
 * `running`: a job runs in it. `unavailable`: its host is stale or paused, or it is an on-demand slot
 * being removed. `held`: unfinished work of one subject pins it (slot-holds.ts). `free`: none of these.
 */
export type SlotState = 'free' | 'running' | 'held' | 'unavailable';

/** `manual`: a declared member taken only by a job that names it; its state reads as any other's. */
export interface SlotView { pool: string; member: string; host: string | null; onDemand: boolean; manual: boolean; job: SlotJobView | null; state: SlotState; held: SlotHoldView | null; heldBy: SlotHeldByView | null }

export interface SlotTotals { total: number; free: number; running: number; held: number; unavailable: number }

export interface QueuedView { id: string; workflow: string; operation: string; subject: string; queuedAt: string; ageSeconds: number; waitingFor: string | null }

export interface WaitView { id: string; workflow: string; resume: string; subject: string; createdAt: string; question: string | null }

export interface BlockedView { id: string; workflow: string; operation: string; subject: string; host: string; lastMessage: string | null }

export interface FailureView { id: string; workflow: string; operation: string; subject: string; host: string | null; finishedAt: string; reason: string | null }

export interface CooldownView { provider: string; host: string | null; until: string; reason: string }

export interface HostView {
  host: string;
  reported: boolean;
  at: string | null;
  stale: boolean;
  version: string | null;
  startedAt: string | null;
  disk: { freeBytes: number; totalBytes: number } | { error: string } | null;
  errorsLastHour: number | null;
  startsLastHour: number | null;
  paused: PauseView | null;
}

export interface OperationView { workflow: string; operation: string; runs: number; medianSeconds: number; maxSeconds: number }

export interface StatusSnapshot {
  schema: typeof STATUS_SCHEMA;
  at: string;
  project: { name: string; primary: string | null; hosts: string[]; state: 'file' | 'ainoflow'; terminal: TerminalKind; version: string };
  paused: PauseView | null;
  root: { configured: boolean; monitor: boolean; communication: { recorded: boolean; host: string | null }; inbox: { undelivered: number }; monitorLastRunAt: string | null };
  slots: SlotView[];
  slotTotals: SlotTotals;
  queue: { count: number; deferred: number; oldest: QueuedView | null };
  attention: { waits: { count: number; items: WaitView[] }; blocked: BlockedView[] };
  failures: { lastDay: number; recent: FailureView[] };
  providers: CooldownView[];
  hosts: HostView[];
  operations: OperationView[];
  /** Added later under schema 1: the notes waiting for a run, and the newest ones dropped (docs/notes.md). */
  notes: NotesView;
}

export interface NotesView { pending: number; dropped: { id: string; subject: string; reason: string | null }[] }

/** One entry of operator status --all: a project's snapshot, or why it has none. */
export type ProjectStatus = StatusSnapshot | ProjectError;

/** A project of operator status --all that has no snapshot: `project` is an object, as in a snapshot. */
export interface ProjectError { project: { name: string }; error: string }

interface ActivityRun { job: string; status?: string; last?: string }
interface ActivityRecord { host: string; at: string; runs: ActivityRun[] }

const pauseView = (pause: PauseRecord | undefined): PauseView | null => (pause ? { since: pause.since, by: pause.by, reason: pause.reason ?? null, quietAt: pause.quietAt ?? null } : null);
const clean = (text: string | undefined): string | null => (text === undefined || text.trim() === '' ? null : scrub(text.replace(/\s+/g, ' ').trim()));
const seconds = (ms: number): number => Math.max(0, Math.round(ms / 1000));

/** When a queued job joined the queue for its current attempt, read as the monitor's stuck sweep reads it. */
function queuedSince(job: JobRecord): string {
  return job.history.findLast((entry) => entry.event === 'queued' || entry.event === 'interrupted' || entry.event === 'retry scheduled')?.at ?? job.createdAt;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] ?? 0 : Math.round(((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2);
}

/**
 * The question alone: the inbox notice opens with the asking run's title and the lead-in, and ends
 * with the runtime's hint on how to answer, cut short with an ellipsis when the notice was too long.
 * None of those is the run's question, and the wait already names its workflow, resume and subject.
 */
export function waitQuestion(text: string | undefined): string | null {
  if (text === undefined) return null;
  return clean(withoutLead(withoutHint(text)));
}

function withoutHint(text: string): string {
  if (text.endsWith(' ' + WAIT_QUESTION_HINT)) return text.slice(0, -(WAIT_QUESTION_HINT.length + 1));
  if (text.endsWith('…')) {
    const body = text.slice(0, -1);
    for (let length = WAIT_QUESTION_HINT.length - 1; length > 0; length -= 1) {
      const cut = ' ' + WAIT_QUESTION_HINT.slice(0, length);
      if (body.endsWith(cut)) return body.slice(0, -cut.length);
    }
  }
  return text;
}

function withoutLead(text: string): string {
  const at = text.indexOf(WAIT_QUESTION_LEAD);
  return at === -1 ? text : text.slice(at + WAIT_QUESTION_LEAD.length);
}

function manifestHosts(manifest: Manifest): string[] {
  return [...new Set([...declaredHosts(manifest), ...(manifest.primary ? [manifest.primary] : [])])].sort();
}

/**
 * The hosts the snapshot reports on: those the manifest names, with its primary. A manifest that
 * names none runs on one host: the ones that left a health record, else this one, which then reads
 * as not reporting.
 */
function reportedHosts(manifest: Manifest, records: HostHealth[], here: string): string[] {
  if (namesHosts(manifest)) return manifestHosts(manifest);
  const recorded = [...new Set(records.map((record) => record.host))].sort();
  return recorded.length > 0 ? recorded : [here];
}

/**
 * Builds the snapshot from the state the runtime keeps. It only reads; every list is bounded by
 * STATUS_LIMITS or by the manifest, and every free text is scrubbed of what reads as a credential.
 * `host` is the name this host goes by, for a manifest that names none.
 */
export async function buildStatus(manifest: Manifest, docs: DocStore, options: { now?: Date; host: string }): Promise<StatusSnapshot> {
  const now = options.now ?? new Date();
  const time = now.getTime();
  const [jobs, waits, healthDocs, activityDocs, cooldownDocs, extraSlots, rootSession, inbox, notes] = await Promise.all([
    new JobStore(docs, manifest.runtime.retentionMs).list(),
    new WaitStore(docs).listOpen(),
    docs.list<unknown>(HOST_HEALTH_COLLECTION),
    docs.list<ActivityRecord>(HOST_ACTIVITY_COLLECTION),
    docs.list<QuotaWait>(PROVIDER_COOLDOWNS),
    listExtraSlots(docs),
    manifest.rootSessions ? docs.get<RootSession>(ROOT_SESSIONS_COLLECTION, 'communication') : Promise.resolve(undefined),
    manifest.rootSessions ? docs.list<InboxItem>(ROOT_INBOX_COLLECTION) : Promise.resolve([]),
    notesSummary(docs),
  ]);
  // Read only: a member a hold pool would adopt is shown as the daemon would judge it, never written.
  const { pins } = await readSlotPins(manifest, docs, undefined, jobs);
  const health = healthDocs.map((item) => item.value).filter(isHealthRecord);
  const activity = new Map<string, ActivityRun & { host: string }>();
  for (const record of activityDocs.map((item) => item.value)) {
    if (!record || !Array.isArray(record.runs)) continue;
    for (const run of record.runs) activity.set(run.job, { ...run, host: record.host });
  }
  const running = jobs.filter((job) => job.status === 'running');

  const slotJob = (pool: string, member: string): SlotJobView | null => {
    const inSlot = running.filter((job) => job.run?.slot?.kind === 'workspaces' && job.run.slot.pool === pool && job.run.slot.member === member);
    // A read placement shares the directory; the run holding the member's lease is the one shown.
    const job = inSlot.find((candidate) => !candidate.run?.slot?.read) ?? inSlot[0];
    if (!job) return null;
    const seen = activity.get(job.id);
    return {
      id: job.id,
      workflow: job.workflow,
      operation: job.operation,
      subject: job.subject,
      provider: job.provider ?? job.run?.provider ?? null,
      startedAt: job.run?.startedAt ?? null,
      status: job.status,
      agent: seen?.status ?? null,
      lastMessage: clean(seen?.last),
    };
  };
  const hostScoped = namesHosts(manifest);
  const hostNames = reportedHosts(manifest, health, options.host);
  // A manifest that names no hosts runs every slot on its one host; with several recorded, which one is not known.
  const slotHost = (named: string | undefined): string | null => named ?? (hostScoped || hostNames.length !== 1 ? null : hostNames[0] ?? null);
  const listedSlots = [
    ...[...manifest.pools.values()].flatMap((pool) => (pool.kind === 'workspaces' ? pool.members.map((member) => ({ pool: pool.name, member: member.name, host: slotHost(member.host), onDemand: false, manual: member.manual === true, removing: false })) : [])),
    ...extraSlots.map((slot) => ({ pool: slot.pool, member: slot.name, host: slotHost(slot.host), onDemand: true, manual: false, removing: slot.dispose === true })),
  ].slice(0, STATUS_LIMITS.slots);

  const queued = jobs.filter((job) => job.status === 'queued').map((job) => ({ job, since: queuedSince(job) })).sort((a, b) => a.since.localeCompare(b.since));
  const deferred = queued.filter(({ job }) => (job.notBefore !== undefined && Date.parse(job.notBefore) > time) || (job.quotaWait !== undefined && Date.parse(job.quotaWait.until) > time)).length;
  const first = queued[0];
  const oldest: QueuedView | null = first ? {
    id: first.job.id,
    workflow: first.job.workflow,
    operation: first.job.operation,
    subject: first.job.subject,
    queuedAt: first.since,
    ageSeconds: seconds(time - Date.parse(first.since)),
    waitingFor: clean(first.job.waitingFor),
  } : null;

  const questions = new Map(inbox.map((item) => [item.key, item.value.text]));
  const openWaits = [...waits].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const blocked: BlockedView[] = running.flatMap((job) => {
    const seen = activity.get(job.id);
    return seen?.status === 'blocked' ? [{ id: job.id, workflow: job.workflow, operation: job.operation, subject: job.subject, host: seen.host, lastMessage: clean(seen.last) }] : [];
  }).slice(0, STATUS_LIMITS.blocked);

  const failed = jobs.filter((job) => job.status === 'failed' && job.outcome !== undefined && time - Date.parse(job.outcome.finishedAt) <= FAILURE_WINDOW_MS)
    .sort((a, b) => (b.outcome?.finishedAt ?? '').localeCompare(a.outcome?.finishedAt ?? ''));

  const durations = new Map<string, { workflow: string; operation: string; values: number[] }>();
  for (const job of jobs) {
    if (!job.outcome || !job.run?.startedAt || time - Date.parse(job.outcome.finishedAt) > OPERATIONS_WINDOW_MS) continue;
    const key = job.workflow + '/' + job.operation;
    const entry = durations.get(key) ?? { workflow: job.workflow, operation: job.operation, values: [] };
    entry.values.push(seconds(Date.parse(job.outcome.finishedAt) - Date.parse(job.run.startedAt)));
    durations.set(key, entry);
  }

  const monitorRuns = jobs.filter((job) => job.workflow === ROOT_WORKFLOW && job.operation === MONITOR_OPERATION)
    .map((job) => job.outcome?.finishedAt ?? job.run?.startedAt).filter((at): at is string => at !== undefined).sort();

  // With hosts named, each host pauses on its own and no project-wide pause exists.
  const projectPause = hostScoped ? undefined : await readPause(docs);
  const hosts: HostView[] = [];
  for (const host of hostNames) {
    const record = health.find((candidate) => candidate.host === host);
    const paused = pauseView(hostScoped ? await readPause(docs, host) : projectPause);
    hosts.push(record ? {
      host,
      reported: true,
      at: record.at,
      stale: !(time - Date.parse(record.at) < HOST_SILENT_MS),
      version: record.version,
      startedAt: record.startedAt,
      disk: 'error' in record.disk ? { error: scrub(record.disk.error) } : { freeBytes: record.disk.freeBytes, totalBytes: record.disk.totalBytes },
      errorsLastHour: record.errors.lastHour,
      startsLastHour: record.starts.filter((start) => time - Date.parse(start) < HOUR_MS).length,
      paused,
    } : { host, reported: false, at: null, stale: true, version: null, startedAt: null, disk: null, errorsLastHour: null, startsLastHour: null, paused });
  }

  // A slot without a known host is unavailable only when no host could run it.
  const down = (host: HostView | undefined): boolean => host === undefined || host.stale || host.paused !== null;
  const hostDown = (name: string | null): boolean => (name === null ? hosts.length > 0 && hosts.every(down) : down(hosts.find((host) => host.host === name)));
  const slots: SlotView[] = listedSlots.map(({ removing, ...slot }) => {
    const job = slotJob(slot.pool, slot.member);
    const held = slotHold(pins, slot.pool, slot.member);
    const state: SlotState = job !== null ? 'running' : removing || hostDown(slot.host) ? 'unavailable' : held !== null ? 'held' : 'free';
    return { ...slot, job, state, held, heldBy: slotHeldBy(pins, slot.pool, slot.member) };
  });
  const slotTotals: SlotTotals = { total: slots.length, free: 0, running: 0, held: 0, unavailable: 0 };
  for (const slot of slots) slotTotals[slot.state] += 1;

  return {
    schema: STATUS_SCHEMA,
    at: now.toISOString(),
    project: {
      name: manifest.project,
      primary: manifest.primary ?? null,
      hosts: hostScoped ? manifestHosts(manifest) : [],
      state: manifest.state.provider,
      terminal: manifest.terminal,
      version: RUNTIME_VERSION,
    },
    paused: pauseView(projectPause),
    root: {
      configured: manifest.rootSessions !== undefined,
      monitor: manifest.rootSessions?.monitor !== undefined,
      communication: { recorded: rootSession !== undefined, host: rootSession?.value.host ?? null },
      inbox: { undelivered: inbox.filter((item) => !item.value.deliveredAt).length },
      monitorLastRunAt: monitorRuns.at(-1) ?? null,
    },
    slots,
    slotTotals,
    queue: { count: queued.length, deferred, oldest },
    attention: {
      waits: {
        count: openWaits.length,
        items: openWaits.slice(0, STATUS_LIMITS.waits).map((wait) => ({
          id: wait.id,
          workflow: wait.workflow,
          resume: wait.resume,
          subject: wait.subject,
          createdAt: wait.createdAt,
          // The daemon leaves a run's question in the inbox under this key when the run ends needing input.
          question: waitQuestion(questions.get('q:' + wait.jobId + ':' + String(wait.attempt))),
        })),
      },
      blocked,
    },
    failures: {
      lastDay: failed.length,
      recent: failed.slice(0, STATUS_LIMITS.failures).map((job) => ({
        id: job.id,
        workflow: job.workflow,
        operation: job.operation,
        subject: job.subject,
        host: job.run?.host ?? null,
        finishedAt: job.outcome?.finishedAt ?? '',
        reason: clean(job.outcome?.failure?.reason ?? job.outcome?.message),
      })),
    },
    providers: cooldownDocs.filter((item) => Date.parse(item.value.until) > time).map((item) => {
      // A cooldown's key is the provider, with the host after a dot once the manifest names hosts.
      const dot = item.key.indexOf('.');
      return { provider: item.value.provider, host: dot < 0 ? null : item.key.slice(dot + 1), until: item.value.until, reason: scrub(item.value.reason) };
    }).sort((a, b) => a.provider.localeCompare(b.provider) || (a.host ?? '').localeCompare(b.host ?? '')),
    hosts,
    operations: [...durations.values()]
      .sort((a, b) => a.workflow.localeCompare(b.workflow) || a.operation.localeCompare(b.operation))
      .slice(0, STATUS_LIMITS.operations)
      .map((entry) => ({ workflow: entry.workflow, operation: entry.operation, runs: entry.values.length, medianSeconds: median(entry.values), maxSeconds: Math.max(...entry.values) })),
    notes: { pending: notes.pending, dropped: notes.dropped.slice(0, NOTE_LIMITS.droppedShown).map((note) => ({ id: note.id, subject: note.subject, reason: clean(note.reason) })) },
  };
}

/** A duration as a person reads it at a glance: 45s, 12m, 3h, 2d. */
export function shortDuration(totalSeconds: number): string {
  if (totalSeconds < 120) return totalSeconds + 's';
  if (totalSeconds < 7_200) return Math.round(totalSeconds / 60) + 'm';
  if (totalSeconds < 172_800) return Math.round(totalSeconds / 3_600) + 'h';
  return Math.round(totalSeconds / 86_400) + 'd';
}

const gigabytes = (bytes: number): string => (bytes / 1e9).toFixed(1) + ' GB';
const pauseText = (pause: PauseView): string => 'paused since ' + pause.since + ' by ' + pause.by + (pause.reason ? ': ' + pause.reason : '') + (pause.quietAt ? ', no job running' : '');

/** The snapshot as a short summary: each section on its own line, its items indented below it. */
export function statusText(status: StatusSnapshot): string {
  const ago = (at: string): string => shortDuration(seconds(Date.parse(status.at) - Date.parse(at))) + ' ago';
  const p = status.project;
  const root = status.root;
  const oldest = status.queue.oldest;
  const totals = status.slotTotals;
  const lines = [
    'project ' + p.name + ': operator ' + p.version + ', state ' + p.state + ', terminal ' + p.terminal + (p.primary ? ', primary ' + p.primary : '') + (p.hosts.length > 0 ? ', hosts ' + p.hosts.join(' ') : ''),
    'paused: ' + (status.paused ? pauseText(status.paused) : 'no'),
    'root: ' + (root.configured
      // The monitor runs only when an event raises it, so no retained run is the normal state.
      ? 'monitor ' + (root.monitor ? 'on (runs on events; ' + (root.monitorLastRunAt ? 'last ' + ago(root.monitorLastRunAt) : 'none kept') + ')' : 'off')
        + ', communication session ' + (root.communication.recorded ? 'on ' + (root.communication.host ?? '-') : 'not started')
        + ', ' + root.inbox.undelivered + ' undelivered notice(s)'
      : 'not configured'),
    'slots: ' + totals.total + ' total, ' + totals.free + ' free, ' + totals.running + ' running, ' + totals.held + ' held, ' + totals.unavailable + ' unavailable',
    ...status.slots.map((slot) => '  ' + slot.pool + '/' + slot.member + (slot.onDemand ? ' (on demand)' : '') + (slot.manual ? ' (manual)' : '') + '  host ' + (slot.host ?? '-') + '  ' + slot.state + (slot.job
      ? ': ' + slot.job.workflow + '/' + slot.job.operation + ' ' + (slot.job.subject || '-') + (slot.job.startedAt ? ', started ' + ago(slot.job.startedAt) : '') + (slot.job.agent ? ', agent ' + slot.job.agent : '')
      : '') + (slot.held ? ', held for ' + (slot.held.subject || '-') + ' (' + slot.held.reasons.map((reason) => reason.kind + ' ' + reason.id + (reason.since ? ' since ' + reason.since : '')).join(', ') + ')' : '')
      + (slot.heldBy && slot.heldBy.subjects > 1 ? ', and by ' + (slot.heldBy.subjects - 1) + ' other subject(s)' : '')),
    'queue: ' + status.queue.count + ' queued, ' + status.queue.deferred + ' deferred' + (oldest
      ? '; oldest ' + oldest.workflow + '/' + oldest.operation + ' ' + (oldest.subject || '-') + ', queued ' + shortDuration(oldest.ageSeconds) + ' ago' + (oldest.waitingFor ? ' (' + oldest.waitingFor + ')' : '')
      : ''),
    'attention: ' + status.attention.waits.count + ' open wait(s), ' + status.attention.blocked.length + ' blocked run(s)',
    ...status.attention.waits.items.map((wait) => '  wait ' + wait.id + '  ' + wait.workflow + ' resumes ' + wait.resume + '  ' + (wait.subject || '-') + '  since ' + ago(wait.createdAt) + (wait.question ? '\n    ' + wait.question : '')),
    ...status.attention.blocked.map((run) => '  blocked ' + run.id + '  ' + run.workflow + '/' + run.operation + '  ' + (run.subject || '-') + '  on ' + run.host + (run.lastMessage ? '\n    last: ' + run.lastMessage : '')),
    ...(status.notes.pending > 0 || status.notes.dropped.length > 0 ? ['notes: ' + status.notes.pending + ' pending, ' + status.notes.dropped.length + ' recently dropped'] : []),
    ...status.notes.dropped.map((note) => '  dropped ' + note.id + '  ' + (note.subject || '-') + ': ' + (note.reason ?? 'no reason recorded')),
    'failures: ' + status.failures.lastDay + ' in the last 24h',
    ...status.failures.recent.map((failure) => '  ' + ago(failure.finishedAt) + '  ' + failure.workflow + '/' + failure.operation + '  ' + (failure.subject || '-') + '  on ' + (failure.host ?? '-') + ': ' + (failure.reason ?? 'no reason recorded')),
    'providers: ' + (status.providers.length === 0 ? 'no cooldown' : status.providers.length + ' cooling down'),
    ...status.providers.map((cooldown) => '  ' + cooldown.provider + (cooldown.host ? ' on ' + cooldown.host : '') + ' until ' + cooldown.until + ': ' + cooldown.reason),
    'hosts: ' + status.hosts.length + ', ' + status.hosts.filter((host) => host.stale).length + ' stale',
    ...status.hosts.map((host) => '  ' + host.host + ': ' + (host.reported && host.at
      ? 'reported ' + ago(host.at) + (host.stale ? ' (stale)' : '') + ', operator ' + (host.version ?? '-')
        + ', disk ' + (host.disk && 'freeBytes' in host.disk ? gigabytes(host.disk.freeBytes) + ' free of ' + gigabytes(host.disk.totalBytes) : 'unreadable')
        + ', ' + (host.errorsLastHour ?? 0) + ' error(s) and ' + (host.startsLastHour ?? 0) + ' start(s) in the last hour'
      : 'no report (stale)') + (host.paused ? ', ' + pauseText(host.paused) : '')),
    'operations (7 days): ' + (status.operations.length === 0 ? 'no runs' : status.operations.reduce((sum, op) => sum + op.runs, 0) + ' run(s)'),
    ...status.operations.map((op) => '  ' + op.workflow + '/' + op.operation + ': ' + op.runs + ' run(s), median ' + shortDuration(op.medianSeconds) + ', max ' + shortDuration(op.maxSeconds)),
  ];
  return lines.join('\n');
}

/**
 * The projects with an operator@<project> service on this machine for this user: one per
 * ~/.config/operator/<project>.env, with the manifest its OPERATOR_MANIFEST line names. Nothing else
 * in the file is taken, so a secret one still holds never reaches the answer.
 */
export function serviceProjects(home: string): { project: string; manifest?: string; error?: string }[] {
  const dir = join(home, '.config', 'operator');
  let names: string[];
  try { names = readdirSync(dir).filter((name) => name.endsWith('.env')).sort(); } catch { return []; }
  return names.map((name) => {
    const project = name.slice(0, -'.env'.length);
    let manifest: string | undefined;
    try { manifest = parseEnv(readFileSync(join(dir, name), 'utf8'))['OPERATOR_MANIFEST']; } catch { return { project, error: 'its service env file ' + join(dir, name) + ' cannot be read' }; }
    if (!manifest) return { project, error: 'its service env file ' + join(dir, name) + ' names no OPERATOR_MANIFEST' };
    return { project, manifest: manifest.replace(/^~(?=\/)/, home) };
  });
}

/** The summary of --all: each project's block, or the line saying why it has none. */
export function allStatusText(entries: ProjectStatus[]): string {
  if (entries.length === 0) return 'no operator service is set up for this user (~/.config/operator/*.env)';
  return entries.map((entry) => ('error' in entry ? 'project ' + entry.project.name + ': error: ' + entry.error : statusText(entry))).join('\n\n');
}
