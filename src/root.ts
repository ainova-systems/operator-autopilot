import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { claudeSessionExists } from './claude-session.ts';
import type { JsonObject } from './contract.ts';
import { HerdrRefusal, shellQuote, type Herdr, type HerdrTab } from './herdr.ts';
import { enqueue, stableId, type JobRecord, type JobStore } from './jobs.ts';
import { errorText, type Logger } from './log.ts';
import { declaredHosts, MONITOR_OPERATION, namesHosts, packageFile, ROOT_WORKFLOW, type Manifest } from './manifest.ts';
import type { DocStore } from './state/types.ts';
import { projectId } from './tasks.ts';

/** The root's long-lived sessions, by role: `communication`, the person's chat. */
export const ROOT_SESSIONS_COLLECTION = 'root-sessions';
/** Notices for the person, delivered into the communication session when it is idle. */
export const ROOT_INBOX_COLLECTION = 'root-inbox';
const INBOX_TTL_MS = 14 * 86_400_000;
/** The events already handed to the monitor, by id, so one is raised once however long its job is kept. */
export const ROOT_EVENTS_COLLECTION = 'root-events';
const EVENT_TTL_MS = 30 * 86_400_000;
/** A communication session that ended is started again at most this often. */
const RESTART_EVERY_MS = 5 * 60_000;
const NOTICE_LIMIT = 400;
const MESSAGE_LIMIT = 1_500;
const ROOT_TAB = 'operator: root';
/**
 * The panes whose title this process has set, per terminal adapter: a session the runtime finds
 * running - one `operator init` opened and exited before its tab could be named, or one a restart
 * left - gets its title once, not on every pass.
 */
const titled = new WeakMap<Herdr, Set<string>>();

/** Gives the session's pane its title once per adapter; display only, so a refusal is ignored. */
async function titleOnce(herdr: Herdr, paneId: string): Promise<void> {
  const panes = titled.get(herdr) ?? new Set<string>();
  titled.set(herdr, panes);
  if (panes.has(paneId)) return;
  panes.add(paneId);
  await herdr.setTitle(paneId, ROOT_TAB).catch(() => undefined);
}

export interface RootSession {
  host: string;
  workspaceId: string;
  tabId: string;
  paneId: string;
  sessionId: string;
  startedAt: string;
  restartedAt?: string;
}

export interface InboxItem { text: string; createdAt: string; deliveredAt?: string }

/** Whether this host runs the root sessions: the primary when one is named, else the one host there is. */
export function isRootHost(manifest: Manifest, host: string): boolean {
  if (manifest.rootSessions === undefined) return false;
  return manifest.primary !== undefined ? manifest.primary === host : !namesHosts(manifest);
}

function fill(template: string, manifest: Manifest): string {
  const values: Record<string, string> = {
    project: manifest.project,
    root: manifest.root,
    manifest: manifest.path,
    instructions: manifest.rootSessions?.instructions ?? '(none yet: the setup writes them and names them under root.instructions)',
    monitor: manifest.rootSessions?.monitor ? 'on' : 'off',
  };
  return template.replace(/\{\{([a-z]+)\}\}/g, (whole, name: string) => values[name] ?? whole);
}

/** A root instruction file of the package, with the project's values filled in. */
export function rootText(manifest: Manifest, name: 'communication' | 'setup'): string {
  return fill(readFileSync(packageFile('templates', 'root', `${name}.md`), 'utf8'), manifest);
}

/**
 * The POSIX sh script that starts (or resumes) the communication session. The pane runs it with `sh`,
 * so it works whatever shell the person's panes use, and the instructions travel as files.
 */
export function communicationScript(manifest: Manifest, session: { id: string; resume: boolean }, systemFile: string, firstFile?: string): string {
  const spec = manifest.rootSessions;
  const argv = [
    'env', `OPERATOR_MANIFEST=${manifest.path}`, 'claude',
    ...(session.resume ? ['--resume', session.id] : ['--session-id', session.id]),
    ...(spec?.model ? ['--model', spec.model] : []),
    ...(spec?.args ?? []),
    '--append-system-prompt',
  ];
  return `#!/bin/sh\ncd ${shellQuote(manifest.root)} || exit 1\nexec ${argv.map(shellQuote).join(' ')} "$(cat ${shellQuote(systemFile)})"${firstFile ? ` "$(cat ${shellQuote(firstFile)})"` : ''}\n`;
}

