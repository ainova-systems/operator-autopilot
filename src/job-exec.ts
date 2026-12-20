import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { claudeSessionExists, claudeSessionPath } from './claude-session.ts';
import { loadEnvFile } from './env.ts';
import { quotaFromLines, readEventTail, type QuotaResume, type QuotaWait } from './provider-quota.ts';
import { parseResult } from './contract.ts';
import { OperatorError } from './errors.ts';
import { processIdentity, readJsonFile, runPath, writeJsonAtomic, type CommandInfo, type ExitInfo, type LaunchSpec, type WrapperInfo } from './runfiles.ts';

const HEARTBEAT_MS = 5_000;
const KILL_GRACE_MS = 10_000;
const RESULT_POLL_MS = 1_000;
const HEAD_CHARS = 4_000;
/** What claude 2.1.308 prints when it refuses a session id. */
const ALREADY_IN_USE = 'is already in use';
const NO_CONVERSATION = 'No conversation found with session ID';
/** What Codex 0.173 prints when it refuses to resume a thread another process still writes. */
const ACTIVE_WRITER = 'already has an active writer';
/** How long a run waits for that process before each new resume. */
const CODEX_WRITER_WAITS_MS = [5_000, 15_000];

/** Signals the command's whole process group, so a shell's children end with it. */
export function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

/** Signals a command: its whole process group when it leads one, otherwise the process alone. */
export function signalCommand(command: CommandInfo, signal: NodeJS.Signals): void {
  if (command.group !== false) { signalGroup(command.pid, signal); return; }
  try {
    process.kill(command.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

/** True once the result file holds a complete JSON object with a status; a half-written file is not yet. */
export async function resultWritten(path: string): Promise<boolean> {
  return (await resultStatus(path)) !== null;
}

/**
 * Why a complete result file breaks the result contract, or null when it keeps it, is absent or is
 * still being written. A session that wrote such a file believes it handed its result over, while
 * nothing reads one without a valid status.
 */
export async function resultProblems(path: string, subject: string): Promise<string[] | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = parseResult(raw, subject);
  return parsed.ok ? null : parsed.errors;
}

/** The status of a complete result file, or null while there is none. */
export async function resultStatus(path: string): Promise<string | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const parsed = JSON.parse(text) as { status?: unknown } | null;
    return typeof parsed?.status === 'string' ? parsed.status : null;
  } catch {
    // Still being written: the next poll reads it again.
    return null;
  }
}

/**
 * The job wrapper. It runs where the job is placed - a detached child of the daemon or a herdr
 * pane - executes the engine command in a process group of its own, and leaves the proof of
 * completion in the run directory: a heartbeat while it lives and `exit.json` when the command
 * ends. It never talks to the state backend, so a pane needs no credentials beyond what the
 * command itself loads. An attended command owns the terminal instead and stays in the wrapper's
 * process group, so the terminal's keys and resizes reach it; the wrapper ends it once its result
 * file is written, because the slot it holds goes to the next run. A kept or retained session is
 * handed over instead and stays until the runtime ends it, which it never does while it works.
 */
