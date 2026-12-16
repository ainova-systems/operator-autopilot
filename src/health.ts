import { statfs } from 'node:fs/promises';
import type { JsonObject } from './contract.ts';
import type { Logger } from './log.ts';

/**
 * Each host's own health, for the primary to judge: one record per host. It is kept for a month, so
 * a host that went quiet still shows when it was last heard from.
 */
export const HOST_HEALTH_COLLECTION = 'host-health';
export const HEALTH_TTL_MS = 30 * 86_400_000;
/** How often a daemon records its host's health, and how often the primary judges the records. */
export const HEALTH_RECORD_MS = 5 * 60_000;
export const HEALTH_SWEEP_MS = 5 * 60_000;
/** A host whose record the primary has not seen change for this long has stopped reporting. */
export const HOST_SILENT_MS = 15 * 60_000;
/** A disk with less than this share free is reported. */
export const DISK_LOW_SHARE = 0.1;
/** Errors are reported once they come in this many separate five-minute spans of the last hour: a brief outage fills one or two. */
export const ERROR_SPANS_REPORTED = 3;
/** Daemon starts within an hour that make a restart loop. */
export const RESTARTS_REPORTED = 3;
const ERROR_SPAN_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;
const DISK_READ_MS = 10_000;
const RECENT_ERRORS = 3;
const ERROR_TEXT_LIMIT = 300;
const ERRORS_KEPT = 200;

export interface HostHealth {
  schema: 1;
  host: string;
  /** When the host wrote this record, by its own clock. */
  at: string;
  /** When the daemon that wrote it started. */
  startedAt: string;
  version: string;
  /** Why the daemon is paused, while it is. */
  paused?: string;
  /** The free space of the disk that holds the project, or why it could not be read. */
  disk: { freeBytes: number; totalBytes: number } | { error: string };
  errors: { lastHour: number; spans: number; recent: string[] };
}

/** Whether a stored value is a health record this runtime can read; another version's or another writer's is skipped. */
export function isHealthRecord(value: unknown): value is HostHealth {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const disk = record['disk'] as Record<string, unknown> | undefined;
  const errors = record['errors'] as Record<string, unknown> | undefined;
  return record['schema'] === 1
    && ['host', 'at', 'startedAt', 'version'].every((key) => typeof record[key] === 'string')
    && typeof disk === 'object' && disk !== null
    && (typeof disk['error'] === 'string' || (typeof disk['freeBytes'] === 'number' && typeof disk['totalBytes'] === 'number'))
    && typeof errors === 'object' && errors !== null
    && typeof errors['lastHour'] === 'number' && typeof errors['spans'] === 'number' && Array.isArray(errors['recent']);
}

/**
 * Error text as it may leave the host: credentials a message could carry - an authorization header,
 * a URL's user part, a `...key=value` pair - are replaced. The rest stays, because it is what says what failed.
 */
export function scrub(text: string): string {
  return text
    .replace(/\b(Bearer|Basic|Token)\s+[^\s,;)"']+/gi, '$1 [redacted]')
    .replace(/:\/\/[^/\s@]+@/g, '://[redacted]@')
    .replace(/\b(\w*(?:key|token|secret|password)\w*)=[^\s&,;"']+/gi, '$1=[redacted]');
}

/** The errors a daemon logged, so its health record can say how many came in the last hour and how spread out. */
export class ErrorTally {
  private readonly entries: { at: number; text: string }[] = [];

  record(text: string, at = Date.now()): void {
    const clean = scrub(text);
    this.entries.push({ at, text: clean.length > ERROR_TEXT_LIMIT ? `${clean.slice(0, ERROR_TEXT_LIMIT - 1)}…` : clean });
    if (this.entries.length > ERRORS_KEPT) this.entries.splice(0, this.entries.length - ERRORS_KEPT);
  }

  lastHour(now: number): HostHealth['errors'] {
    const within = this.entries.filter((entry) => now - entry.at < HOUR_MS).sort((a, b) => a.at - b.at);
    return { lastHour: within.length, spans: new Set(within.map((entry) => Math.floor(entry.at / ERROR_SPAN_MS))).size, recent: within.slice(-RECENT_ERRORS).map((entry) => entry.text) };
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

/**
 * Reads a disk's free space without ever holding the daemon: a read that does not answer within ten
 * seconds - a hung network mount - fails, and no second read starts while it is still outstanding.
 */
export class DiskReader {
  private pending = false;

  async read(path: string, timeoutMs = DISK_READ_MS): Promise<{ freeBytes: number; totalBytes: number }> {
    if (this.pending) throw new Error('the previous read of the disk has not answered yet');
    this.pending = true;
    const reading = statfs(path).finally(() => { this.pending = false; });
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`reading the disk did not answer within ${timeoutMs / 1000} s`)), timeoutMs); });
    try {
      const stats = await Promise.race([reading, late]);
      return { freeBytes: stats.bavail * stats.bsize, totalBytes: stats.blocks * stats.bsize };
    } finally {
      clearTimeout(timer);
      reading.catch(() => undefined);
    }
  }
}

