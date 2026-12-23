import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Provider } from './provider-quota.ts';

/** What the job wrapper needs to execute one run; written by the daemon, read by `job-exec`. */
export interface LaunchSpec {
  jobId: string;
  attempt: number;
  title: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  envFile?: string;
  envKeys?: string[];
  timeoutMs: number;
  provider?: Provider;
  /** Only attended sessions without a nonrenewable limit pool may suspend active time. */
  suspendQuotaTimeout?: boolean;
  /**
   * An interactive run: the command owns the terminal, and the wrapper ends it `graceMs` after
   * a result file appears at `resultPath`.
   */
  /** `retain`: after the result the session stays open, with no limit, until the runtime ends it. */
  attended?: { resultPath: string; graceMs: number; keepMs?: number; retain?: boolean };
  /** The run's herdr tab outlives it: a per-subject tab the next run of the operation reuses. */
  retainedTab?: boolean;
  /** A claude session the wrapper resumes when claude has it, and starts under its id otherwise. */
  claudeSession?: { id: string; resume: boolean; resumeArgv: string[]; freshArgv: string[] };
  /**
   * A Codex run that resumes its per-subject thread (`argv`): when Codex says another process still
   * writes the thread, the wrapper waits `retryDelaysMs` and resumes again, then starts `freshArgv`.
   */
  codexThread?: { id: string; freshArgv: string[]; retryDelaysMs?: number[] };
  /** The host the daemon goes by, recorded by the wrapper: a pane does not inherit the daemon's environment. */
  host?: string;
}

export interface WrapperInfo { pid: number; host: string; startedAt: string; identity?: ProcessIdentity }
/** `group: false` when the command shares the wrapper's process group, as an attended session does. */
export interface CommandInfo { pid: number; group?: boolean; identity?: ProcessIdentity }
/**
 * `closedAfterResult`: the wrapper ended an attended session because its result file was written.
 * `released`: the result was handed over while the session stays open for a person (`keepTab`).
 */
export interface ExitInfo { exitCode: number | null; signal: string | null; timedOut: boolean; finishedAt: string; error?: string; closedAfterResult?: boolean; released?: boolean }

export const RUN_FILES = {
  launch: 'launch.json',
  input: 'input.json',
  result: 'result.json',
  wrapper: 'wrapper.json',
  command: 'command.json',
  heartbeat: 'heartbeat',
  exit: 'exit.json',
  output: 'output.log',
  quota: 'quota.json',
  quotaResume: 'quota-resume.json',
} as const;

export function runPath(runDir: string, file: keyof typeof RUN_FILES): string {
  return join(runDir, RUN_FILES[file]);
}

/** Writes JSON through a temporary file and a rename; `mode` 0o600 keeps a file holding a token private. */
export async function writeJsonAtomic(path: string, value: unknown, mode?: number): Promise<void> {
  const temp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, mode === undefined ? undefined : { mode });
  await rename(temp, path);
}

export async function readJsonFile<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function ageMs(path: string): Promise<number | undefined> {
  try {
    return Date.now() - (await stat(path)).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * A process as the kernel knows it: this boot's id and its start time, which a reused pid does not share.
 * On Linux the start time is in clock ticks since boot; on macOS it is in seconds since the epoch.
 */
export interface ProcessIdentity { boot: string; ticks: number }

/**
 * The identity of a live process, or undefined where the system does not answer: /proc on Linux, the
 * kernel's boot time and `ps` on macOS. Synchronous on purpose: read in the same tick as `spawn`, the
 * child cannot have been reaped, so its pid is still its own.
 */
export function processIdentity(pid: number): ProcessIdentity | undefined {
  if (process.platform === 'darwin') return darwinIdentity(pid);
  let boot: string;
  let stat: string;
  try {
    boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return undefined;
  }
  if (!boot) return undefined;
  // Field 22, the start time, counted after the parenthesised command name.
  const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
  return Number.isInteger(ticks) ? { boot, ticks } : undefined;
}

let darwinBoot: string | undefined;

/** macOS has no /proc: the boot time from sysctl stands for the boot id, and `ps` gives the start time. */
function darwinIdentity(pid: number): ProcessIdentity | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    if (darwinBoot === undefined) {
      // "{ sec = 1766480000, usec = 123456 } Tue Dec 23 ..."
      const match = /sec = (\d+), usec = (\d+)/.exec(execFileSync('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8', timeout: 5_000 }));
      if (!match) return undefined;
      darwinBoot = `${match[1]}.${match[2]}`;
    }
    // "Tue Dec 23 10:00:00 2026", in the C locale and UTC so the reading does not depend on the host's settings.
    const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }).trim();
    const seconds = Date.parse(`${started} GMT`) / 1000;
    return Number.isInteger(seconds) ? { boot: darwinBoot, ticks: seconds } : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `pid` is still the process recorded with `identity`; false when either cannot be read. */
export async function sameProcess(pid: number, identity: ProcessIdentity | undefined): Promise<boolean> {
  if (!identity) return false;
  const now = processIdentity(pid);
  return now !== undefined && now.boot === identity.boot && now.ticks === identity.ticks;
}