export async function runJobExec(runDir: string): Promise<number> {
  const launch = await readJsonFile<LaunchSpec>(runPath(runDir, 'launch'));
  if (!launch) throw new OperatorError('RUN_DIR_INVALID', `no launch.json in ${runDir}`);
  if (launch.envFile) loadEnvFile(launch.envFile, launch.envKeys);

  // The heartbeat exists before wrapper.json does, so an observer never sees a wrapper without one.
  const beat = (): Promise<void> => writeFile(runPath(runDir, 'heartbeat'), new Date().toISOString());
  await beat();
  const self = processIdentity(process.pid);
  const wrapper: WrapperInfo = { pid: process.pid, host: launch.host ?? hostname(), startedAt: new Date().toISOString(), ...(self ? { identity: self } : {}) };
  await writeJsonAtomic(runPath(runDir, 'wrapper'), wrapper);
  const heartbeat = setInterval(() => {
    beat().catch((error: unknown) => process.stderr.write(`operator: heartbeat write failed: ${(error as Error).message}\n`));
  }, HEARTBEAT_MS);

  const output = createWriteStream(runPath(runDir, 'output'), { flags: 'a' });
  output.on('error', (error) => process.stderr.write(`operator: output.log write failed: ${error.message}\n`));
  const banner = `operator: job ${launch.jobId} attempt ${launch.attempt} - ${launch.title}\n`;
  process.stdout.write(banner);
  output.write(banner);

  const attended = launch.attended;
  const sessionEnv = { ...process.env, ...launch.env };
  const initialTranscript = launch.claudeSession ? claudeSessionPath(launch.cwd, launch.claudeSession.id, sessionEnv) : undefined;
  // Existing transcript errors belong to an earlier turn, never to this invocation.
  let transcriptOffset = initialTranscript ? (await readEventTail(initialTranscript)).size : 0;
  let outputOffset = 0;
  let quota: QuotaWait | undefined;
  let quotaChecking = false;
  let quotaPaused = false;
  const checkQuota = async (): Promise<void> => {
    if (!launch.provider || released || closedAfterResult || await resultWritten(String(launch.env['OPERATOR_RESULT']))) { quotaPaused = false; return; }
    const transcript = launch.claudeSession ? claudeSessionPath(launch.cwd, launch.claudeSession.id, sessionEnv) : undefined;
    let found: QuotaWait | undefined;
    for (const [path, isTranscript] of [[runPath(runDir, 'output'), false], ...(transcript ? [[transcript, true] as const] : [])] as const) {
      const tail = await readEventTail(path, isTranscript ? transcriptOffset : outputOffset);
      if (isTranscript) transcriptOffset = tail.completeSize; else outputOffset = tail.completeSize;
      const candidate = quotaFromLines(tail.completeText, launch.provider, Date.now(), sessionEnv['TZ']);
      // Prefer the protocol timestamp over a transcript's less precise rendered message.
      if (candidate && (!found || !found.explicitReset && candidate.explicitReset)) found = candidate;
    }
    if (found && (!quota || found.id !== quota.id && (found.explicitReset || Date.parse(quota.until) <= Date.now()))) {
      quota = found;
      await writeJsonAtomic(runPath(runDir, 'quota'), quota);
    }
    if (!quota) return;
    const resumed = await readJsonFile<QuotaResume>(runPath(runDir, 'quotaResume'));
    // Only renewable workspace ownership can outlive the active timeout. Guard capacity cannot.
    quotaPaused = Boolean(attended && launch.suspendQuotaTimeout) && (resumed?.id !== quota.id || resumed.state !== 'sent');
  };
  const checkQuotaSafely = async (): Promise<void> => {
    try { await checkQuota(); } catch (error) {
      // Observation is optional; a broken log must never disable the execution deadline or
      // prevent the wrapper from publishing its exit and stopping its heartbeat.
      quotaPaused = false;
      process.stderr.write(`operator: quota check failed: ${(error as Error).message}\n`);
    }
  };
  let timedOut = false;
  let closedAfterResult = false;
  let released = false;
  let current: CommandInfo | undefined;
  let stopping = false;
  /** The start of what the command printed, where claude says why a session would not start. */
  let head = '';
  /** Any signal forwarded while the wrapper waits between two commands ends the wait, and no command follows. */
  let signalled = false;
  let interruptWait: (() => void) | undefined;
  const forward = (signal: NodeJS.Signals): void => {
    if (signal !== 'SIGINT') stopping = true;
    signalled = true;
    interruptWait?.();
    if (current) signalCommand(current, signal);
  };
  process.on('SIGTERM', forward);
  process.on('SIGHUP', forward);
  // The terminal delivers Ctrl-C to an attended command itself; the wrapper must only survive it.
  process.on('SIGINT', attended ? () => undefined : forward);
  const runCommand = (argv: string[]): Promise<ExitInfo> => new Promise<ExitInfo>((resolveExit) => {
    const [command, ...args] = argv;
    const child = spawn(command ?? 'false', args, { cwd: launch.cwd, env: { ...process.env, ...launch.env }, stdio: attended ? 'inherit' : ['ignore', 'pipe', 'pipe'], detached: !attended });
    const identity = child.pid === undefined ? undefined : processIdentity(child.pid);
    const info: CommandInfo | undefined = child.pid === undefined ? undefined : { pid: child.pid, ...(attended ? { group: false } : {}), ...(identity ? { identity } : {}) };
    current = info;
    if (info) void writeJsonAtomic(runPath(runDir, 'command'), info).catch(() => undefined);
    const keep = (chunk: Buffer): void => { if (head.length < HEAD_CHARS) head += chunk.toString('utf8').slice(0, HEAD_CHARS - head.length); };
    child.stdout?.on('data', (chunk: Buffer) => { process.stdout.write(chunk); output.write(chunk); keep(chunk); });
    child.stderr?.on('data', (chunk: Buffer) => { process.stderr.write(chunk); output.write(chunk); keep(chunk); });
    const end = (): void => {
      if (!info) return;
      signalCommand(info, 'SIGTERM');
      setTimeout(() => signalCommand(info, 'SIGKILL'), KILL_GRACE_MS).unref();
    };
    let remaining = launch.timeoutMs;
    let checkedAt = Date.now();
    const timer = setInterval(() => {
      if (quotaChecking || released) return;
      quotaChecking = true;
      checkQuotaSafely().then(() => {
        const now = Date.now();
        if (!quotaPaused) remaining -= now - checkedAt;
        checkedAt = now;
        if (remaining <= 0 && !timedOut) { timedOut = true; end(); }
      }).finally(() => { quotaChecking = false; });
    }, Math.min(RESULT_POLL_MS, launch.timeoutMs));
    let closing = false;
    const watcher = attended ? setInterval(() => {
      resultStatus(attended.resultPath).then((status) => {
        if (status === null || closing) return;
        closing = true;
        // A noop run did nothing a person could ask about, so its session closes like any other.
        const keepMs = status === 'noop' ? 0 : attended.keepMs ?? 0;
        // A retained session stays until the runtime ends it: the next step of its operation for the
        // subject continues it, or the subject ends.
        const retain = status !== 'noop' && attended.retain === true;
        if (keepMs > 0 || retain) {
          // The pipeline goes on now; the session stays for questions.
          setTimeout(() => {
            released = true;
            // The run is over for the pipeline: its timeout no longer applies to a session kept for people.
            clearTimeout(timer);
            const exit: ExitInfo = { exitCode: null, signal: null, timedOut: false, finishedAt: new Date().toISOString(), released: true };
            void writeJsonAtomic(runPath(runDir, 'exit'), exit).catch((error: unknown) => process.stderr.write(`operator: exit.json write failed: ${(error as Error).message}\n`));
            // The session still draws the terminal, so the note goes to the run log only: text written
            // over a full-screen agent can leave its last frame half drawn - a spinner that never
            // clears - and the terminal then reports the idle session as working, which holds the
            // tab's next step for good.
            output.write(retain
              ? '\noperator: result handed over - the pipeline continues; this session stays open until the next step of this operation or the end of its subject\n'
              : `\noperator: result handed over - the pipeline continues; this session stays open ${Math.round(keepMs / 60_000)} min for questions, longer while it works\n`);
          }, attended.graceMs).unref();
          return;
        }
        // The same holds for the moments before the session is closed.
        output.write(`\noperator: result written - closing the session in ${Math.round(attended.graceMs / 1000)}s\n`);
        setTimeout(() => { closedAfterResult = true; end(); }, attended.graceMs).unref();
      }, (error: unknown) => process.stderr.write(`operator: result check failed: ${(error as Error).message}\n`));
    }, RESULT_POLL_MS) : undefined;
    child.on('error', (error) => {
      clearTimeout(timer);
      clearInterval(watcher);
      resolveExit({ exitCode: 127, signal: null, timedOut: false, finishedAt: new Date().toISOString(), error: error.message });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      clearInterval(watcher);
      // Whatever the command left behind in its own group ends with it; an attended one has none.
      if (info?.group !== false && info) signalGroup(info.pid, 'SIGKILL');
      resolveExit({ exitCode: code, signal, timedOut, finishedAt: new Date().toISOString(), ...(closedAfterResult ? { closedAfterResult: true } : {}) });
    });
  });

  const say = (text: string): void => { process.stdout.write(text); output.write(text); };
  const session = launch.claudeSession;
  let resuming = session?.resume === true;
  if (session) {
    // Resume or start: decided here, with the session's own environment and cwd.
    const exists = claudeSessionExists(launch.cwd, session.id, { ...process.env, ...launch.env });
    if (exists !== undefined && exists !== resuming) {
      resuming = exists;
      say(`operator: session ${session.id} ${exists ? 'has a transcript; resuming it' : 'has no transcript; starting it under its id'}\n`);
    }
  }
  let exit = await runCommand(session ? (resuming ? session.resumeArgv : session.freshArgv) : launch.argv);
  // A safety net for a session the transcript check misread: claude refusing to start an id it has,
  // or to resume one it has not, is tried once the other way - only on claude's own refusal message,
  // and never after a result, a signal or a hand-over. An attended session prints to its terminal,
  // not to the wrapper, so nothing proves a refusal there: one the owner ended stays ended.
  if (session && attended === undefined && !stopping && !released && !exit.timedOut && exit.signal === null && exit.exitCode !== 0
    && !(await resultWritten(String(launch.env['OPERATOR_RESULT'])))) {
    if (resuming ? head.includes(NO_CONVERSATION) : head.includes(ALREADY_IN_USE)) {
      resuming = !resuming;
      say(`operator: claude would not ${resuming ? 'start' : 'resume'} session ${session.id}; trying once to ${resuming ? 'resume' : 'start'} it\n`);
      head = '';
      exit = await runCommand(resuming ? session.resumeArgv : session.freshArgv);
    }
  }
  // A Codex thread whose earlier client has not let go yet - a tab the runtime just closed, or one a
  // console restored after a restart - refuses the resume at once. That process ends on its own, so
  // the resume is tried again after each wait, and a thread still held after the last one continues
  // in a fresh thread rather than failing the run. Only on Codex's own refusal message.
  const thread = launch.codexThread;
  if (thread && attended === undefined) {
    const waits = thread.retryDelaysMs ?? CODEX_WRITER_WAITS_MS;
    const refused = async (): Promise<boolean> => !stopping && !signalled && !released && !exit.timedOut && exit.signal === null && exit.exitCode !== 0
      && head.includes(ACTIVE_WRITER) && !(await resultWritten(String(launch.env['OPERATOR_RESULT'])));
    for (const wait of waits) {
      if (!(await refused())) break;
      say(`operator: codex thread ${thread.id} is still held by another process; resuming it again in ${Math.round(wait / 1000)}s\n`);
      // The refused command has ended: a signal now has no process to reach, only the wait to end.
      current = undefined;
      await new Promise<void>((resolveWait) => {
        if (signalled) { resolveWait(); return; }
        const timer = setTimeout(resolveWait, wait);
        interruptWait = () => { clearTimeout(timer); resolveWait(); };
      });
      interruptWait = undefined;
      if (stopping || signalled) break;
      head = '';
      exit = await runCommand(launch.argv);
    }
    if (await refused()) {
      say(`operator: codex thread ${thread.id} is still held; continuing in a fresh thread\n`);
      head = '';
      exit = await runCommand(thread.freshArgv);
    }
  }

  await checkQuotaSafely();
  clearInterval(heartbeat);
  const footer = `operator: exit ${exit.exitCode ?? exit.signal}${exit.timedOut ? ' (timed out)' : ''}${exit.closedAfterResult ? ' (closed after its result)' : ''}${exit.error ? ` (${exit.error})` : ''} - the runtime collects the result and ${launch.retainedTab ? 'keeps this tab for the subject' : 'closes this tab'}\n`;
  process.stdout.write(footer);
  output.write(footer);
  await new Promise<void>((resolveEnd) => output.end(resolveEnd));
  // A released run was collected already; its exit.json stays the one the daemon read.
  if (!released) await writeJsonAtomic(runPath(runDir, 'exit'), exit);
  return exit.exitCode ?? 1;
}
