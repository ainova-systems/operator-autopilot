import { createHash } from 'node:crypto';
import type { JsonObject, ResultStatus, TriggerKind } from './contract.ts';
import { OperatorError } from './errors.ts';
import type { Manifest } from './manifest.ts';
import type { Provider, QuotaWait } from './provider-quota.ts';
import type { DocStore } from './state/types.ts';

export type JobStatus = 'queued' | 'running' | 'done' | 'noop' | 'waiting' | 'needs-input' | 'failed' | 'cancelled';

export const TERMINAL_STATUSES: readonly JobStatus[] = ['done', 'noop', 'waiting', 'needs-input', 'failed', 'cancelled'];

export interface SlotHold {
  pool: string;
  kind: 'limit' | 'workspaces';
  key: string;
  token: string;
  global: boolean;
  member?: string;
  /** A read placement: the member's directory without its lease, so nothing is renewed or released. */
  read?: boolean;
}

export interface JobRun {
  provider?: Provider;
  codexContract?: boolean;
  attempt: number;
  host: string;
  runDir: string;
  startedAt: string;
  /** `retained`: a per-subject tab, which outlives the run and is closed only when its subject ends. */
  placement: { kind: 'headless' | 'herdr'; workspace?: string; tabId?: string; paneId?: string; degraded?: string; retained?: boolean };
  /** A limit pool held alongside the operation's main pool, e.g. an engine's concurrency. */
  limitSlot?: SlotHold;
  /** With hosts named, the shared one-run slot of an `exclusive` operation. */
  exclusiveSlot?: SlotHold;
  slot?: SlotHold;
  lease?: { key: string; token: string };
}

export interface JobOutcome {
  finishedAt: string;
  status: ResultStatus;
  message?: string;
  evidence: string[];
  /** Ids of the follow-on jobs this run enqueued. */
  next: string[];
  exitCode?: number | null;
  failure?: { reason: string; retryable: boolean };
  /** The result's `endSubjects` and `slotSubject`, kept so a slot hold can be rebuilt from history. */
  endSubjects?: string[];
  slotSubject?: string;
}

export interface JobRecord {
  id: string;
  project: string;
  workflow: string;
  operation: string;
  subject: string;
  input: JsonObject;
  trigger: { id: string; name: string; kind: TriggerKind };
  status: JobStatus;
  attempt: number;
  /** Physical attempts include quota resumptions; only ordinary failures spend retries. */
  retryCount?: number;
  /** Pinned on first launch: an already-started task never changes provider. */
  provider?: Provider;
  codexContract?: boolean;
  claudeSessionId?: string;
  codexThreadId?: string;
  quotaWait?: QuotaWait;
  createdAt: string;
  updatedAt: string;
  notBefore?: string;
  /** Why a queued job has not started yet, e.g. a full pool. */
  waitingFor?: string;
  /** The attempt already reported to the root's monitor as stuck in the queue. */
  stuckReported?: number;
  /** The workspace member the job runs in, when its request named one. */
  member?: string;
  /** A root monitor run pinned to the host whose event it handles: it starts there and nowhere else. */
  host?: string;
  run?: JobRun;
  outcome?: JobOutcome;
  history: { at: string; event: string; detail?: string }[];
}

const COLLECTION = 'jobs';
const ACTIVE_TTL_MS = 30 * 86_400_000;
const HISTORY_LIMIT = 25;

export function stableId(prefix: string, ...parts: string[]): string {
  return `${prefix}${createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 24)}`;
}

/** The dedupe key of D2: one job per (workflow, operation, subject, trigger id). */
export function jobId(project: string, workflow: string, operation: string, subject: string, triggerId: string): string {
  return stableId('j', project, workflow, operation, subject, triggerId);
}

export function addHistory(job: JobRecord, event: string, detail?: string): void {
  job.history.push({ at: new Date().toISOString(), event, ...(detail ? { detail } : {}) });
  if (job.history.length > HISTORY_LIMIT) job.history.splice(0, job.history.length - HISTORY_LIMIT);
}

export class JobStore {
  readonly docs: DocStore;
  readonly retention: Manifest['runtime']['retentionMs'];

  constructor(docs: DocStore, retention: Manifest['runtime']['retentionMs']) {
    this.docs = docs;
    this.retention = retention;
  }

  ttlFor(status: JobStatus): number {
    switch (status) {
      case 'done': return this.retention.done;
      case 'noop': return this.retention.noop;
      case 'failed':
      case 'cancelled': return this.retention.failed;
      case 'waiting':
      case 'needs-input': return this.retention.waiting;
      default: return ACTIVE_TTL_MS;
    }
  }

  async create(job: JobRecord): Promise<'created' | 'duplicate'> {
    return (await this.docs.create(COLLECTION, job.id, job, this.ttlFor(job.status))) === 'created' ? 'created' : 'duplicate';
  }

  async get(id: string): Promise<JobRecord | undefined> {
    return (await this.docs.get<JobRecord>(COLLECTION, id))?.value;
  }

  /**
   * Read-modify-write with compare-and-swap. `mutate` receives a copy and returns the new record,
   * or undefined to leave the job as it is. A concurrent writer makes it re-read and try again.
   */
  async update(id: string, mutate: (job: JobRecord) => JobRecord | undefined): Promise<JobRecord | undefined> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const current = await this.docs.get<JobRecord>(COLLECTION, id);
      if (!current) return undefined;
      const next = mutate(structuredClone(current.value));
      if (!next) return undefined;
      next.updatedAt = new Date().toISOString();
      if ((await this.docs.replace(COLLECTION, id, next, { etag: current.etag, ttlMs: this.ttlFor(next.status) })) === 'written') return next;
    }
    throw new OperatorError('STATE_CONTENTION', `job ${id} kept changing under eight consecutive updates`);
  }

  async list(status?: JobStatus): Promise<JobRecord[]> {
    const items = await this.docs.list<JobRecord>(COLLECTION, status ? { where: { status } } : {});
    return items.map((item) => item.value).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
}

export interface EnqueueRequest {
  project: string;
  workflow: string;
  operation: string;
  subject: string;
  input: JsonObject;
  trigger: { id: string; name: string; kind: TriggerKind };
  notBefore?: string;
  member?: string;
  /** Pins a root monitor run to a host (JobRecord.host). */
  host?: string;
}

/** Creates the job unless one with the same dedupe key exists; answers which happened. */
export async function enqueue(store: JobStore, request: EnqueueRequest): Promise<{ id: string; created: boolean }> {
  const now = new Date().toISOString();
  const id = jobId(request.project, request.workflow, request.operation, request.subject, request.trigger.id);
  const job: JobRecord = {
    id,
    project: request.project,
    workflow: request.workflow,
    operation: request.operation,
    subject: request.subject,
    input: request.input,
    trigger: request.trigger,
    status: 'queued',
    attempt: 1,
    createdAt: now,
    updatedAt: now,
    history: [{ at: now, event: 'queued', detail: `${request.trigger.kind} ${request.trigger.name}` }],
    ...(request.notBefore ? { notBefore: request.notBefore } : {}),
    ...(request.member ? { member: request.member } : {}),
    ...(request.host ? { host: request.host } : {}),
  };
  return { id, created: (await store.create(job)) === 'created' };
}
