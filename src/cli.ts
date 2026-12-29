#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { CLAIMS_COLLECTION, isStateKey, liveClaims, releaseClaim, renewClaim, showClaim, takeClaim, type ClaimResult } from './claims.ts';
import { isMemberName, type JsonObject } from './contract.ts';
import { RESTART_EXIT_CODE } from './control.ts';
import { Daemon, HOST_ACTIVITY_COLLECTION, leaderKey } from './daemon.ts';
import { SUBJECT_TABS_COLLECTION, type SubjectTab } from './subject-tabs.ts';
import { parseDuration } from './duration.ts';
import { loadEnvFile } from './env.ts';
import { OperatorError } from './errors.ts';
import { HEALTH_EPISODES_COLLECTION, healthLine, HOST_HEALTH_COLLECTION, isHealthRecord, type HealthEpisode } from './health.ts';
import { readActivity } from './activity.ts';
import { createTerminal, installedTerminals, listTerminalPanes, TERMINAL_NAMES, TERMINALS, type TerminalKind } from './terminal.ts';
import { runJobExec } from './job-exec.ts';
import { enqueue, JobStore, type JobStatus } from './jobs.ts';
import { createLogger, errorText, type LogLevel } from './log.ts';
import { declaredHosts, isLocal, loadManifest, manifestPath, namesHosts, thisHost, type Manifest } from './manifest.ts';
import { clearPause, CONTROL_COLLECTION, readPause, requestPause } from './pause.ts';
import { clearCooldown } from './provider-quota.ts';
import { addQueueItem, getQueueItem, listQueue, QUEUE_COLLECTION, queuePriority, queueSourceKind, queueStatus, takeQueueItem, updateQueueItem, type QueueItem, type QueueWrite } from './queue.ts';
import { redactTokens } from './redact.ts';
import { elevatedPrivilege, privilegeWarning, refuseRoot, refuseRootService } from './privilege.ts';
import { installService, moveSecretsAdvice, serviceStatus, uninstallService } from './service.ts';
import { capabilityProblems, checkCapabilities, fileStateProblem, openState } from './state/open.ts';
import type { StateBackend } from './state/types.ts';
import { fireTrigger } from './triggers.ts';
import { baseInUse, validateProject } from './validate.ts';
import { credentialsFileFor, ensureCredentialsFile, manifestName, preflight, scaffold, trustAdvice } from './init.ts';
import { ensureCommunication, isRootHost, knownHosts, monitorHost, raiseEvent, ROOT_EVENTS_COLLECTION, ROOT_INBOX_COLLECTION, ROOT_SESSIONS_COLLECTION, rootText } from './root.ts';
import { allStatusText, buildStatus, serviceProjects, statusText, type ProjectStatus } from './status.ts';
import { allTasksText, buildTask, buildTasks, clearTasks, projectId, taskLimit, taskPhases, tasksText, taskText, TASK_PHASES, TASKS_COLLECTION, type ProjectTasks } from './tasks.ts';
import { releaseSlot, SLOT_HOLDS_COLLECTION, SLOT_RELEASES_COLLECTION } from './slot-holds.ts';
import { addExtraSlot, EXTRA_SLOTS_COLLECTION, extraDir, listExtraSlots, SLOT_SUBJECTS_COLLECTION, updateExtraSlot } from './slots.ts';
import { WaitStore } from './waits.ts';
import { NOTE_LIMITS, NOTES_COLLECTION, NoteStore, parseNotes } from './notes.ts';
import { SESSION_EVENTS_COLLECTION } from './session-events.ts';
import { herdrExtension } from './herdr-extension.ts';
import { RUNTIME_VERSION } from './version.ts';
import { HOST_ORDERS_COLLECTION, isOrderAction, listOrders, ORDER_ACTIONS, placeOrder } from './orders.ts';

const RESERVED_COLLECTIONS = new Set(['jobs', 'waits', 'threads', 'deliveries', 'tabs', 'provider-cooldowns', 'provider-affinities', SUBJECT_TABS_COLLECTION, CONTROL_COLLECTION, CLAIMS_COLLECTION, QUEUE_COLLECTION,
  EXTRA_SLOTS_COLLECTION, SLOT_SUBJECTS_COLLECTION, SLOT_HOLDS_COLLECTION, SLOT_RELEASES_COLLECTION, ROOT_SESSIONS_COLLECTION, ROOT_INBOX_COLLECTION, ROOT_EVENTS_COLLECTION, HOST_ACTIVITY_COLLECTION, HOST_HEALTH_COLLECTION, HEALTH_EPISODES_COLLECTION, HOST_ORDERS_COLLECTION, TASKS_COLLECTION, NOTES_COLLECTION, SESSION_EVENTS_COLLECTION]);
const PAUSE_POLL_MS = 5_000;
const DEFAULT_CLAIM_TTL = '1h';

