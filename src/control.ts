import { spawn } from 'node:child_process';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { scrubText } from './health.ts';
import { errorText, type Logger } from './log.ts';
import { ManifestError, manifestDigest, parseManifest, type Manifest } from './manifest.ts';
import { processAlive, processIdentity, readJsonFile, sameProcess, writeJsonAtomic, type ProcessIdentity } from './runfiles.ts';

/**
 * The status `operator run` exits with when the daemon stopped to load a changed manifest: not 0, so
 * a service manager that restarts only a failed service starts it again too.
 */
export const RESTART_EXIT_CODE = 75;

/** How much of a failed update's output its log line carries, from the end. */
const OUTPUT_TAIL = 1500;
/** How much of the output file is read back, from the end. */
const OUTPUT_READ = 64 * 1024;
/**
 * How much of the output's end is redacted, ahead of the tail that is kept: redaction is slow on some
 * odd text, and a credential cut at this edge lies far before the tail.
 */
const SCRUB_WINDOW = 16 * 1024;
/**
 * The shortest time between two restarts for a changed manifest on one host. A command that rewrites
 * the manifest on every run would otherwise restart the daemon every few seconds.
 */
export const RESTART_SPACING_MS = 10 * 60_000;
const OUTPUT_FILE = 'control-update.log';
/** The running command's process id, so a daemon started meanwhile never runs a second one beside it. */
const PID_FILE = 'control-update.pid';
/** When this host's daemon last restarted for a changed manifest. */
const RESTART_FILE = 'control-restart.json';

/** The command an update left running, as its pid file records it. */
interface LeftCommand { pid: number; startedAt: string; identity?: ProcessIdentity }

/** A JSON state file of the updater; one that cannot be read as JSON counts as absent. */
async function readState<T>(path: string): Promise<T | undefined> {
  try { return await readJsonFile<T>(path); } catch { return undefined; }
}

export interface CommandOutcome { code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; output: string; error?: string; unguarded?: string }
export type RunShell = (command: string, cwd: string, timeoutMs: number, outputPath: string) => Promise<CommandOutcome>;

async function readTail(path: string): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, OUTPUT_READ);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Runs a shell command in its own process group with its output in `outputPath`, ending the group
 * when it runs past `timeoutMs`. The child is unreferenced, so a daemon stopping meanwhile exits at
 * once and the command runs on to its end, as a service's detached work does.
 */
