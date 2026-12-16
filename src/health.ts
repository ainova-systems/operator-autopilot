import { readFileSync, statfsSync } from 'node:fs';
import type { JsonObject } from './contract.ts';
import type { Logger } from './log.ts';

/**
 * Each host's own health, for the primary to judge: one record per host. It is kept for a month, so
 * a host that went quiet still shows when it was last heard from.
 */
export const HOST_HEALTH_COLLECTION = 'host-health';
export const HEALTH_TTL_MS = 30 * 86_400_000;
/** How often a daemon records its host's health. */
export const HEALTH_RECORD_MS = 5 * 60_000;
/** A host whose record is older than this has stopped: its daemon is not running, or cannot reach the state backend. */
export const HOST_SILENT_MS = 15 * 60_000;
/** A disk with less than this share free is reported. */
export const DISK_LOW_SHARE = 0.1;
/** Errors a daemon logged within the last hour before they are reported. */
export const ERRORS_REPORTED = 3;
const ERROR_WINDOW_MS = 3_600_000;
const RECENT_ERRORS = 3;
const ERROR_TEXT_LIMIT = 300;
const ERRORS_KEPT = 100;

export const RUNTIME_VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

export interface HostHealth {
  host: string;
  at: string;
  version: string;
  /** Why the daemon is paused, while it is. */
  paused?: string;
  disk: { path: string; freeBytes: number; totalBytes: number };
  errors: { lastHour: number; recent: string[] };
}

/** The errors a daemon logged, newest last, so its health record can say how many came in the last hour. */
export class ErrorTally {
  private readonly entries: { at: number; text: string }[] = [];

  record(text: string, at = Date.now()): void {
    this.entries.push({ at, text: text.length > ERROR_TEXT_LIMIT ? `${text.slice(0, ERROR_TEXT_LIMIT - 1)}…` : text });
    if (this.entries.length > ERRORS_KEPT) this.entries.splice(0, this.entries.length - ERRORS_KEPT);
  }

  lastHour(now: number): HostHealth['errors'] {
    const within = this.entries.filter((entry) => now - entry.at < ERROR_WINDOW_MS);
    return { lastHour: within.length, recent: within.slice(-RECENT_ERRORS).map((entry) => entry.text) };
  }
}

/** A logger that also counts every error it logs, its children's included. */
export function countingErrors(log: Logger, tally: ErrorTally): Logger {
  return {
    debug: (message, fields) => log.debug(message, fields),
    info: (message, fields) => log.info(message, fields),
    warn: (message, fields) => log.warn(message, fields),
    error: (message, fields) => {
      const error = fields?.['error'];
      tally.record(error === undefined || error === null ? message : `${message}: ${String(error)}`);
      log.error(message, fields);
    },
    child: (fields) => countingErrors(log.child(fields), tally),
  };
}

/** Free and total space of the filesystem that holds `path`, as an unprivileged process may use it. */
export function diskUsage(path: string): HostHealth['disk'] {
  const stats = statfsSync(path);
  return { path, freeBytes: stats.bavail * stats.bsize, totalBytes: stats.blocks * stats.bsize };
}

export interface HealthEvent { name: 'host-silent' | 'disk-low' | 'errors'; id: string; subject: string; detail: JsonObject }

/**
 * What the primary reports to the monitor about the hosts the manifest names: a host not heard from
 * for `HOST_SILENT_MS`, once per silence; a disk below `DISK_LOW_SHARE` free, and `ERRORS_REPORTED`
 * errors within an hour, each once a day per host. A host that never recorded its health - one still
 * on a runtime from before health records - is not judged, and neither is one the manifest no longer names.
 */
export function healthEvents(records: readonly HostHealth[], hosts: readonly string[], now: Date): HealthEvent[] {
  const day = now.toISOString().slice(0, 10);
  const events: HealthEvent[] = [];
  for (const record of records) {
    if (!hosts.includes(record.host)) continue;
    const subject = `host-${record.host}`;
    if (now.getTime() - Date.parse(record.at) >= HOST_SILENT_MS) {
      events.push({ name: 'host-silent', id: `host-silent:${record.host}:${record.at}`, subject, detail: { host: record.host, lastHeard: record.at, version: record.version } });
      continue;
    }
    const { disk, errors } = record;
    if (disk.totalBytes > 0 && disk.freeBytes / disk.totalBytes < DISK_LOW_SHARE) {
      events.push({ name: 'disk-low', id: `disk-low:${record.host}:${day}`, subject, detail: { host: record.host, path: disk.path, freeBytes: disk.freeBytes, totalBytes: disk.totalBytes } });
    }
    if (errors.lastHour >= ERRORS_REPORTED) {
      events.push({ name: 'errors', id: `errors:${record.host}:${day}`, subject, detail: { host: record.host, lastHour: errors.lastHour, recent: errors.recent } });
    }
  }
  return events;
}