const HELP = `operator ${RUNTIME_VERSION} - runs a project's workflow operations on timers and triggers

Usage: operator <command> [options]

Commands:
  herdr install|update|status|uninstall
                                   Manage Operator + Tasks in Herdr Desktop on this workstation
  init [--project <name>] [--state file|ainoflow] [--terminal hc|herdr]
                                   Set up this checkout: check what it needs, write a starter manifest and
                                   discovery where none exists, and start the root's communication session
  validate                         Check the manifest, its scripts, skills, schemas and the state backend
  run                              Run the daemon (one active daemon per project)
  trigger <workflow> <name>        Deliver a named trigger: resume a matching wait, or start the "on:" operation
  enqueue <workflow> <operation>   Queue one operation by hand
  jobs                             List jobs (newest last)
  job <id>                         Show one job record, with the notes delivered to it (id, how, when; never the text)
  waits                            List open waits
  note <workflow> --subject <s> --id <id> --text <t> | --text-file <f|->
                                   Hand a person's note about a subject to its run: typed into its live interactive
                                   session, else in the input of its next run (docs/notes.md); the same id is one note
  status                           A bounded snapshot of the project's health and work: slots, queue, what
                                   waits on a person, failures, cooldowns, hosts, run times (docs/status.md)
  status --all                     The same for every project with an Operator service for this user
  tasks                            The task list the project's discovery publishes, each task with what the runtime
                                   runs for it: jobs, waits, slot, terminal, cooldown (docs/tasks.md)
  tasks --all                      The same for every project with an Operator service for this user
  task <projectId> <id>            One task of a project on this host, with its description
  tasks clear                      Forget the kept task list and its source; the next operation that publishes
                                   becomes the source
  tabs                             List per-subject herdr tabs: subject, operation, member, tab and session
  activity [dir]                   What works in a directory on this host (default: the current one): its herdr
                                   panes and their status, its newest Claude sessions and the last message
  activity --hosts                 Each host's health and what its running jobs are doing, as each host last recorded it
  slot add <pool> --subject <s>    An on-demand slot for one task, removed once the task is over [--host h]
  slot list                        The on-demand slots
  slot remove <name>               Remove an on-demand slot as soon as nothing works in it
  slot release <pool> <member>     Free a member a subject still holds: its hold ends, and the waits, queued
                                   jobs and tabs recorded before now no longer keep other subjects out
  event <name>                     Hand an event to the root's monitor [--subject s] [--input json] [--id id]
                                   [--host h: that host's own monitor]
  pause                            Start no new job on this host (--host h: on that one) while running ones finish;
                                   --wait until none runs. The service resumes by itself when it starts again
  resume                           End a pause [--host h]
  cooldown clear <claude|codex>    End this host's usage-limit cooldown of a provider whose usage is back early [--host h]
  order <host> <update|restart>    Ask another host's daemon for one fixed action: run the manifest's control update
                                   now, or restart; it reads its orders every 30 seconds and records the result
  orders                           The orders kept for a week, with who asked and what each host did [--host h]
  service <install|uninstall|status> <project>
                                   Run the daemon as a user service: systemd operator@<project> on Linux,
                                   the LaunchAgent operator.<project> on macOS
  state <get|put|list|delete> <collection> [key]
                                   Project state for scripts and skills (reserved: jobs, waits, threads, deliveries,
                                   tabs, subject-tabs, provider-cooldowns, provider-affinities, control, subject-claims, work-queue,
                                   extra-slots, slot-subjects, slot-holds, slot-releases, root-sessions, root-inbox, root-events, host-activity, host-health,
                                   host-health-episodes, host-orders, tasks, notes, session-events)
  claim <take|renew|release|show> [subject] --run <id> [--ttl 1h]
                                   A compare-and-set lease on an opaque subject; show without a subject lists live claims
  queue <add|list|get|take|update> [id]
                                   The project's private work queue (see Claims and queue)
  job-exec <run-dir>               Internal: the job wrapper the daemon starts

Options:
  --manifest <path>     Manifest file (default: $OPERATOR_MANIFEST or ./operator.yaml)
  --subject <s>         Subject key for trigger/enqueue (opaque to the runtime)
  --input <json>        Input pointers as a JSON object
  --key <k>             Wait key a trigger answers (e.g. a question id)
  --id <id>             Trigger id; the same id twice is one job. note: the note's id; the same id is one note
  --text <text>         note: the note's text (at most ${NOTE_LIMITS.text} characters)
  --text-file <f|->     note: read the note's text from a file, or - for stdin
  --member <m>          enqueue: the workspace member the job runs in
  --project <name>      init: the project name (default: the checkout's directory name)
  --state <provider>    init: file keeps the state on this host (default); ainoflow shares it, as more hosts need
  --terminal <t>        init: where watched runs open, hc (Herdr Core, the default) or herdr; an existing operator.yaml keeps its own
  --host <h>            slot add: the host whose slot it is (default: the primary); pause, resume, cooldown clear:
                        the host whose record it is (default: this one); event: the host whose monitor handles it;
                        orders: only that host's
  --hosts               activity: every host's health and running jobs
  --all                 status, tasks: every project set up as a service for this user (~/.config/operator/*.env)
  --limit <n>           tasks: at most this many tasks (default 200, at most 1000)
  --phase <p,...>       tasks: only these phases: backlog, ready, in_progress, review, done, cancelled
  --status <s>          jobs: only this status
  --dry-run             run: start scripts, never agents, on a separate file state
  --allow-root          run: start even as root, where every agent could change the whole machine
  --describe            validate: run each script with --describe and print the base slots start from
  --offline             validate: do not contact the state backend or origin
  --if-match <etag>     state put: write only if unchanged
  --prefix <p>          state list: key prefix
  --where <k=v>         state list: top-level equality filter (repeatable)
  --reason <text>       pause: why, for the log and the owner
  --wait                pause: return once no job runs
  --timeout <duration>  pause --wait: give up after this long (default: wait as long as it takes)
  --run <id>            claim, queue take: the run taking or holding it
  --ref <r>             queue take: an opaque reference to what the run delivers the item in
  --ttl <duration>      claim take/renew: how long the lease lasts (default 1h)
  --env-file <path>     service install: secrets file the service reads (OPERATOR_ENV_FILE)
  --no-start            service install: enable the service without starting it now
  --refresh-path        service install: rewrite the PATH line of an existing env file from your login shell
  --json                Machine-readable output
  --log-level <level>   debug, info, warn or error (default info)
  -h, --help            This help
  -v, --version         Print the version

Claims and queue:
  Subjects, run ids and item ids use letters, digits, '.', '_', ':' and '-' (at most 120).
  A lease lasts at most 24h (renew to keep a subject longer); expiry is judged by the reading host's clock.
  claim take|renew|release <subject> --run <id> [--ttl 1h]   exit 3 when another run holds it
  queue add --title <t> --body-file <f|-> [--priority critical|high|medium|low]
            [--status ready|needs-decision|blocked] [--source-kind owner|project-session] [--source-ref r]
  queue list [--status s]  |  queue get <id>
  queue take <id> --run <id> [--ref <r>]           ready or needs-decision -> taken; --ref is opaque
  queue update <id> --if-match <etag> [--status s] [--title t] [--body-file f|-] [--priority p]
`;

const options = {
  manifest: { type: 'string' },
  subject: { type: 'string' },
  input: { type: 'string' },
  key: { type: 'string' },
  id: { type: 'string' },
  member: { type: 'string' },
  project: { type: 'string' },
  state: { type: 'string' },
  terminal: { type: 'string' },
  host: { type: 'string' },
  hosts: { type: 'boolean' },
  all: { type: 'boolean' },
  status: { type: 'string' },
  limit: { type: 'string' },
  phase: { type: 'string' },
  'dry-run': { type: 'boolean' },
  'allow-root': { type: 'boolean' },
  describe: { type: 'boolean' },
  offline: { type: 'boolean' },
  'if-match': { type: 'string' },
  prefix: { type: 'string' },
  where: { type: 'string', multiple: true },
  reason: { type: 'string' },
  wait: { type: 'boolean' },
  timeout: { type: 'string' },
  'env-file': { type: 'string' },
  run: { type: 'string' },
  ttl: { type: 'string' },
  title: { type: 'string' },
  'body-file': { type: 'string' },
  text: { type: 'string' },
  'text-file': { type: 'string' },
  priority: { type: 'string' },
  'source-kind': { type: 'string' },
  'source-ref': { type: 'string' },
  ref: { type: 'string' },
  'no-start': { type: 'boolean' },
  'refresh-path': { type: 'boolean' },
  json: { type: 'boolean' },
  'log-level': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof options; allowPositionals: true }>>['values'];

class UsageError extends OperatorError {
  constructor(message: string) {
    super('USAGE', message);
  }
}

function parseInput(text: string | undefined): JsonObject {
  if (text === undefined) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new UsageError('--input must be a JSON object'); }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new UsageError('--input must be a JSON object');
  return parsed as JsonObject;
}

function load(values: Values): Manifest {
  const { manifest, warnings } = loadManifest(manifestPath(values.manifest));
  for (const warning of warnings) process.stderr.write(`warning: ${warning}\n`);
  if (manifest.envFile) loadEnvFile(manifest.envFile, manifest.envKeys);
  return manifest;
}