/** Writes the start script for this start of the session and answers the line that runs it. */
async function startLine(manifest: Manifest, dir: string, session: { id: string; resume: boolean }, systemFile: string, firstFile?: string): Promise<string> {
  const script = join(dir, 'communication.sh');
  await writeFile(script, communicationScript(manifest, session, systemFile, firstFile), { mode: 0o700 });
  return `sh ${shellQuote(script)}`;
}

type PaneState = 'agent' | 'shell' | 'gone' | 'unreachable';

async function paneState(herdr: Herdr, paneId: string): Promise<PaneState> {
  try {
    const atShell = await herdr.atShell(paneId);
    return atShell === true ? 'shell' : 'agent';
  } catch (error) {
    if (error instanceof HerdrRefusal && /not_found/.test(error.reason)) return 'gone';
    return 'unreachable';
  }
}

export interface RootDeps {
  manifest: Manifest;
  docs: DocStore;
  herdr: Herdr;
  host: string;
  log: Logger;
}

/** A new tab for the session in the root's herdr workspace; a workspace made for it lends its first tab. */
async function rootTab(deps: RootDeps): Promise<HerdrTab> {
  const label = deps.manifest.herdr.workspace;
  // A root session runs no job: it is labelled with its project only (docs/tasks.md).
  const tags = { projectId: projectId(deps.manifest.state, deps.host) };
  const found = await deps.herdr.findWorkspace(label);
  if (found) return deps.herdr.createTab(found, deps.manifest.root, ROOT_TAB, tags);
  if (!deps.herdr.createWorkspace) throw new Error(`herdr workspace ${label} does not exist`);
  return deps.herdr.createWorkspace(deps.manifest.root, label, tags);
}

/**
 * Keeps the communication session running on this host: resumes its Claude session in its tab when it
 * ended there, and opens a new tab when the tab is gone. `first` is the opening message of a session
 * that starts fresh; a resumed one continues its conversation.
 */
export async function ensureCommunication(deps: RootDeps, options: { first?: string; now?: Date } = {}): Promise<{ session: RootSession; action: 'running' | 'restarted' | 'started' | 'unreachable' }> {
  const now = options.now ?? new Date();
  const stored = await deps.docs.get<RootSession>(ROOT_SESSIONS_COLLECTION, 'communication');
  const record = stored?.value;
  const dir = join(deps.manifest.runtime.stateDir, 'root');
  await mkdir(dir, { recursive: true });
  const systemFile = join(dir, 'communication.md');
  await writeFile(systemFile, rootText(deps.manifest, 'communication'));
  if (record && record.host === deps.host) {
    const state = await paneState(deps.herdr, record.paneId);
    if (state === 'unreachable') return { session: record, action: 'unreachable' };
    if (state !== 'gone') await titleOnce(deps.herdr, record.paneId);
    if (state === 'agent') return { session: record, action: 'running' };
    if (state === 'shell') {
      if (now.getTime() - Date.parse(record.restartedAt ?? record.startedAt) < RESTART_EVERY_MS) return { session: record, action: 'running' };
      const resume = claudeSessionExists(deps.manifest.root, record.sessionId, process.env) === true;
      const restarted = { ...record, restartedAt: now.toISOString() };
      // Recorded before it starts, against the record as read: of two restarters, one types the command.
      if ((await deps.docs.replace(ROOT_SESSIONS_COLLECTION, 'communication', restarted, { etag: stored?.etag, missingIsConflict: true })) === 'conflict') return { session: record, action: 'running' };
      await deps.herdr.runInPane(record.paneId, await startLine(deps.manifest, dir, { id: record.sessionId, resume }, systemFile));
      deps.log.info('the communication session had ended; started it again in its tab', { pane: record.paneId, resumed: resume });
      return { session: restarted, action: 'restarted' };
    }
  }
  const tab = await rootTab(deps);
  await titleOnce(deps.herdr, tab.paneId);
  const previous = record?.sessionId;
  const resume = previous !== undefined && claudeSessionExists(deps.manifest.root, previous, process.env) === true;
  const sessionId = resume && previous ? previous : randomUUID();
  let firstFile: string | undefined;
  if (!resume && options.first) {
    firstFile = join(dir, 'first.md');
    await writeFile(firstFile, options.first);
  }
  const session: RootSession = { host: deps.host, workspaceId: tab.workspaceId, tabId: tab.tabId, paneId: tab.paneId, sessionId, startedAt: now.toISOString() };
  // Recorded before it starts, and only over the record as read: `operator init` and a daemon starting
  // or replacing it at the same moment leave one session, and the loser closes the tab it opened.
  const written = record
    ? (await deps.docs.replace(ROOT_SESSIONS_COLLECTION, 'communication', session, { etag: stored?.etag, missingIsConflict: true })) === 'written'
    : (await deps.docs.create(ROOT_SESSIONS_COLLECTION, 'communication', session)) !== 'exists';
  if (!written) {
    await deps.herdr.closeTab(tab.tabId).catch(() => undefined);
    const winner = (await deps.docs.get<RootSession>(ROOT_SESSIONS_COLLECTION, 'communication'))?.value;
    return { session: winner ?? session, action: 'running' };
  }
  await deps.herdr.runInPane(tab.paneId, await startLine(deps.manifest, dir, { id: sessionId, resume }, systemFile, firstFile));
  deps.log.info('started the communication session', { pane: tab.paneId, resumed: resume });
  return { session, action: 'started' };
}

