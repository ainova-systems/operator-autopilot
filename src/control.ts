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

/** What went wrong, the same text for the same failure whatever the command printed; undefined when it succeeded. */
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
 * that validates asks the daemon to restart; one that does not is reported once and kept out.
 */
export class ControlUpdater {
  private readonly manifest: Manifest;
  private readonly log: Logger;
  private readonly restart: () => void;
  private readonly run: RunShell;
  private running: Promise<void> | undefined;
  private lastStart = Number.NEGATIVE_INFINITY;
  /** The failure last reported as an error, so the same one repeated is a warning. */
  private failure: string | undefined;
  /** The digest of a changed manifest that did not validate: it is not reported or loaded again. */
  private rejected: string | undefined;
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
    this.running = this.update().catch((error: unknown) => {
      this.log.error('the control update could not be judged; it runs again at its next interval', { error: errorText(error) });
    }).finally(() => { this.running = undefined; });
  }

  /** Settles once no update runs. */
  async idle(): Promise<void> {
    await this.running;
  }

  private async update(): Promise<void> {
    const control = this.manifest.control;
    if (!control) return;
    await mkdir(this.manifest.runtime.stateDir, { recursive: true });
    const outcome = await this.run(control.update, this.manifest.root, control.timeoutMs, join(this.manifest.runtime.stateDir, 'control-update.log'));
    const failed = failureOf(outcome, control.timeoutMs);
    if (failed !== undefined) {
      const fields = { command: control.update, error: failed, output: tail(outcome.output) };
      if (failed !== this.failure) this.log.error('the control update failed; the daemon keeps running on the manifest it loaded', fields);
      else this.log.warn('the control update failed again the same way', fields);
      this.failure = failed;
      return;
    }
    if (this.failure !== undefined) {
      this.log.info('the control update succeeds again', { command: control.update });
      this.failure = undefined;
    }
    let text: string;
    try { text = await readFile(this.manifest.path, 'utf8'); } catch (error) {
      this.log.warn('could not read the manifest after the control update; the daemon keeps running on the one it loaded', { manifest: this.manifest.path, error: errorText(error) });
      return;
    }
    const digest = manifestDigest(text);
    if (this.loaded === undefined) { this.loaded = digest; return; }
    if (digest === this.loaded || digest === this.rejected) return;
    try {
      parseManifest(text, this.manifest.path);
    } catch (error) {
      const problems = error instanceof ManifestError ? error.problems.join('; ') : errorText(error);
      this.log.error('the manifest changed but does not validate; the daemon keeps running on the one it loaded and restarts once a valid one lands', { manifest: this.manifest.path, error: problems });
      this.rejected = digest;
      return;
    }
    this.restarting = true;
    this.log.info('the manifest changed; the daemon restarts to load it, and running jobs are picked up again', { manifest: this.manifest.path });
    this.restart();
  }
}