function print(values: Values, data: unknown, text: () => string): void {
  process.stdout.write(values.json ? `${JSON.stringify(data, null, 2)}\n` : `${text()}\n`);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function commandValidate(values: Values): Promise<number> {
  const { manifest, warnings } = loadManifest(manifestPath(values.manifest));
  if (manifest.envFile) loadEnvFile(manifest.envFile, manifest.envKeys);
  // Read from the manifest alone, so an offline check reports it too.
  const fileProblem = fileStateProblem(manifest)?.message;
  let stateProblems: string[] | undefined = fileProblem ? [fileProblem] : undefined;
  if (!values.offline && !fileProblem) {
    try {
      const backend = openState(manifest);
      stateProblems = capabilityProblems(manifest, await backend.capabilities());
    } catch (error) {
      stateProblems = [errorText(error)];
    }
  }
  const report = await validateProject(manifest, warnings, { herdr: createTerminal(manifest.terminal, manifest.project), describe: values.describe === true, offline: values.offline === true, ...(stateProblems ? { stateProblems } : {}) });
  const operations = [...manifest.workflows.values()].reduce((sum, workflow) => sum + workflow.operations.size, 0);
  const base = values.describe === true ? await baseInUse(manifest) : undefined;
  print(values, { manifest: manifest.path, ...report, ...(base ? { base: { name: base.base ?? null, source: base.source } } : {}) }, () => [
    ...(base ? [base.text] : []),
    ...report.warnings.map((warning) => `warning: ${warning}`),
    ...report.problems.map((problem) => `problem: ${problem}`),
    report.problems.length === 0
      ? `ok: ${manifest.path} - project ${manifest.project}, ${manifest.workflows.size} workflow(s), ${operations} operation(s), ${manifest.pools.size} pool(s)${values.offline ? ', state not checked' : `, state ${manifest.state.provider} ready`}`
      : `${report.problems.length} problem(s) in ${manifest.path}`,
  ].join('\n'));
  return report.problems.length === 0 ? 0 : 1;
}

async function commandRun(values: Values): Promise<number> {
  const level = (values['log-level'] ?? 'info') as LogLevel;
  if (!['debug', 'info', 'warn', 'error'].includes(level)) throw new UsageError('--log-level must be debug, info, warn or error');
  const privilege = elevatedPrivilege();
  refuseRoot(privilege, values['allow-root'] === true);
  if (privilege) process.stderr.write(`warning: ${privilegeWarning(privilege)}\n`);
  let manifest = load(values);
  const log = createLogger({ level, fields: { project: manifest.project } });
  const dryRun = values['dry-run'] === true;
  let backend: StateBackend;
  if (dryRun) {
    const stateDir = join(manifest.runtime.stateDir, 'dry-run');
    manifest = { ...manifest, runtime: { ...manifest.runtime, stateDir } };
    backend = openState(manifest, { fileStateDir: join(stateDir, 'state') });
    log.info('dry run: scripts run, agents are only logged, state is a local file store', { stateDir });
  } else {
    backend = openState(manifest);
    await checkCapabilities(manifest, backend);
  }
  const daemon = new Daemon({ manifest, backend, log, herdr: createTerminal(manifest.terminal, manifest.project, log), dryRun });
  const stop = (signal: string): void => { log.info('stopping', { signal }); daemon.stop(); };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  await daemon.run();
  if (daemon.restartRequested) {
    log.info('the daemon stopped to load the changed manifest; its service manager starts it again, and a daemon started by hand is started again by hand', { exitCode: RESTART_EXIT_CODE });
    return RESTART_EXIT_CODE;
  }
  return 0;
}

function openForCommand(manifest: Manifest): StateBackend {
  return openState(manifest);
}

async function commandTrigger(values: Values, positionals: string[]): Promise<number> {
  const [workflow, name] = positionals;
  if (!workflow || !name) throw new UsageError('usage: operator trigger <workflow> <name> [--subject s] [--input json] [--key k] [--id id]');
  const manifest = load(values);
  const backend = openForCommand(manifest);
  const result = await fireTrigger(manifest, new JobStore(backend.docs, manifest.runtime.retentionMs), new WaitStore(backend.docs), {
    workflow,
    name,
    subject: values.subject ?? '',
    input: parseInput(values.input),
    ...(values.key ? { key: values.key } : {}),
    ...(values.id ? { id: values.id } : {}),
  });
  print(values, result, () => [
    ...result.resumed.map((r) => (result.duplicate ? `duplicate, dropped: wait ${r.waitId} was already resumed as job ${r.jobId}` : `resumed wait ${r.waitId} -> job ${r.jobId}${r.created ? '' : ' (already queued)'}`)),
    ...(result.started ? [`${result.started.created && !result.duplicate ? 'queued' : 'duplicate, dropped:'} job ${result.started.jobId}`] : []),
  ].join('\n'));
  return 0;
}

async function commandEnqueue(values: Values, positionals: string[]): Promise<number> {
  const [workflow, operation] = positionals;
  if (!workflow || !operation) throw new UsageError('usage: operator enqueue <workflow> <operation> [--subject s] [--input json] [--id id] [--member m]');
  if (values.member !== undefined && !isMemberName(values.member)) throw new UsageError(`--member expects a workspace member name, got ${JSON.stringify(values.member)}`);
  const manifest = load(values);
  if (!manifest.workflows.get(workflow)?.operations.has(operation)) throw new OperatorError('UNKNOWN_OPERATION', `workflow ${workflow} has no operation ${operation}`);
  const backend = openForCommand(manifest);
  const result = await enqueue(new JobStore(backend.docs, manifest.runtime.retentionMs), {
    project: manifest.project,
    workflow,
    operation,
    subject: values.subject ?? '',
    input: parseInput(values.input),
    trigger: { id: values.id ?? `manual:${new Date().toISOString()}`, name: 'enqueue', kind: 'manual' },
    ...(values.member ? { member: values.member } : {}),
  });
  print(values, result, () => `${result.created ? 'queued' : 'duplicate, dropped:'} job ${result.id}`);
  return 0;
}

async function commandJobs(values: Values, positionals: string[], single: boolean): Promise<number> {
  const manifest = load(values);
  const store = new JobStore(openForCommand(manifest).docs, manifest.runtime.retentionMs);
  if (single) {
    const id = positionals[0];
    if (!id) throw new UsageError('usage: operator job <id>');
    const job = await store.get(id);
    if (!job) throw new OperatorError('NOT_FOUND', `no job ${id}`);
    // The notes delivered to the job, without their text: which, how and when.
    const notes = await new NoteStore(store.docs, manifest.runtime.retentionMs).deliveredTo(job);
    process.stdout.write(`${JSON.stringify({ ...redactTokens(job), notes }, null, 2)}\n`);
    return 0;
  }
  const jobs = await store.list(values.status as JobStatus | undefined);
  print(values, redactTokens(jobs), () => jobs.map((job) => [
    job.updatedAt.slice(0, 19), job.id, job.status.padEnd(11), `${job.workflow}/${job.operation}`, job.subject || '-', `a${job.attempt}`,
    job.waitingFor ?? job.outcome?.failure?.reason ?? job.outcome?.message ?? '',
  ].join('  ')).join('\n') || 'no jobs');
  return 0;
}

/**
 * `operator note`: one note, taken the way a result's `notes` are (notes.ts, docs/notes.md). Answers
 * whether it is new or already known; a new note for a subject the runtime cannot hand it to is
 * dropped with its reason and exits 3.
 */
async function commandNote(values: Values, positionals: string[]): Promise<number> {
  const [workflow] = positionals;
  const usage = 'usage: operator note <workflow> --subject <s> --id <id> (--text <t> | --text-file <f|->)';
  if (!workflow || positionals.length > 1 || values.subject === undefined || values.id === undefined) throw new UsageError(usage);
  if ((values.text === undefined) === (values['text-file'] === undefined)) throw new UsageError(`give exactly one of --text or --text-file; ${usage}`);
  const text = values.text ?? await readNoteText(values['text-file'] ?? '');
  const manifest = load(values);
  const parsed = parseNotes([{ id: values.id, workflow, subject: values.subject, text }], manifest.workflows);
  const [request] = parsed.notes;
  if (!request) throw new UsageError(`note refused: ${parsed.dropped.map((reason) => reason.replace(/^notes\[0\]\.?/, '')).join('; ')}`);
  const store = new NoteStore(openForCommand(manifest).docs, manifest.runtime.retentionMs);
  const [applied] = await store.apply([request], { by: 'cli' });
  if (!applied) throw new OperatorError('NOTE_NOT_STORED', 'the note was not stored');
  const { note, outcome } = applied;
  const where = `note ${note.id} for ${note.workflow}/${note.subject || '-'}`;
  print(values, { outcome: outcome === 'stored' ? 'new' : 'known', id: note.id, workflow: note.workflow, subject: note.subject, state: note.state, reason: note.reason ?? null, deliveries: note.deliveries }, () =>
    outcome === 'known' ? `already known: ${where} is ${note.state}${note.reason ? ` (${note.reason})` : ''}`
      : note.state === 'dropped' ? `new, dropped: ${where} (${note.reason ?? 'dropped'})` : `new: ${where} is pending; the daemon hands it to the subject's run`);
  return outcome === 'stored' && note.state === 'dropped' ? 3 : 0;
}

async function readNoteText(path: string): Promise<string> {
  if (path === '') throw new UsageError('--text-file needs a path, or - for stdin');
  return path === '-' ? await readStdin() : readFileSync(path, 'utf8');
}

async function commandWaits(values: Values): Promise<number> {
  const manifest = load(values);
  const waits = await new WaitStore(openForCommand(manifest).docs).listOpen();
  print(values, waits, () => waits.map((w) => `${w.id}  ${w.workflow}  on ${w.on}${w.key ? `:${w.key}` : ''}  subject ${w.subject || '-'}  resumes ${w.resume}  since ${w.createdAt}`).join('\n') || 'no open waits');
  return 0;
}

/**
 * The project's snapshot, read-only; with --all, every project whose service env file is in
 * ~/.config/operator/. One project that cannot be read is an entry saying why, never a failed command.
 */
async function commandStatus(values: Values): Promise<number> {
  if (!values.all) {
    const manifest = load(values);
    const status = await buildStatus(manifest, openForCommand(manifest).docs, { host: thisHost() });
    print(values, status, () => statusText(status));
    return 0;
  }
  if (values.manifest !== undefined) throw new UsageError('status --all reads the manifest each service names; drop --manifest');
  const entries: ProjectStatus[] = [];
  for (const found of serviceProjects(homedir())) entries.push(await serviceStatusEntry(values, found));
  print(values, entries, () => allStatusText(entries));
  return 0;
}

/**
 * One project of status --all. Each project loads its own env file, so what one loads is taken out
 * of the environment again before the next: a key never carries over to another project.
 */
async function serviceStatusEntry(values: Values, found: { project: string; manifest?: string; error?: string }): Promise<ProjectStatus> {
  return serviceEntry(values, found, (manifest) => buildStatus(manifest, openForCommand(manifest).docs, { host: thisHost() }));
}

/** One project of a command's --all, read by `read` with that project's own env file loaded for the read alone. */
async function serviceEntry<T>(values: Values, found: { project: string; manifest?: string; error?: string }, read: (manifest: Manifest) => Promise<T>): Promise<T | { project: { name: string }; error: string }> {
  if (found.manifest === undefined) return { project: { name: found.project }, error: found.error ?? 'no manifest named' };
  if (!existsSync(found.manifest)) return { project: { name: found.project }, error: 'manifest not found: ' + found.manifest };
  const before = { ...process.env };
  try {
    const manifest = load({ ...values, manifest: found.manifest });
    return await read(manifest);
  } catch (error) {
    return { project: { name: found.project }, error: errorText(error) };
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
  }
}

/**
 * The task list the project's source operation publishes (docs/tasks.md), read-only; with --all,
 * every project with a service on this host, as status --all reads them. `tasks clear` forgets the
 * list and its source.
 */
async function commandTasks(values: Values, rest: string[]): Promise<number> {
  const [action, ...extra] = rest;
  if (action === 'clear') {
    if (values.all || extra.length > 0) throw new UsageError('usage: operator tasks clear [--manifest <path>]');
    const manifest = load(values);
    const cleared = await clearTasks(openForCommand(manifest).docs);
    print(values, { cleared }, () => (cleared ? 'cleared the task list and its source; the next operation that publishes one becomes the source' : 'no task list was kept'));
    return 0;
  }
  if (action !== undefined) throw new UsageError('usage: operator tasks [--json] [--limit <n>] [--phase <phase>,...] [--all]  |  operator tasks clear');
  const limit = taskLimit(values.limit);
  if (limit === undefined) throw new UsageError('--limit: expected a whole number from 1 to 1000');
  const phases = taskPhases(values.phase);
  if (phases === undefined) throw new UsageError('--phase: expected one or more of ' + TASK_PHASES.join(', ') + ', separated by commas');
  const read = (manifest: Manifest) => buildTasks(manifest, openForCommand(manifest).docs, { host: thisHost(), limit, phases });
  if (!values.all) {
    const list = await read(load(values));
    print(values, list, () => tasksText(list));
    return 0;
  }
  if (values.manifest !== undefined) throw new UsageError('tasks --all reads the manifest each service names; drop --manifest');
  const entries: ProjectTasks[] = [];
  for (const found of serviceProjects(homedir())) entries.push(await serviceEntry(values, found, read));
  print(values, entries, () => allTasksText(entries));
  return 0;
}

/**
 * One task of the project with this id among the projects on this host: the manifest this command
 * would read, and every project with a service here. Exits 1, with `{"error": ...}` under --json,
 * when no project has the id or its list has no such task.
 */
async function commandTask(values: Values, rest: string[]): Promise<number> {
  const [wanted, id] = rest;
  if (!wanted || !id || rest.length > 2) throw new UsageError('usage: operator task <projectId> <id> [--json]');
  const fail = (message: string): number => {
    if (values.json) process.stdout.write(`${JSON.stringify({ error: message }, null, 2)}\n`);
    else process.stderr.write(`error: ${message}\n`);
    return 1;
  };
  const here = thisHost();
  const local = manifestPath(values.manifest);
  const candidates = [...new Set([...(existsSync(local) ? [local] : []), ...serviceProjects(homedir()).flatMap((found) => (found.manifest ? [found.manifest] : []))])];
  // Only the state settings decide the id, so no env file is loaded until the project is found.
  const path = candidates.find((candidate) => {
    try { return projectId(loadManifest(candidate).manifest.state, here) === wanted; } catch { return false; }
  });
  if (path === undefined) return fail(`no project on this host has the id ${wanted}`);
  const detail = await serviceEntry(values, { project: wanted, manifest: path }, (manifest) => buildTask(manifest, openForCommand(manifest).docs, id, { host: here }));
  if (detail === undefined) return fail(`project ${wanted} lists no task ${id}`);
  if ('error' in detail) return fail(detail.error);
  print(values, detail, () => taskText(detail));
  return 0;
}

/** What works in a directory on this host: no manifest, no state - read where the directory is. */
async function commandActivity(values: Values, rest: string[]): Promise<number> {
  if (values.hosts) {
    const manifest = load(values);
    type Activity = { host: string; at: string; runs: { job: string; operation: string; subject: string; member?: string; status?: string; last?: string }[] };
    const docs = openForCommand(manifest).docs;
    const hosts = (await docs.list<Activity>(HOST_ACTIVITY_COLLECTION)).map((item) => item.value).sort((a, b) => a.host.localeCompare(b.host));
    // The hosts the manifest names: a host taken out of it keeps its record for a month, but is no longer watched.
    const watched = namesHosts(manifest) ? new Set([...declaredHosts(manifest), ...(manifest.primary ? [manifest.primary] : [])]) : undefined;
    const health = (await docs.list<unknown>(HOST_HEALTH_COLLECTION)).map((item) => item.value).filter(isHealthRecord)
      .filter((h) => watched === undefined || watched.has(h.host)).sort((a, b) => a.host.localeCompare(b.host));
    const episodes = (await docs.list<HealthEpisode>(HEALTH_EPISODES_COLLECTION)).map((item) => item.value);
    print(values, hosts, () => [
      ...health.map((h) => healthLine(h, episodes)),
      ...hosts.map((h) => [
        `${h.host} (recorded ${h.at}): ${h.runs.length === 0 ? 'nothing running' : `${h.runs.length} running`}`,
        ...h.runs.map((r) => `  ${r.job}  ${r.operation}  ${r.subject || '-'}  member ${r.member ?? '-'}  ${r.status ?? '-'}${r.last ? `\n    last: ${r.last}` : ''}`),
      ].join('\n')),
    ].join('\n') || 'no host has recorded its activity in the last 10 minutes');
    return 0;
  }
  const kind = activityTerminal(values);
  const activity = await readActivity(rest[0] ?? process.cwd(), { panes: async () => (kind ? listTerminalPanes(kind) : undefined), env: process.env });
  print(values, activity, () => [
    `${activity.dir}: ${activity.live === null ? `live unknown (${kind ? `${TERMINAL_NAMES[kind]} not reachable` : 'no manifest names the terminal, and not exactly one is installed'})` : activity.live ? 'live' : 'not live'}${activity.lastActivityAt ? `, last session write ${activity.lastActivityAt}` : ', no Claude session'}`,
    ...activity.panes.map((p) => `pane ${p.pane}  ${p.agent ?? '-'}  ${p.status ?? '-'}  session ${p.session ?? '-'}  ${p.title ?? ''}`.trimEnd()),
    ...(activity.lastMessage ? ['last message:', activity.lastMessage] : []),
  ].join('\n'));
  return 0;
}

/** Lists the per-subject herdr tabs the runtime keeps, with their sessions. */
async function commandTabs(values: Values): Promise<number> {
  const manifest = load(values);
  const tabs = (await openForCommand(manifest).docs.list<SubjectTab>(SUBJECT_TABS_COLLECTION)).map((item) => item.value).sort((a, b) => a.since.localeCompare(b.since));
  print(values, tabs, () => tabs.map((t) => `${t.workflow}  ${t.subject || '-'}  ${t.operation}  member ${t.member ?? '-'}  tab ${t.tabId}  pane ${t.paneId}  session ${t.sessionId ?? '-'}  last ${t.jobId}  since ${t.since}`).join('\n') || 'no per-subject tabs');
  return 0;
}

/**
 * The host a pause, a resume or a cooldown clear is for: none when the manifest names no host, else
 * `--host` or this one. Its daemon reads the record by itself, so another host is reached through the
 * shared state, with no command run there. A host the manifest does not declare and no daemon leads
 * as is refused: no daemon reads its record, so a shell without the service's `OPERATOR_HOST` would
 * report a pause nothing obeys.
 */
async function pauseHost(manifest: Manifest, backend: StateBackend, requested?: string): Promise<string | undefined> {
  if (!namesHosts(manifest)) {
    if (requested !== undefined) throw new UsageError('--host names a host, and this manifest names none: the record is the one host\'s');
    return undefined;
  }
  const host = requested ?? thisHost();
  const hosts = knownHosts(manifest);
  if (hosts.includes(host) || (await backend.locks.exists(leaderKey(host)))) return host;
  throw new UsageError(requested !== undefined
    ? `the manifest declares no host ${host} and no daemon runs as it (hosts: ${hosts.join(', ')})`
    : `no workspace names host ${host} and no daemon runs as it (hosts: ${hosts.join(', ')}); set OPERATOR_HOST to the daemon's host`);
}

/** Pauses the project; with --wait returns once no job runs (0), or after --timeout (3). */
async function commandPause(values: Values): Promise<number> {
  const manifest = load(values);
  const backend = openForCommand(manifest);
  const docs = backend.docs;
  const store = new JobStore(docs, manifest.runtime.retentionMs);
  const timeoutMs = values.timeout === undefined ? undefined : parseDuration(values.timeout, '--timeout');
  const host = await pauseHost(manifest, backend, values.host);
  const { pause, created } = await requestPause(docs, `${userInfo().username}@${hostname()}`, values.reason, new Date(), host);
  const running = async (): Promise<number> => (await store.list('running')).filter((job) => host === undefined || job.run?.host === host).length;
  const count = await running();
  print(values, { pause, created, running: count }, () => `${created ? 'pausing' : `already paused since ${pause.since} by ${pause.by}`}: no new job starts; ${count} running job(s) finish first`);
  if (!values.wait) return 0;
  const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;
  for (let left = count; ; left = await running()) {
    if (!(await readPause(docs, host))) { process.stderr.write('the pause was ended while waiting\n'); return 1; }
    if (left === 0) { process.stdout.write('paused: no job running\n'); return 0; }
    if (Date.now() >= deadline) { process.stdout.write(`still ${left} job(s) running\n`); return 3; }
    await sleep(PAUSE_POLL_MS);
  }
}

async function commandResume(values: Values): Promise<number> {
  const manifest = load(values);
  const backend = openForCommand(manifest);
  const ended = await clearPause(backend.docs, await pauseHost(manifest, backend, values.host));
  print(values, { resumed: ended }, () => (ended ? 'resumed: queued jobs start on the next poll' : 'not paused'));
  return 0;
}

/**
 * Ends a provider's cooldown on this host after its usage came back before the reset it reported.
 * The daemon notices the change at its next poll and decides every job waiting for a quota again.
 */
async function commandCooldown(values: Values, positionals: string[]): Promise<number> {
  const [action, provider, ...extra] = positionals;
  if (action !== 'clear' || (provider !== 'claude' && provider !== 'codex') || extra.length > 0) throw new UsageError('usage: operator cooldown clear <claude|codex> [--host h]');
  const manifest = load(values);
  const backend = openForCommand(manifest);
  const { ended, standing } = await clearCooldown(backend.docs, provider, `${userInfo().username}@${hostname()}`, Date.now(), await pauseHost(manifest, backend, values.host));
  if (standing) {
    process.stderr.write(`${provider} hit its usage limit again at ${standing.detectedAt}, after the clear began; it cools down until ${standing.until}\n`);
    return 1;
  }
  print(values, { cleared: ended ?? null }, () => ended
    ? `cleared: ${provider} was cooling down until ${ended.until}; the daemon decides the jobs waiting for a quota again at its next poll`
    : `${provider} is not cooling down`);
  return 0;
}

/**
 * Leaves an order for another host's daemon: one of the fixed actions, never a command. The host is
 * checked as a pause's is, so an order nothing would read is refused rather than left waiting.
 */
async function commandOrder(values: Values, positionals: string[]): Promise<number> {
  const [host, action, ...extra] = positionals;
  if (!host || !isOrderAction(action) || extra.length > 0) throw new UsageError(`usage: operator order <host> <${ORDER_ACTIONS.join('|')}>`);
  const manifest = load(values);
  const backend = openForCommand(manifest);
  const target = await pauseHost(manifest, backend, host);
  if (target === undefined) throw new UsageError('an order goes to another host, and this manifest names none');
  const order = await placeOrder(backend.docs, target, action, `${userInfo().username}@${hostname()}`);
  print(values, order, () => `order ${order.id}: ${action} on ${target}; its daemon reads its orders every 30 seconds, and operator orders shows what it did`);
  return 0;
}

async function commandOrders(values: Values): Promise<number> {
  const manifest = load(values);
  const orders = await listOrders(openForCommand(manifest).docs, values.host);
  print(values, orders, () => orders.map((o) => `${o.at}  ${o.host}  ${o.action}  by ${o.by}  ${o.status}${o.result ? `: ${o.result}` : ''}`).join('\n') || 'no orders');
  return 0;
}

/**
 * The terminal `activity` reads: the one the manifest names (`--manifest`, `$OPERATOR_MANIFEST`, which
 * every run has, or ./operator.yaml), else the one terminal installed here. With no manifest and none
 * or both installed it reads none: the sessions in the directory still answer, and whether one is
 * live reads unknown rather than a guess between two terminals.
 */
function activityTerminal(values: Values): TerminalKind | undefined {
  if (values.manifest !== undefined || process.env['OPERATOR_MANIFEST'] !== undefined || existsSync(manifestPath(undefined))) return load(values).terminal;
  const installed = installedTerminals();
  return installed.length === 1 ? installed[0] : undefined;
}

/**
 * The terminal `init` sets up: --terminal, else the one an existing operator.yaml names, else the one
 * installed here; with both installed, the person picks (hc offered first), and a run without a
 * terminal to ask in must say --terminal.
 */
async function initTerminal(values: Values, named: TerminalKind | undefined): Promise<TerminalKind> {
  if (values.terminal !== undefined && !(TERMINALS as readonly string[]).includes(values.terminal)) throw new UsageError(`--terminal expects ${TERMINALS.join(' or ')}`);
  // An operator.yaml that exists decides where the session opens, so it is also what the preflight checks.
  if (named) {
    if (values.terminal !== undefined && values.terminal !== named) process.stderr.write(`warning: operator.yaml names terminal ${named}; --terminal ${values.terminal} is ignored - change the manifest to switch\n`);
    return named;
  }
  if (values.terminal !== undefined) return values.terminal as TerminalKind;
  const installed = installedTerminals();
  if (installed.length === 1 && installed[0]) return installed[0];
  // None installed: the preflight names hc's install, the default for a new project.
  if (installed.length === 0) return 'hc';
  if (!process.stdin.isTTY || values.json) throw new UsageError('both hc and herdr are installed: choose one with --terminal hc or --terminal herdr');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const answer = (await rl.question('Both Herdr Core (hc) and herdr are installed. Which one shows this project\'s sessions? [hc/herdr] (hc): ')).trim().toLowerCase();
      if (answer === '' || answer === 'hc') return 'hc';
      if (answer === 'herdr') return 'herdr';
    }
  } finally {
    rl.close();
  }
}