export const runShell: RunShell = async (command, cwd, timeoutMs, outputPath) => {
  // The output is the command's own, unredacted: readable by this account only.
  const out = await open(outputPath, 'w', 0o600);
  await out.chmod(0o600);
  const pidPath = join(dirname(outputPath), PID_FILE);
  try {
    return await new Promise<CommandOutcome>((resolve) => {
      let timedOut = false;
      const child = spawn('/bin/sh', ['-c', command], { cwd, env: process.env, stdio: ['ignore', out.fd, out.fd], detached: true });
      child.unref();
      // Its start time too, so a later daemon never takes a process that reused the id for this command.
      const record: LeftCommand | undefined = child.pid === undefined ? undefined : { pid: child.pid, startedAt: new Date().toISOString(), ...(processIdentity(child.pid) ? { identity: processIdentity(child.pid)! } : {}) };
      let unguarded: string | undefined;
      const written = record ? writeJsonAtomic(pidPath, record, 0o600).catch((error: unknown) => { unguarded = errorText(error); }) : Promise.resolve();
      const timer = setTimeout(() => {
        timedOut = true;
        try { if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      }, timeoutMs);
      timer.unref();
      const finish = (outcome: Omit<CommandOutcome, 'output'>): void => {
        clearTimeout(timer);
        const removed = written.then(() => rm(pidPath, { force: true })).catch(() => undefined);
        const read = readTail(outputPath).catch(() => '');
        void Promise.all([read, removed]).then(([output]) => resolve({ ...outcome, output, ...(unguarded ? { unguarded } : {}) }));
      };
      child.on('error', (error) => finish({ code: null, signal: null, timedOut, error: errorText(error) }));
      child.on('exit', (code, signal) => finish({ code, signal, timedOut }));
    });
  } finally {
    await out.close();
  }
};

/** The end of the output, redacted first: a cut made before redaction can split a credential from what marks it. */
export function tail(text: string): string {
  const trimmed = text.trim();
  const window = trimmed.length > SCRUB_WINDOW ? trimmed.slice(-SCRUB_WINDOW) : trimmed;
  const clean = scrubText(window, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  return clean.length > OUTPUT_TAIL ? `...${clean.slice(-OUTPUT_TAIL)}` : clean;
}

function formatMs(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
}

/** What went wrong; undefined when the command succeeded. */
function failureOf(outcome: CommandOutcome, timeoutMs: number): string | undefined {
  if (outcome.error !== undefined) return `could not start: ${outcome.error}`;
  if (outcome.timedOut) return `ran past its timeout of ${formatMs(timeoutMs)}`;
  if (outcome.signal !== null) return `ended by ${outcome.signal}`;
  if (outcome.code !== 0) return `exit ${outcome.code}`;
  return undefined;
}

/**
 * The manifest's `control` update: runs it in the manifest's directory every `every`, one at a time,
 * and when it succeeds compares the manifest on disk with the one the daemon loaded. A changed manifest
 * that validates and passes the checks `operator run` makes at its start asks the daemon to restart;
 * one that does not is never loaded. The restart waits while the host is paused or held off its base,
 * never follows a stop, and comes at most once per RESTART_SPACING_MS.
 *
 * A failed run, and a run that finds an invalid manifest, is an ERROR each time: host health raises
 * the monitor only for errors spread over several five-minute spans of an hour, so one that passes
 * by itself never does, and one that lasts does.
 */
export class ControlUpdater {
  private readonly manifest: Manifest;
  private readonly log: Logger;
  /** Why the last restart that was tried waits, for the result of an order. */
  private waitMessage: string | undefined;
  /** Asks the daemon to restart; false when it is stopping already. */
  private readonly restart: () => boolean;
  /** The record of a restart being written, so the daemon's exit waits for it. */
  private recording: Promise<void> | undefined;
  private readonly run: RunShell;
  private readonly check: (next: Manifest) => Promise<string[]>;
  private readonly canRestart: () => Promise<boolean>;
  /** A changed manifest that passed every check and waits for the moment the daemon may restart. */
  private pending: { digest: string; manifest: Manifest } | undefined;
  private stopped = false;
  /** What a waiting restart last logged, so each reason to wait is logged once. */
  private waitLogged: string | undefined;
  private running: Promise<void> | undefined;
  private lastStart = Number.NEGATIVE_INFINITY;
  /** Whether the last run failed, so the first one to succeed again says so. */
  private failing = false;
  /** The digest of the manifest the daemon runs on, read from the file when the object carries none. */
  private loaded: string | undefined;
  private restarting = false;

  constructor(options: { manifest: Manifest; log: Logger; restart: () => boolean; run?: RunShell; check?: (next: Manifest) => Promise<string[]>; canRestart?: () => Promise<boolean> }) {
    this.manifest = options.manifest;
    this.log = options.log;
    this.restart = options.restart;
    this.run = options.run ?? runShell;
    this.check = options.check ?? (async () => []);
    this.canRestart = options.canRestart ?? (async () => true);
    this.loaded = options.manifest.digest;
  }

  /** The daemon is stopping: no update starts, and one still running restarts nothing. */
  stop(): void {
    this.stopped = true;
  }

  /** Starts the update when it is due and none runs, or retries a restart that waits; returns at once. */
  tick(now: number): void {
    const control = this.manifest.control;
    if (!control || this.stopped || this.restarting || this.running) return;
    // A restart that waits is tried on every tick; the update still runs on its interval and judges anew.
    if (now - this.lastStart < control.everyMs) {
      if (this.pending === undefined) return;
      this.running = this.tryRestart(now).catch((error: unknown) => {
        this.log.error('the restart for the changed manifest could not be judged; it is tried again', { error: errorText(error) });
      }).finally(() => { this.running = undefined; });
      return;
    }
    this.lastStart = now;
    this.running = this.update(now).then(() => undefined, (error: unknown) => {
      this.log.error('the control update could not be judged; it runs again at its next interval', { error: errorText(error) });
    }).finally(() => { this.running = undefined; });
  }

  /** Settles once no update runs. */
  async idle(): Promise<void> {
    await this.running;
  }

  /** Settles once the record of a restart is written; the update a stop left running is not waited for. */
  async settle(): Promise<void> {
    await this.recording;
  }

  /**
   * Runs the update now, whatever its interval - an order from another host - after any that runs
   * already, and answers what it did; `ok` is false when it failed or found a manifest it cannot load.
   */
  async now(at: number): Promise<{ ok: boolean; result: string }> {
    // Checked and started with no await between, so a timed run cannot start in the gap.
    while (this.running) await this.running;
    if (this.stopped) return { ok: false, result: 'the daemon is stopping; nothing was updated' };
    if (this.restarting) return { ok: true, result: 'the daemon already restarts to load a changed manifest' };
    this.lastStart = at;
    let outcome: { ok: boolean; result: string } = { ok: false, result: 'the control update could not be judged' };
    this.running = this.update(at).then((answer) => { outcome = answer; }, (error: unknown) => {
      this.log.error('the control update could not be judged; it runs again at its next interval', { error: errorText(error) });
      outcome = { ok: false, result: `the control update could not be judged: ${errorText(error)}` };
    }).finally(() => { this.running = undefined; });
    await this.running;
    return outcome;
  }

  private async update(now: number): Promise<{ ok: boolean; result: string }> {
    const control = this.manifest.control;
    if (!control) return { ok: false, result: 'the manifest declares no control update' };
    await mkdir(this.manifest.runtime.stateDir, { recursive: true });
    // A daemon that stopped while its update ran leaves the command running: the next waits for it, and
    // ends it once it runs past the timeout no daemon is left to enforce.
    if (await this.leftRunning(control.timeoutMs)) return { ok: false, result: 'an earlier control update still runs; this one did not start' };
    const startedAt = Date.now();
    const outcome = await this.run(control.update, this.manifest.root, control.timeoutMs, join(this.manifest.runtime.stateDir, OUTPUT_FILE));
    if (outcome.unguarded !== undefined) this.log.warn('could not record the running control update; a daemon started meanwhile would not wait for it', { error: outcome.unguarded });
    const failed = failureOf(outcome, control.timeoutMs);
    if (failed !== undefined) {
      this.log.error('the control update failed; the daemon keeps running on the manifest it loaded', { command: control.update, error: failed, output: tail(outcome.output) });
      this.failing = true;
      return { ok: false, result: `the control update failed: ${failed}` };
    }
    if (this.failing) {
      this.log.info('the control update succeeds again', { command: control.update });
      this.failing = false;
    }
    this.pending = undefined;
    this.waitLogged = undefined;
    let text: string;
    try { text = await readFile(this.manifest.path, 'utf8'); } catch (error) {
      this.log.warn('could not read the manifest after the control update; the daemon keeps running on the one it loaded', { manifest: this.manifest.path, error: errorText(error) });
      return { ok: false, result: 'the control update ran, and the manifest could not be read after it' };
    }
    const digest = manifestDigest(text);
    if (this.loaded === undefined) { this.loaded = digest; return { ok: true, result: 'updated; the manifest is unchanged' }; }
    if (digest === this.loaded) return { ok: true, result: 'updated; the manifest is unchanged' };
    let next: Manifest;
    try {
      next = parseManifest(text, this.manifest.path).manifest;
    } catch (error) {
      const problems = error instanceof ManifestError ? error.problems.join('; ') : errorText(error);
      this.log.error('the manifest changed but does not validate; the daemon keeps running on the one it loaded and restarts once a valid one lands', { manifest: this.manifest.path, error: problems });
      return { ok: false, result: 'updated, but the changed manifest does not validate; the daemon keeps running on the one it loaded' };
    }
    // A manifest that parses can still fail the start: a restart into it would loop, and a looping
    // daemon runs no update that could bring the fix.
    const problems = await this.check(next);
    if (problems.length > 0) {
      this.log.error('the manifest changed but the daemon could not start on it; it keeps running on the one it loaded and restarts once one it can start on lands', { manifest: this.manifest.path, error: problems.join('; ') });
      return { ok: false, result: `updated, but the daemon could not start on the changed manifest (${problems.join('; ')}); it keeps running on the one it loaded` };
    }
    this.pending = { digest, manifest: next };
    // The tick's clock moved on while the command ran.
    await this.tryRestart(now + (Date.now() - startedAt), true);
    if (this.restarting) return { ok: true, result: 'updated; the manifest changed, so the daemon restarts to load it' };
    if (this.stopped) return { ok: false, result: 'updated; the daemon is stopping, and loads the changed manifest at its next start' };
    if (this.pending) return { ok: true, result: `updated; ${this.waitMessage ?? 'the manifest changed; the daemon restarts to load it once it may'}` };
    return { ok: true, result: 'updated; the manifest changed again meanwhile and is judged at the next update' };
  }

  /** Whether the command an earlier daemon's update left is still running; it is killed past its timeout. */
  private async leftRunning(timeoutMs: number): Promise<boolean> {
    const path = join(this.manifest.runtime.stateDir, PID_FILE);
    const left = await readState<LeftCommand>(path);
    // Never 0 or 1: as a group, -1 would signal every process this account may reach.
    if (!left || !Number.isInteger(left.pid) || left.pid <= 1) return false;
    const alive = left.identity ? await sameProcess(left.pid, left.identity) : processAlive(left.pid);
    if (!alive) return false;
    // A clock set back puts the start in the future: the command is young, not gone.
    const started = Date.parse(left.startedAt);
    const age = Number.isFinite(started) ? Math.max(0, Date.now() - started) : Number.POSITIVE_INFINITY;
    if (age <= timeoutMs) {
      this.log.info('an earlier control update still runs; this one waits for its next interval', { pid: left.pid });
      return true;
    }
    // Only a process known to be that command is ended; without its start time, it is left alone.
    if (!left.identity) return false;
    let refused: string | undefined;
    try { process.kill(-left.pid, 'SIGKILL'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') refused = errorText(error); }
    await new Promise((resolve) => { setTimeout(resolve, 200).unref(); });
    if (refused !== undefined || await sameProcess(left.pid, left.identity)) {
      // An ERROR each interval, so a leftover that cannot be ended reaches the monitor through the host's health.
      this.log.error('an earlier control update runs past its timeout and could not be ended; no update runs beside it', { pid: left.pid, startedAt: left.startedAt, ...(refused ? { error: refused } : {}) });
      return true;
    }
    this.log.warn('an earlier control update ran past its timeout after its daemon stopped; it was ended', { pid: left.pid, startedAt: left.startedAt });
    return true;
  }

  /** `checked` when the checks just ran for this manifest, so they are not run twice in a row. */
  private async tryRestart(now: number, checked = false): Promise<void> {
    if (this.stopped || this.restarting) return;
    this.waitMessage = undefined;
    // The spacing is a local file and read first, so a restart waiting out its ten minutes does not
    // read the pause from the state on every tick.
    const path = join(this.manifest.runtime.stateDir, RESTART_FILE);
    const last = await readState<{ at: string }>(path);
    const lastAt = last ? Date.parse(last.at) : Number.NaN;
    if (Number.isFinite(lastAt) && now - lastAt < RESTART_SPACING_MS && now >= lastAt) {
      return this.waiting('spacing', `the manifest changed again within ${RESTART_SPACING_MS / 60_000}m of the last restart for a change; the daemon restarts at ${new Date(lastAt + RESTART_SPACING_MS).toISOString()} (an update must leave a manifest it did not change as it is)`);
    }
    if (!(await this.canRestart())) return this.waiting('paused', 'the manifest changed; the daemon restarts to load it once the host is no longer paused or held off its base');
    // The manifest the checks passed is the one the daemon would load; a change since is judged first.
    let current: string | undefined;
    try { current = manifestDigest(await readFile(this.manifest.path, 'utf8')); } catch { current = undefined; }
    const pending = this.pending;
    if (!pending || current !== pending.digest) { this.pending = undefined; return; }
    // The env file and the backend may have changed while the restart waited: checked once more.
    const problems = checked ? [] : await this.check(pending.manifest);
    if (problems.length > 0) {
      this.pending = undefined;
      this.log.error('the manifest changed but the daemon could not start on it; it keeps running on the one it loaded and restarts once one it can start on lands', { manifest: this.manifest.path, error: problems.join('; ') });
      return;
    }
    if (this.stopped || !this.restart()) return;
    this.restarting = true;
    this.pending = undefined;
    this.log.info('the manifest changed; the daemon restarts to load it, and running jobs are picked up again', { manifest: this.manifest.path });
    // Recorded once the restart is certain; a record that cannot be written only loses the spacing.
    this.recording = writeJsonAtomic(path, { at: new Date(now).toISOString() }, 0o600).catch((error: unknown) => {
      this.log.warn('could not record the restart for the changed manifest; the next one is not spaced from it', { error: errorText(error) });
    });
    await this.recording;
  }

  private waiting(reason: string, message: string): void {
    this.waitMessage = message;
    if (this.waitLogged === reason) return;
    this.waitLogged = reason;
    if (reason === 'spacing') this.log.warn(message, { manifest: this.manifest.path });
    else this.log.info(message, { manifest: this.manifest.path });
  }
}