/**
 * What the daemon appends to a run's question in the root inbox, telling the person how to answer.
 * It is the runtime's own text, not the question: operator status takes it off again.
 */
export const WAIT_QUESTION_HINT = '(operator waits lists open questions; answer with operator trigger)';

/**
 * What stands between the asking run's title and its question in the root inbox. Like the hint, it is
 * the runtime's own text: operator status takes the title and this lead-in off again.
 */
export const WAIT_QUESTION_LEAD = ' asks the person: ';

/** The root inbox notice of a run that ends asking the person: who asks, the question, how to answer. */
export function waitNotice(title: string, question: string): string {
  return `${title}${WAIT_QUESTION_LEAD}${question} ${WAIT_QUESTION_HINT}`;
}

/** Leaves a notice for the person; the same key twice is one notice. */
export async function postInbox(docs: DocStore, key: string, text: string, now = new Date()): Promise<void> {
  await docs.create<InboxItem>(ROOT_INBOX_COLLECTION, key, { text: text.length > NOTICE_LIMIT ? `${text.slice(0, NOTICE_LIMIT - 1)}…` : text, createdAt: now.toISOString() }, INBOX_TTL_MS);
}

/** How long the communication session must have read idle before a notice is typed into it. */
export const QUIET_BEFORE_NOTICE_MS = 60_000;

const INERT: Record<string, string> = { ';': ',', '&': '+', '|': '/', '`': '’', "'": '’', '"': '”', '$': '＄', '<': '‹', '>': '›', '(': '[', ')': ']', '\\': '/', '!': 'ǃ', '^': 'ˆ' };

/**
 * A notice as it is typed: one line, without the characters a shell reads as a separator, a
 * substitution, a redirection, a quote, a history expansion or a terminal control character. The session is checked to hold the pane first, but it can
 * exit in the moment before the text arrives; then the shell reads `operator: ...`, a command that does
 * not exist, and nothing in it runs.
 */
export function inert(text: string): string {
  // Control characters first: an escape could end a bracketed paste, a Ctrl-U erase the prefix.
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').replace(/[;&|`'"$<>()\\!^]/g, (char) => INERT[char] ?? ' ');
}

/**
 * Types the undelivered notices into the communication session as one message, only once its agent
 * has read idle for `QUIET_BEFORE_NOTICE_MS`, so a notice rarely lands in a message the person is
 * still writing there, and only while the agent - not the pane's shell - holds the terminal. A
 * message takes whole notices up to its limit; the rest wait for the next one. Delivery is at least
 * once: a crash between typing and recording it types the notice again. `quiet` is the caller's
 * memory of since when the session has read idle.
 */