/**
 * Sets up the checkout in the current directory: the preflight, then the starter files that do not
 * exist yet, then the communication session with the setup as its first message. Safe to repeat.
 */
async function commandInit(values: Values): Promise<number> {
  const dir = process.cwd();
  const project = values.project ?? manifestName(basename(dir), 'project');
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(project)) throw new UsageError('--project expects lower-case letters, digits and dashes, starting with a letter');
  const state = values.state ?? 'file';
  if (state !== 'file' && state !== 'ainoflow') throw new UsageError('--state expects file or ainoflow');
  // A manifest that exists already keeps its terminal; a different --terminal is ignored with a warning.
  let named: TerminalKind | undefined;
  try { named = existsSync(join(dir, 'operator.yaml')) ? load({ ...values, manifest: join(dir, 'operator.yaml') }).terminal : undefined; } catch { named = undefined; }
  const kind = await initTerminal(values, named);
  const herdr = createTerminal(kind, project);
  // The credentials file exists before the person is asked to put the key in it, private and empty.
  const credentials = state === 'ainoflow' && ensureCredentialsFile(project) ? credentialsFileFor(project) : undefined;
  if (credentials && !values.json) process.stdout.write(`created ${credentials}, readable only by you, for the project's secrets\n`);
  const checks = await preflight(dir, project, { herdr, terminal: kind, state, privilege: () => elevatedPrivilege() });
  const failed = checks.filter((check) => check.required && !check.ok);
  if (!values.json) {
    for (const check of checks) process.stdout.write(`${check.ok ? 'ok  ' : check.required ? 'MISS' : 'warn'}  ${check.name.padEnd(13)} ${check.detail}\n`);
  }
  if (failed.length > 0) {
    print(values, { checks, ready: false }, () => `\n${failed.length} requirement(s) missing; fix them and run operator init again`);
    return 1;
  }
  const written = await scaffold(dir, project, state, undefined, kind);
  const manifest = load({ ...values, manifest: join(dir, 'operator.yaml') });
  // An operator.yaml that existed already decides where the session opens, whatever --terminal said.
  const session = manifest.terminal === kind ? herdr : createTerminal(manifest.terminal, manifest.project);
  if (!manifest.rootSessions) throw new OperatorError('NO_ROOT', 'operator.yaml declares no root sessions (root:); add them, or start the daemon without init');
  if (!isRootHost(manifest, thisHost())) throw new OperatorError('NOT_PRIMARY', `the root sessions run on the primary host ${manifest.primary ?? '(none named)'}, and this is ${thisHost()}: run operator init there`);
  const backend = openForCommand(manifest);
  await checkCapabilities(manifest, backend);
  // Claude Code asks once per folder whether to trust it, and an unattended run there waits on the question.
  const slotDirs = [...manifest.pools.values()].flatMap((pool) => pool.kind === 'workspaces' ? pool.members.filter((member) => member.worktree && isLocal(member, thisHost())).map((member) => member.cwd) : []);
  const trustNote = trustAdvice([manifest.root, ...slotDirs]);
  if (trustNote && !values.json) process.stdout.write(`warn  claude trust  ${trustNote}\n`);
  const log = createLogger({ level: (values['log-level'] as LogLevel | undefined) ?? 'warn' });
  const started = await ensureCommunication({ manifest, docs: backend.docs, herdr: session, host: thisHost(), log }, { first: rootText(manifest, 'setup') });
  print(values, { checks, written, project, session: started.session, action: started.action, ...(trustNote ? { trust: trustNote } : {}) }, () => [
    '',
    written.length > 0 ? `wrote ${written.join(', ')}` : 'every starter file existed already; none was changed',
    `${started.action === 'started' ? 'started' : started.action === 'restarted' ? 'restarted' : 'found'} the communication session in ${manifest.terminal === 'hc' ? `${TERMINAL_NAMES.hc}, terminal labelled operator.title=operator: root` : `herdr workspace ${manifest.herdr.workspace}, tab "operator: root"`}`,
    ...(state === 'ainoflow' && written.includes('operator.yaml') ? [
      'operator.yaml names no host, so this host runs everything. To add hosts, give each a logical name in the manifest',
      '(a workspace member\'s host, and primary for the one that runs the root sessions) and set OPERATOR_HOST=<that name>',
      'in each machine\'s service env file; no machine\'s own host name belongs in the repository.',
    ] : []),
    `Open ${manifest.terminal === 'hc' ? 'Herdr App, or hc attach,' : 'herdr'} and continue there: the session walks you through fitting the workflow to this repository.`,
  ].join('\n'));
  return 0;
}

