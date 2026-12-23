import { spawn } from 'node:child_process';
import { mkdir, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { scrubText } from './health.ts';
import { errorText, type Logger } from './log.ts';
import { ManifestError, manifestDigest, parseManifest, type Manifest } from './manifest.ts';

/**
 * The status `operator run` exits with when the daemon stopped to load a changed manifest: not 0, so
 * a service manager that restarts only a failed service starts it again too.
 */
export const RESTART_EXIT_CODE = 75;

/** How much of a failed update's output its log line carries, from the end. */
const OUTPUT_TAIL = 1500;
/** How much of the output file is read back, from the end. */
const OUTPUT_READ = 64 * 1024;

export interface CommandOutcome { code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; output: string; error?: string }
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
  const out = await open(outputPath, 'w');
  try {
    return await new Promise<CommandOutcome>((resolve) => {
      let timedOut = false;
      const child = spawn('/bin/sh', ['-c', command], { cwd, env: process.env, stdio: ['ignore', out.fd, out.fd], detached: true });
      child.unref();
      const timer = setTimeout(() => {
        timedOut = true;
        try { if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      }, timeoutMs);
      timer.unref();
      const finish = (outcome: Omit<CommandOutcome, 'output'>): void => {
        clearTimeout(timer);
        readTail(outputPath).then((output) => resolve({ ...outcome, output }), () => resolve({ ...outcome, output: '' }));
      };
      child.on('error', (error) => finish({ code: null, signal: null, timedOut, error: errorText(error) }));
      child.on('exit', (code, signal) => finish({ code, signal, timedOut }));
    });
  } finally {
    await out.close();
  }
};

function tail(text: string): string {
  const trimmed = text.trim();
  return scrubText(trimmed.length > OUTPUT_TAIL ? `...${trimmed.slice(-OUTPUT_TAIL)}` : trimmed, OUTPUT_TAIL + 3);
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
 * that validates asks the daemon to restart; one that does not is never loaded.
 *
 * A failed run, and a run that finds an invalid manifest, is an ERROR each time: host health raises
 * the monitor only for errors spread over several five-minute spans of an hour, so one that passes
 * by itself never does, and one that lasts does.
 */
export class ControlUpdater {
  private readonly manifest: Manifest;
  private readonly log: Logger;
  private readonly restart: () => void;
  private readonly run: RunShell;
  private running: Promise<void> | undefined;
  private lastStart = Number.NEGATIVE_INFINITY;
  /** Whether the last run failed, so the first one to succeed again says so. */
  private failing = false;
  /** The digest of the manifest the daemon runs on, read from the file when the object carries none. */
  private loaded: string | undefined;
  private restarting = false;

  constructor(options: { manifest: Manifest; log: Logger; restart: () => void; run?: RunShell }) {
    this.manifest = options.manifest;
    this.log = options.log;
    this.restart = options.restart;
    this.run = options.run ?? runShell;
    this.loaded = options.manifest.digest;
  }

  /** Starts the update when it is due and none runs; returns at once. */
  tick(now: number): void {
    const control = this.manifest.control;
    if (!control || this.restarting || this.running || now - this.lastStart < control.everyMs) return;
    this.lastStart = now;
    this.running = this.update().then(() => undefined, (error: unknown) => {
      this.log.error('the control update could not be judged; it runs again at its next interval', { error: errorText(error) });
    }).finally(() => { this.running = undefined; });
  }

  /** Settles once no update runs. */
  async idle(): Promise<void> {
    await this.running;
  }

  /**
   * Runs the update now, whatever its interval - an order from another host - after any that runs
   * already, and answers what it did; `ok` is false when it failed or found a manifest it cannot load.
   */
  async now(at: number): Promise<{ ok: boolean; result: string }> {
    // Checked and started with no await between, so a timed run cannot start in the gap.
    while (this.running) await this.running;
    if (this.restarting) return { ok: true, result: 'the daemon already restarts to load a changed manifest' };
    this.lastStart = at;
    let outcome: { ok: boolean; result: string } = { ok: false, result: 'the control update could not be judged' };
    this.running = this.update().then((answer) => { outcome = answer; }, (error: unknown) => {
      this.log.error('the control update could not be judged; it runs again at its next interval', { error: errorText(error) });
      outcome = { ok: false, result: `the control update could not be judged: ${errorText(error)}` };
    }).finally(() => { this.running = undefined; });
    await this.running;
    return outcome;
  }

  private async update(): Promise<{ ok: boolean; result: string }> {
    const control = this.manifest.control;
    if (!control) return { ok: false, result: 'the manifest declares no control update' };
    await mkdir(this.manifest.runtime.stateDir, { recursive: true });
    const outcome = await this.run(control.update, this.manifest.root, control.timeoutMs, join(this.manifest.runtime.stateDir, 'control-update.log'));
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
    let text: string;
    try { text = await readFile(this.manifest.path, 'utf8'); } catch (error) {
      this.log.warn('could not read the manifest after the control update; the daemon keeps running on the one it loaded', { manifest: this.manifest.path, error: errorText(error) });
      return { ok: false, result: 'the control update ran, and the manifest could not be read after it' };
    }
    const digest = manifestDigest(text);
    if (this.loaded === undefined) { this.loaded = digest; return { ok: true, result: 'updated; the manifest is unchanged' }; }
    if (digest === this.loaded) return { ok: true, result: 'updated; the manifest is unchanged' };
    try {
      parseManifest(text, this.manifest.path);
    } catch (error) {
      const problems = error instanceof ManifestError ? error.problems.join('; ') : errorText(error);
      this.log.error('the manifest changed but does not validate; the daemon keeps running on the one it loaded and restarts once a valid one lands', { manifest: this.manifest.path, error: problems });
      return { ok: false, result: 'updated, but the changed manifest does not validate; the daemon keeps running on the one it loaded' };
    }
    this.restarting = true;
    this.log.info('the manifest changed; the daemon restarts to load it, and running jobs are picked up again', { manifest: this.manifest.path });
    this.restart();
    return { ok: true, result: 'updated; the manifest changed, so the daemon restarts to load it' };
  }
}
