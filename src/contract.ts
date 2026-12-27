/**
 * The operation contract, version 1: the input file the runtime writes for every run and the result
 * file every operation writes back. The runtime treats subjects and input values as opaque.
 */
export const CONTRACT_VERSION = 1;

export type JsonObject = Record<string, unknown>;

export type ResultStatus = 'done' | 'noop' | 'waiting' | 'needs-input' | 'failed';

export const RESULT_STATUSES: readonly ResultStatus[] = ['done', 'noop', 'waiting', 'needs-input', 'failed'];

/** A follow-on operation requested by a result. */
export interface NextRequest {
  operation: string;
  subject: string;
  input: JsonObject;
  notBefore?: string;
  /** Requests with the same operation, subject and key are one job, whichever result sent them. */
  key?: string;
  /** A member of the operation's workspace pool to run in, e.g. the slot that holds the subject. */
  member?: string;
}

/** What a later trigger must look like to resume a waiting operation, and what it resumes. */
export interface WaitDescriptor {
  /** Trigger name, as passed to `operator trigger <workflow> <name>`. */
  on: string;
  subject: string;
  /** Optional discriminator, for example a question id; a trigger must carry the same key. */
  key?: string;
  /** Operation started when the wait is matched. */
  resume: string;
  /** Pointers handed to the resumed operation, merged under the trigger's own input. */
  input: JsonObject;
  expiresAt?: string;
  /** A member of the operation's workspace pool to run in, e.g. the slot that holds the subject. */
  member?: string;
}

export interface OperationResult {
  contract: typeof CONTRACT_VERSION;
  status: ResultStatus;
  message?: string;
  evidence: string[];
  next: NextRequest[];
  wait?: WaitDescriptor;
  failure?: { reason: string; retryable: boolean };
  /** Subjects whose work is over: their per-subject tabs close and their agent sessions are forgotten. */
  endSubjects?: string[];
  /** In a `hold: subject` pool: the subject that takes over the slot this run held, e.g. new work an intake run created. */
  slotSubject?: string;
  /**
   * The result's `tasks` and `tasksComplete` as written, when it carries either. tasks.ts judges them
   * after the run is collected: a list it refuses is recorded as a refusal and never fails the run.
   */
  tasks?: { list: unknown; complete: unknown };
  /**
   * The result's `notes` as written, when it carries them. notes.ts judges them after the run is
   * collected: a note it refuses is dropped with its reason on the job and never fails the run.
   */
  notes?: unknown;
  /**
   * The result's `events` as written, when it carries them. session-events.ts judges them after the run
   * is collected: an event it refuses is dropped with its reason on the job and never fails the run.
   */
  events?: unknown;
}

export interface OperationInput {
  contract: typeof CONTRACT_VERSION;
  run: { id: string; jobId: string; project: string; workflow: string; operation: string; attempt: number };
  subject: string;
  input: JsonObject;
  trigger: { id: string; name: string; kind: TriggerKind };
  resultPath: string;
  dryRun: boolean;
  /** The workspace member the run holds or reads; follow-ons in its pool stay there unless they name another. */
  member?: string;
  /** With a `hold: subject` pool in the manifest: the project's subject holds when the run was placed, bounded. */
  slotHolds?: { pool: string; member: string; subject: string; since: string }[];
  /** A person's notes about the subject, oldest first, at most 100 (notes.ts, docs/notes.md). */
  notes?: { id: string; text: string; createdAt: string }[];
  agent?: { engine: string; skill?: string; agent?: string; outputPath?: string };
}

/** `note`: started by a note on a subject that waits (`workflows.<name>.notes.start`). */
export type TriggerKind = 'timer' | 'cli' | 'next' | 'resume' | 'manual' | 'event' | 'note';

/** Workspace member names follow the manifest's name rule. */
export function isMemberName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9-]{0,62}$/.test(value);
}

export type ParseOutcome<T> = { ok: true; value: T } | { ok: false; errors: string[] };

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

/** One value is a list of one, a map lists its entries as `key: value`, and a value that is not a string is written as JSON. */
function readEvidence(value: unknown): string[] {
  const text = (item: unknown): string => (typeof item === 'string' ? item : JSON.stringify(item));
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.map(text);
  if (isObject(value)) return Object.entries(value).map(([key, item]) => `${key}: ${text(item)}`);
  return [text(value)];
}