/** The INFO lines a slot command writes, on stderr so --json output stays one document. */
function slotLog(): ReturnType<typeof createLogger> {
  return createLogger({ level: 'info', write: (line) => { process.stderr.write(`${line}\n`); } });
}

/** On-demand slots: one task each, removed by the daemon once that task is over; holds on members. */
async function commandSlot(values: Values, positionals: string[]): Promise<number> {
  const [action, arg, memberArg] = positionals;
  const manifest = load(values);
  const docs = openForCommand(manifest).docs;
  switch (action) {
    case 'add': {
      if (!arg || !values.subject) throw new UsageError('usage: operator slot add <pool> --subject <s> [--host h]');
      const host = values.host ?? (namesHosts(manifest) ? (manifest.primary ?? thisHost()) : thisHost());
      const slot = await addExtraSlot(manifest, docs, arg, values.subject, host);
      print(values, slot, () => `slot ${slot.name} of pool ${slot.pool} for ${slot.subject}: ${slot.host && slot.host !== thisHost() ? `${slot.cwd} from the main checkout on ${slot.host}` : extraDir(manifest, slot)}; queue its job with --member ${slot.name}`);
      return 0;
    }
    case 'list': {
      const slots = await listExtraSlots(docs);
      print(values, slots, () => slots.map((slot) => `${slot.name}  pool ${slot.pool}  ${slot.subject}  ${slot.host ?? '-'}  since ${slot.createdAt}${slot.dispose ? '  removing' : ''}${slot.blocked ? `  kept: ${slot.blocked}` : ''}`).join('\n') || 'no on-demand slots');
      return 0;
    }
    case 'remove': {
      if (!arg) throw new UsageError('usage: operator slot remove <name>');
      const slot = (await listExtraSlots(docs)).find((candidate) => candidate.name === arg);
      if (!slot) throw new OperatorError('NOT_FOUND', `no on-demand slot ${arg}`);
      const disposed = await updateExtraSlot(docs, slot.pool, slot.name, (current) => ({ ...current, dispose: true }));
      if (!disposed) throw new OperatorError('NOT_FOUND', `no on-demand slot ${arg}`);
      print(values, disposed, () => `slot ${slot.name} goes as soon as nothing works in it; work it would lose keeps it (operator slot list)`);
      return 0;
    }
    case 'release': {
      if (!arg || !memberArg) throw new UsageError('usage: operator slot release <pool> <member>');
      const { release, held } = await releaseSlot(manifest, docs, arg, memberArg);
      slotLog().info('slot released', { pool: release.pool, member: release.member, subject: held ? held.subject : undefined, reasons: held ? held.reasons.map((reason) => reason.kind + ' ' + reason.id).join(',') : undefined });
      print(values, { ...release, released: held }, () => held
        ? `released ${release.pool}/${release.member} from ${held.subject || '-'} (${held.reasons.map((reason) => reason.kind + ' ' + reason.id).join(', ')}); any subject may take it now`
        : `${release.pool}/${release.member} was not held; released anyway, so nothing recorded before now holds it`);
      return 0;
    }
    default:
      throw new UsageError('usage: operator slot <add|list|remove|release>');
  }
}