export async function deliverInbox(deps: RootDeps, quiet: { idleSince?: number }, now = new Date()): Promise<number> {
  const record = (await deps.docs.get<RootSession>(ROOT_SESSIONS_COLLECTION, 'communication'))?.value;
  if (!record || record.host !== deps.host) return 0;
  const status = await deps.herdr.agentStatus(record.paneId).catch(() => undefined);
  if (status !== 'idle' && status !== 'done') { delete quiet.idleSince; return 0; }
  quiet.idleSince ??= now.getTime();
  if (now.getTime() - quiet.idleSince < QUIET_BEFORE_NOTICE_MS) return 0;
  const waiting = (await deps.docs.list<InboxItem>(ROOT_INBOX_COLLECTION)).filter((item) => !item.value.deliveredAt).sort((a, b) => a.value.createdAt.localeCompare(b.value.createdAt));
  if (waiting.length === 0) return 0;
  // An agent that exited leaves its last status behind; typed into the shell, a notice would run.
  if ((await deps.herdr.atShell(record.paneId).catch(() => undefined)) !== false) return 0;
  const pending: typeof waiting = [];
  let message = 'operator:';
  for (const item of waiting) {
    const next = `${message}${pending.length > 0 ? ' /' : ''} ${inert(item.value.text)}`;
    if (pending.length > 0 && next.length > MESSAGE_LIMIT) break;
    pending.push(item);
    message = next;
  }
  await deps.herdr.runInPane(record.paneId, message);
  for (const item of pending) {
    await deps.docs.replace(ROOT_INBOX_COLLECTION, item.key, { ...item.value, deliveredAt: now.toISOString() }, { ttlMs: INBOX_TTL_MS }).catch((error: unknown) => {
      deps.log.warn('could not mark a delivered notice; it may be delivered again', { notice: item.key, error: errorText(error) });
    });
  }
  deps.log.info('delivered notices to the communication session', { count: pending.length });
  // The session now answers them; the next notices wait for it to be quiet again.
  delete quiet.idleSince;
  return pending.length;
}

/** What a monitor run reads about the job an event concerns. */
export function jobSummary(job: JobRecord, status: string, message?: string): JsonObject {
  return {
    id: job.id,
    workflow: job.workflow,
    operation: job.operation,
    subject: job.subject,
    status,
    attempt: job.attempt,
    ...(job.member ? { member: job.member } : {}),
    ...(job.run?.host ? { host: job.run.host } : {}),
    ...(message ? { message } : {}),
  };
}

/** Every host a manifest declares, the primary included though no workspace names it. */
export function knownHosts(manifest: Manifest): string[] {
  return [...new Set([...declaredHosts(manifest), ...(manifest.primary ? [manifest.primary] : [])])].sort();
}

/**
 * The host whose own monitor handles an event: `host` when the manifest names hosts and a primary
 * and `host` is one of its workers; undefined - the primary's monitor, as without hosts - otherwise.
 */
export function monitorHost(manifest: Manifest, host: string | undefined): string | undefined {
  if (host === undefined || manifest.primary === undefined || !namesHosts(manifest) || host === manifest.primary) return undefined;
  return declaredHosts(manifest).includes(host) ? host : undefined;
}

/**
 * Queues one monitor run for an event. `id` makes it once-only for 30 days: the same event raised
 * again - by a restarted daemon, or a stuck job still queued after the monitor's job record expired -
 * is the job already queued. `host` asks for that host's own monitor (monitorHost); the input names
 * the host the monitor runs on as `runsOn` whenever the manifest names hosts. Undefined when the
 * project runs no monitor.
 */
export async function raiseEvent(jobs: JobStore, manifest: Manifest, event: { name: string; id: string; subject: string; detail: JsonObject; host?: string }): Promise<{ id: string; created: boolean } | undefined> {
  if (!manifest.rootSessions?.monitor) return undefined;
  const markerKey = stableId('e', event.id);
  const marker = (await jobs.docs.get<{ job: string }>(ROOT_EVENTS_COLLECTION, markerKey))?.value;
  if (marker) return { id: marker.job, created: false };
  const host = monitorHost(manifest, event.host);
  const runsOn = host ?? (namesHosts(manifest) ? manifest.primary : undefined);
  const queued = await enqueue(jobs, {
    project: manifest.project,
    workflow: ROOT_WORKFLOW,
    operation: MONITOR_OPERATION,
    subject: event.subject,
    input: { event: event.name, ...event.detail, ...(runsOn ? { runsOn } : {}) },
    trigger: { id: `event:${event.id}`, name: event.name, kind: 'event' },
    ...(host ? { host } : {}),
  });
  // Written after the job, so a crash in between raises the event again into the same job.
  await jobs.docs.create(ROOT_EVENTS_COLLECTION, markerKey, { job: queued.id, event: event.name, at: new Date().toISOString() }, EVENT_TTL_MS);
  return queued;
}