/** Validates a parsed result file. Unknown fields are ignored; missing optional lists default to empty. */
export function parseResult(raw: unknown, defaultSubject: string): ParseOutcome<OperationResult> {
  const errors: string[] = [];
  if (!isObject(raw)) return { ok: false, errors: ['result: expected a JSON object'] };
  if (raw['contract'] !== CONTRACT_VERSION) errors.push(`contract: expected ${CONTRACT_VERSION}, got ${JSON.stringify(raw['contract'])}`);
  const status = raw['status'];
  if (typeof status !== 'string' || !RESULT_STATUSES.includes(status as ResultStatus)) {
    errors.push(`status: expected one of ${RESULT_STATUSES.join(', ')}, got ${JSON.stringify(status)}`);
  }
  const message = raw['message'];
  if (message !== undefined && typeof message !== 'string') errors.push('message: expected a string');

  // Evidence is only recorded, never routed on, so its shape never fails a run that finished its
  // work: whatever an agent writes is read as the list of strings it means.
  const evidence = readEvidence(raw['evidence']);

  // An agent that writes one request where the contract wants a list means that list.
  const rawNext = isObject(raw['next']) && typeof raw['next']['operation'] === 'string' ? [raw['next']] : raw['next'];
  const next: NextRequest[] = [];
  if (rawNext !== undefined) {
    if (!Array.isArray(rawNext)) errors.push('next: expected an array');
    else rawNext.forEach((item: unknown, index: number) => {
      const path = `next[${index}]`;
      if (!isObject(item)) { errors.push(`${path}: expected an object`); return; }
      const operation = item['operation'];
      const subject = item['subject'] ?? defaultSubject;
      const input = item['input'] ?? {};
      const notBefore = item['notBefore'];
      const key = item['key'];
      const member = item['member'];
      if (typeof operation !== 'string' || operation === '') errors.push(`${path}.operation: expected a non-empty string`);
      if (typeof subject !== 'string') errors.push(`${path}.subject: expected a string`);
      if (!isObject(input)) errors.push(`${path}.input: expected an object`);
      if (notBefore !== undefined && !isIsoDate(notBefore)) errors.push(`${path}.notBefore: expected an ISO 8601 date`);
      if (key !== undefined && (typeof key !== 'string' || key === '' || key.length > 200)) errors.push(`${path}.key: expected a string of 1 to 200 characters`);
      if (member !== undefined && !isMemberName(member)) errors.push(`${path}.member: expected a workspace member name`);
      if (typeof operation === 'string' && operation !== '' && typeof subject === 'string' && isObject(input)) {
        next.push({ operation, subject, input, ...(typeof notBefore === 'string' ? { notBefore } : {}), ...(typeof key === 'string' && key !== '' ? { key } : {}), ...(isMemberName(member) ? { member } : {}) });
      }
    });
  }

  let wait: WaitDescriptor | undefined;
  if (status === 'waiting' || status === 'needs-input') {
    const rawWait = raw['wait'];
    if (!isObject(rawWait)) errors.push(`wait: required when status is ${String(status)}`);
    else {
      const on = rawWait['on'];
      const subject = rawWait['subject'] ?? defaultSubject;
      const key = rawWait['key'];
      const resume = rawWait['resume'];
      const input = rawWait['input'] ?? {};
      const expiresAt = rawWait['expiresAt'];
      const member = rawWait['member'];
      if (typeof on !== 'string' || on === '') errors.push('wait.on: expected a non-empty trigger name');
      if (member !== undefined && !isMemberName(member)) errors.push('wait.member: expected a workspace member name');
      if (typeof subject !== 'string') errors.push('wait.subject: expected a string');
      if (key !== undefined && (typeof key !== 'string' || key === '')) errors.push('wait.key: expected a non-empty string');
      if (typeof resume !== 'string' || resume === '') errors.push('wait.resume: expected a non-empty operation name');
      if (!isObject(input)) errors.push('wait.input: expected an object');
      if (expiresAt !== undefined && !isIsoDate(expiresAt)) errors.push('wait.expiresAt: expected an ISO 8601 date');
      if (typeof on === 'string' && typeof subject === 'string' && typeof resume === 'string' && isObject(input)) {
        wait = { on, subject, resume, input, ...(typeof key === 'string' ? { key } : {}), ...(typeof expiresAt === 'string' ? { expiresAt } : {}), ...(isMemberName(member) ? { member } : {}) };
      }
    }
  }

  let endSubjects: string[] | undefined;
  if (raw['endSubjects'] !== undefined) {
    if (!Array.isArray(raw['endSubjects']) || raw['endSubjects'].some((item) => typeof item !== 'string' || item === '')) errors.push('endSubjects: expected an array of non-empty strings');
    else if (raw['endSubjects'].length > 0) endSubjects = [...new Set(raw['endSubjects'] as string[])];
  }

  const slotSubject = raw['slotSubject'];
  if (slotSubject !== undefined && (typeof slotSubject !== 'string' || slotSubject === '')) errors.push('slotSubject: expected a non-empty subject');

  let failure: OperationResult['failure'];
  if (status === 'failed') {
    const rawFailure = raw['failure'];
    if (!isObject(rawFailure) || typeof rawFailure['reason'] !== 'string' || rawFailure['reason'] === '') {
      errors.push('failure.reason: required when status is failed');
    } else {
      failure = { reason: rawFailure['reason'], retryable: rawFailure['retryable'] === true };
    }
  }

  // The task list is carried as written: its rules are tasks.ts's, and breaking them refuses the list, not the result.
  // A file the runtime already applied carries `tasksApplied` in place of its list: collected again
  // after a crash, it publishes nothing, which is neither a refusal nor a failure.
  const applied = raw['tasksApplied'] !== undefined && raw['tasks'] === undefined;
  const tasks = !applied && (raw['tasks'] !== undefined || raw['tasksComplete'] !== undefined) ? { list: raw['tasks'], complete: raw['tasksComplete'] } : undefined;

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      contract: CONTRACT_VERSION,
      status: status as ResultStatus,
      evidence,
      next,
      ...(typeof message === 'string' ? { message } : {}),
      ...(wait ? { wait } : {}),
      ...(failure ? { failure } : {}),
      ...(endSubjects ? { endSubjects } : {}),
      ...(typeof slotSubject === 'string' ? { slotSubject } : {}),
      ...(tasks ? { tasks } : {}),
      ...(raw['notes'] !== undefined ? { notes: raw['notes'] } : {}),
      ...(raw['events'] !== undefined ? { events: raw['events'] } : {}),
    },
  };
}