/** Hands an event to the root's monitor: one monitor run per event id. */
async function commandEvent(values: Values, positionals: string[]): Promise<number> {
  const [name] = positionals;
  if (!name || !/^[a-z][a-z0-9-]{0,62}$/.test(name)) throw new UsageError('usage: operator event <name> [--subject s] [--input json] [--id id] [--host h]; a name is lower-case letters, digits and dashes');
  const manifest = load(values);
  if (values.host !== undefined) {
    if (!namesHosts(manifest) || manifest.primary === undefined) throw new UsageError('--host hands the event to that host\'s own monitor, and this manifest names no hosts with a primary');
    if (!knownHosts(manifest).includes(values.host)) throw new UsageError(`the manifest declares no host ${values.host} (hosts: ${knownHosts(manifest).join(', ')})`);
  }
  const raised = await raiseEvent(new JobStore(openForCommand(manifest).docs, manifest.runtime.retentionMs), manifest, {
    name,
    // The same id handed to two hosts is two events, one for each host's monitor.
    id: `${name}:${monitorHost(manifest, values.host) !== undefined ? `${values.host}:` : ''}${values.id ?? new Date().toISOString()}`,
    subject: values.subject ?? '',
    detail: parseInput(values.input),
    ...(values.host !== undefined ? { host: values.host } : {}),
  });
  if (!raised) throw new OperatorError('NO_MONITOR', 'this project runs no monitor (root.monitor)');
  print(values, raised, () => `${raised.created ? 'queued' : 'duplicate, dropped:'} monitor job ${raised.id}`);
  return 0;
}