/** One host's health as its daemon last recorded it; a record not renewed for a while is marked as such. */
export function healthLine(h: HostHealth, now = Date.now()): string {
  const age = now - Date.parse(h.at);
  const disk = 'error' in h.disk ? `disk unreadable (${h.disk.error})` : h.disk.totalBytes > 0 ? `disk ${Math.round(100 * (1 - h.disk.freeBytes / h.disk.totalBytes))}% used` : 'disk unknown';
  const head = age >= HOST_SILENT_MS ? `${h.host} health: NOT HEARD FROM since ${h.at}` : `${h.host} health (recorded ${h.at})`;
  return `${head}: operator ${h.version}, started ${h.startedAt}${h.paused ? `, paused: ${h.paused}` : ''}, ${disk}, ${h.errors.lastHour} error(s) in the last hour${h.errors.recent.length > 0 ? `\n  last error: ${h.errors.recent.at(-1)}` : ''}`;
}

export type HealthEventName = 'host-silent' | 'disk-low' | 'disk-unreadable' | 'errors' | 'restarts';
export interface HealthEvent { name: HealthEventName; id: string; subject: string; detail: JsonObject }

interface Seen {
  at: string;
  /** When the primary saw this record first, by its own clock. */
  seenAt: number;
  starts: { startedAt: string; seenAt: number }[];
  /** Since when each condition has held, for the id of its one event. */
  episodes: Map<HealthEventName, string>;
}

/**
 * The primary's judgement of the hosts' health records, kept between sweeps. Every age is measured on
 * the primary's own clock - since it saw a host's record change - so a host whose clock runs off is
 * never taken for silent. Each condition is one event per episode: raised when it starts to hold, and
 * again only after it stopped holding and came back. A primary that could not judge for a while - its
 * own daemon down, the state backend out - starts every host afresh, because their records could not
 * be written either; so does a primary that just started.
 */
export class HealthWatch {
  private readonly seen = new Map<string, Seen>();
  private lastJudged: number | undefined;

  judge(records: readonly unknown[], hosts: readonly string[], now: Date): HealthEvent[] {
    const time = now.getTime();
    const gap = this.lastJudged !== undefined && time - this.lastJudged > 2 * HEALTH_SWEEP_MS;
    this.lastJudged = time;
    const events: HealthEvent[] = [];
    for (const record of records) {
      if (!isHealthRecord(record) || !hosts.includes(record.host)) continue;
      let seen = this.seen.get(record.host);
      if (seen === undefined) {
        seen = { at: record.at, seenAt: time, starts: [], episodes: new Map() };
        this.seen.set(record.host, seen);
      } else if (seen.at !== record.at || gap) {
        seen.at = record.at;
        seen.seenAt = time;
      }
      const subject = `host-${record.host}`;
      if (time - seen.seenAt >= HOST_SILENT_MS) {
        events.push({ name: 'host-silent', id: `host-silent:${record.host}:${record.at}`, subject, detail: { host: record.host, lastHeard: record.at, unchangedSince: new Date(seen.seenAt).toISOString(), version: record.version } });
        continue;
      }
      if (!seen.starts.some((start) => start.startedAt === record.startedAt)) seen.starts.push({ startedAt: record.startedAt, seenAt: time });
      seen.starts = seen.starts.filter((start) => time - start.seenAt < HOUR_MS);
      const { disk, errors } = record;
      const conditions: [HealthEventName, boolean, JsonObject][] = [
        ['disk-unreadable', 'error' in disk, 'error' in disk ? { error: disk.error } : {}],
        ['disk-low', 'freeBytes' in disk && disk.totalBytes > 0 && disk.freeBytes / disk.totalBytes < DISK_LOW_SHARE, 'freeBytes' in disk ? { freeBytes: disk.freeBytes, totalBytes: disk.totalBytes } : {}],
        ['errors', errors.spans >= ERROR_SPANS_REPORTED, { lastHour: errors.lastHour, spans: errors.spans, recent: errors.recent }],
        ['restarts', seen.starts.length >= RESTARTS_REPORTED, { starts: seen.starts.map((start) => start.startedAt) }],
      ];
      for (const [name, holds, detail] of conditions) {
        if (!holds) { seen.episodes.delete(name); continue; }
        const since = seen.episodes.get(name) ?? now.toISOString();
        seen.episodes.set(name, since);
        events.push({ name, id: `${name}:${record.host}:${since}`, subject, detail: { host: record.host, version: record.version, ...detail } });
      }
    }
    return events;
  }
}