/** Warnings about the PATH a service env file holds, with the command that rewrites it. */
function pathWarnings(problems: readonly string[], project: string): string[] {
  if (problems.length === 0) return [];
  return [`warning: the service's PATH, which jobs start with, has problems: ${problems.join('; ')}; rewrite it with \`operator service install ${project} --refresh-path\``];
}

async function commandService(values: Values, positionals: string[]): Promise<number> {
  const [action, project] = positionals;
  if (!action || !project) throw new UsageError('usage: operator service <install|uninstall|status> <project>');
  switch (action) {
    case 'install': {
      const privilege = elevatedPrivilege();
      refuseRootService(privilege);
      if (privilege) process.stderr.write(`warning: ${privilegeWarning(privilege)}\n`);
      const report = installService({
        project,
        manifest: manifestPath(values.manifest),
        ...(values['env-file'] !== undefined ? { envFile: values['env-file'] } : {}),
        start: !values['no-start'],
        ...(values['refresh-path'] ? { refreshPath: true } : {}),
      });
      print(values, report, () => [
        `${report.instance}: ${report.started ? 'enabled and started' : 'enabled'} (unit ${report.unit}, env file ${report.env}: ${report.envPath})`,
        ...(report.env === 'kept' ? ['the existing env file was kept as it is; edit it to change the manifest, or pass --refresh-path to rewrite its PATH'] : []),
        ...(report.env === 'path-refreshed' ? ['the existing env file was kept; only its PATH was rewritten from your login shell'] : []),
        ...(report.pathFrom === 'calling-shell' ? ['warning: your shell gave no PATH when started as a new terminal, so the PATH written is this shell\'s; check it in the env file, since a directory this session added for itself is gone once it ends'] : []),
        ...pathWarnings(report.pathProblems, project),
        ...(report.secrets.length > 0 ? [`warning: ${moveSecretsAdvice({ env: report.envPath, credentials: credentialsFileFor(project) }, project, report.secrets)}`] : []),
        ...(report.manager === 'launchd'
          ? [`output goes to ${report.log}`, 'a LaunchAgent runs while you are logged in: on a Mac that runs unattended, turn on automatic login (System Settings > Users & Groups)']
          : report.linger ? [] : ['linger is off: the service stops when you log out; enable it with `loginctl enable-linger`']),
      ].join('\n'));
      return 0;
    }
    case 'uninstall': {
      const report = uninstallService(project);
      print(values, report, () => [
        `${report.instance}: stopped and disabled; running jobs were detached and finish on their own`,
        report.manager === 'launchd'
          ? (report.unitRemoved ? 'its LaunchAgent plist was removed' : 'it had no LaunchAgent plist')
          : report.unitRemoved ? 'no other project uses the unit, so it was removed' : 'the unit stays for the other enabled projects',
        `kept ${report.envPath}`,
      ].join('\n'));
      return 0;
    }
    case 'status': {
      const report = serviceStatus(project);
      print(values, report, () => [
        `${report.instance}: ${report.enabled}, ${report.active}; ${report.manager === 'launchd' ? 'plist' : 'unit'} ${report.unit ? 'present' : 'missing'}, env file ${report.env ? 'present' : 'missing'}${report.manager === 'launchd' ? '' : `, linger ${report.linger ? 'on' : 'off'}`}`,
        ...pathWarnings(report.pathProblems, project),
      ].join('\n'));
      return report.active === 'active' ? 0 : 3;
    }
    default:
      throw new UsageError(`unknown service action ${action}`);
  }
}

async function commandState(values: Values, positionals: string[]): Promise<number> {
  const [action, collection, key] = positionals;
  if (!action || !collection) throw new UsageError('usage: operator state <get|put|list|delete> <collection> [key]');
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(collection)) throw new UsageError('collection names are lower-case letters, digits and dashes');
  const manifest = load(values);
  const docs = openForCommand(manifest).docs;
  const needKey = (): string => { if (!key) throw new UsageError(`state ${action} needs a key`); return key; };
  const writable = (): void => { if (RESERVED_COLLECTIONS.has(collection)) throw new UsageError(`collection ${collection} belongs to the runtime and is read-only here`); };
  switch (action) {
    case 'get': {
      const doc = await docs.get(collection, needKey());
      if (!doc) throw new OperatorError('NOT_FOUND', `no ${collection}/${key}`);
      const value = redactTokens(doc.value);
      process.stdout.write(`${JSON.stringify(values.json ? { ...doc, value } : value, null, 2)}\n`);
      return 0;
    }
    case 'put': {
      writable();
      const value: unknown = JSON.parse(await readStdin());
      const outcome = await docs.replace(collection, needKey(), value, values['if-match'] ? { etag: values['if-match'] } : {});
      process.stdout.write(`${outcome}\n`);
      return outcome === 'written' ? 0 : 3;
    }
    case 'list': {
      const where: Record<string, string> = {};
      for (const entry of values.where ?? []) {
        const at = entry.indexOf('=');
        if (at < 1) throw new UsageError('--where takes field=value');
        where[entry.slice(0, at)] = entry.slice(at + 1);
      }
      const items = await docs.list(collection, { ...(values.prefix ? { prefix: values.prefix } : {}), where });
      const shown = redactTokens(items);
      process.stdout.write(`${JSON.stringify(shown, null, 2)}\n`);
      return 0;
    }
    case 'delete':
      writable();
      process.stdout.write(`${(await docs.delete(collection, needKey())) ? 'deleted' : 'absent'}\n`);
      return 0;
    default:
      throw new UsageError(`unknown state action ${action}`);
  }
}

function claimText(subject: string, result: ClaimResult): string {
  if (result.ok) return `${result.claim.releasedAt ? 'released' : 'held'}: ${result.claim.subject} by ${result.claim.run} until ${result.claim.expiresAt}`;
  if (result.reason === 'absent') return 'no claim';
  if (!result.holder) return `${result.reason}: ${subject} is held; the holder is unknown`;
  return `${result.reason}: ${result.holder.subject} is held by ${result.holder.run} until ${result.holder.expiresAt}`;
}

/** A claim answers 0 when the call took effect and 3 when another run holds the subject or none does. */
async function commandClaim(values: Values, positionals: string[]): Promise<number> {
  const [action, subject] = positionals;
  if (!action) throw new UsageError('usage: operator claim <take|renew|release|show> [subject] --run <id> [--ttl 1h]');
  const manifest = load(values);
  const store = openForCommand(manifest);
  if (action === 'show') {
    if (!subject) {
      const claims = await liveClaims(store);
      print(values, claims, () => claims.map((c) => `${c.subject}  ${c.run}  until ${c.expiresAt}`).join('\n') || 'no live claims');
      return 0;
    }
    const shown = await showClaim(store, key(subject, 'subject'));
    print(values, shown, () => {
      const state = shown.locked ? 'held' : 'free';
      const record = shown.claim ? ` - record: ${shown.claim.run} until ${shown.claim.expiresAt}${shown.claim.releasedAt ? ', released' : ''}` : ' - no record';
      const disagree = shown.claim && shown.live !== shown.locked ? ` (the record says ${shown.live ? 'held' : 'free'}; the lock decides)` : '';
      return `${state}: ${subject}${record}${disagree}`;
    });
    return 0;
  }
  if (!subject) throw new UsageError(`claim ${action} needs a subject`);
  if (!values.run) throw new UsageError(`claim ${action} needs --run <id>`);
  key(subject, 'subject');
  key(values.run, '--run');
  const ttlMs = parseDuration(values.ttl ?? DEFAULT_CLAIM_TTL, '--ttl');
  let result: ClaimResult;
  switch (action) {
    case 'take': result = await takeClaim(store, subject, values.run, ttlMs); break;
    case 'renew': result = await renewClaim(store, subject, values.run, ttlMs); break;
    case 'release': result = await releaseClaim(store, subject, values.run); break;
    default: throw new UsageError(`unknown claim action ${action}`);
  }
  print(values, result, () => claimText(subject, result));
  return result.ok ? 0 : 3;
}

async function readBody(path: string): Promise<string> {
  if (path === '') throw new UsageError('--body-file needs a path, or - for stdin');
  const body = path === '-' ? await readStdin() : readFileSync(path, 'utf8');
  if (!body.trim()) throw new UsageError(`the body read from ${path === '-' ? 'stdin' : path} is empty`);
  return body;
}

/** Subjects and run ids become state keys; a malformed one is a usage error, before any call. */
function key(value: string, what: string): string {
  if (!isStateKey(value)) throw new UsageError(`${what} ${JSON.stringify(value)} may only use letters, digits, '.', '_', ':' and '-' (at most 120)`);
  return value;
}

function queueLine(item: QueueItem): string {
  return [item.id, item.status.padEnd(14), item.priority.padEnd(8), item.title, item.takenBy ? `(taken by ${item.takenBy.run}${item.takenBy.ref ? `, ${item.takenBy.ref}` : ''})` : ''].join('  ').trimEnd();
}

function queueWritten(values: Values, result: QueueWrite): number {
  print(values, result, () => (result.ok ? `${queueLine(result.item)}\netag ${result.etag ?? 'unknown: changed since by another writer'}` : `${result.reason}: ${queueLine(result.item)}`));
  return result.ok ? 0 : 3;
}

/** The private work queue; a lost compare-and-set or an item that cannot be taken answers 3. */
async function commandQueue(values: Values, positionals: string[]): Promise<number> {
  const [action, id] = positionals;
  if (!action) throw new UsageError('usage: operator queue <add|list|get|take|update> [id] (see operator --help)');
  const manifest = load(values);
  const docs = openForCommand(manifest).docs;
  const needId = (): string => { if (!id) throw new UsageError(`queue ${action} needs an item id`); return id; };
  switch (action) {
    case 'add': {
      if (!values.title?.trim() || values['body-file'] === undefined) throw new UsageError('queue add needs --title and --body-file');
      if (values['source-ref'] !== undefined && values['source-kind'] === undefined) throw new UsageError('--source-ref goes with --source-kind');
      const item = await addQueueItem(docs, {
        title: values.title,
        body: await readBody(values['body-file']),
        ...(values.priority ? { priority: queuePriority(values.priority) } : {}),
        ...(values.status ? { status: queueStatus(values.status) } : {}),
        ...(values['source-kind'] ? { source: { kind: queueSourceKind(values['source-kind']), ...(values['source-ref'] ? { ref: values['source-ref'] } : {}) } } : {}),
      });
      print(values, item, () => `added ${queueLine(item)}`);
      return 0;
    }
    case 'list': {
      const items = await listQueue(docs, values.status ? queueStatus(values.status) : undefined);
      print(values, items, () => items.map(queueLine).join('\n') || 'queue is empty');
      return 0;
    }
    case 'get': {
      const doc = await getQueueItem(docs, needId());
      print(values, { ...doc.value, etag: doc.etag }, () => `${queueLine(doc.value)}\netag ${doc.etag}\n\n${doc.value.body}`);
      return 0;
    }
    case 'take': {
      if (!values.run) throw new UsageError('queue take needs --run <id>');
      return queueWritten(values, await takeQueueItem(docs, needId(), key(values.run, '--run'), values.ref));
    }
    case 'update': {
      if (!values['if-match']) throw new UsageError('queue update needs --if-match <etag> from queue get');
      if (values.title !== undefined && !values.title.trim()) throw new UsageError('--title cannot be empty');
      return queueWritten(values, await updateQueueItem(docs, needId(), {
        ...(values.status ? { status: queueStatus(values.status) } : {}),
        ...(values.title !== undefined ? { title: values.title } : {}),
        ...(values['body-file'] !== undefined ? { body: await readBody(values['body-file']) } : {}),
        ...(values.priority ? { priority: queuePriority(values.priority) } : {}),
      }, values['if-match']));
    }
    default:
      throw new UsageError(`unknown queue action ${action}`);
  }
}

export async function main(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof options; allowPositionals: true }>>;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n\n${HELP}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (values.version) { process.stdout.write(`${RUNTIME_VERSION}\n`); return 0; }
  if (values.help || !command) { process.stdout.write(HELP); return command || values.help ? 0 : 2; }
  try {
    switch (command) {
      case 'herdr': {
        const [action] = rest;
        // remove is the earlier name of uninstall and stays accepted.
        if (rest.length !== 1 || (action !== 'install' && action !== 'update' && action !== 'status' && action !== 'uninstall' && action !== 'remove')) {
          throw new UsageError('usage: operator herdr install|update|status|uninstall');
        }
        process.stdout.write(await herdrExtension(action === 'remove' ? 'uninstall' : action) + '\n');
        return 0;
      }
      case 'init': return await commandInit(values);
      case 'slot': return await commandSlot(values, rest);
      case 'event': return await commandEvent(values, rest);
      case 'validate': return await commandValidate(values);
      case 'run': return await commandRun(values);
      case 'trigger': return await commandTrigger(values, rest);
      case 'enqueue': return await commandEnqueue(values, rest);
      case 'jobs': return await commandJobs(values, rest, false);
      case 'job': return await commandJobs(values, rest, true);
      case 'waits': return await commandWaits(values);
      case 'note': return await commandNote(values, rest);
      case 'status': return await commandStatus(values);
      case 'tasks': return await commandTasks(values, rest);
      case 'task': return await commandTask(values, rest);
      case 'tabs': return await commandTabs(values);
      case 'activity': return await commandActivity(values, rest);
      case 'pause': return await commandPause(values);
      case 'resume': return await commandResume(values);
      case 'cooldown': return await commandCooldown(values, rest);
      case 'order': return await commandOrder(values, rest);
      case 'orders': return await commandOrders(values);
      case 'service': return await commandService(values, rest);
      case 'state': return await commandState(values, rest);
      case 'claim': return await commandClaim(values, rest);
      case 'queue': return await commandQueue(values, rest);
      case 'job-exec': {
        if (!rest[0]) throw new UsageError('usage: operator job-exec <run-dir>');
        return await runJobExec(rest[0]);
      }
      default:
        process.stderr.write(`unknown command ${command}\n\n${HELP}`);
        return 2;
    }
  } catch (error) {
    if (error instanceof UsageError) { process.stderr.write(`${error.message}\n`); return 2; }
    process.stderr.write(`error${error instanceof OperatorError ? ` [${error.code}]` : ''}: ${errorText(error)}\n`);
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
