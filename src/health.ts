import { statfs } from 'node:fs/promises';
import type { JsonObject } from './contract.ts';
import type { Logger } from './log.ts';
import type { DocStore } from './state/types.ts';

/**
 * Each host's own health, for the primary to judge: one record per host. It is kept for a month, so
 * a host that went quiet still shows when it was last heard from.
 */
export const HOST_HEALTH_COLLECTION = 'host-health';
/** The conditions the primary found holding, one per host and condition, so a restarted primary raises none of them again. */
export const HEALTH_EPISODES_COLLECTION = 'host-health-episodes';
export const HEALTH_TTL_MS = 30 * 86_400_000;
/** How often a daemon records its host's health, and how often the primary judges the records. */
export const HEALTH_RECORD_MS = 5 * 60_000;
export const HEALTH_SWEEP_MS = 5 * 60_000;
/** A host whose record the primary has not seen change for this long has stopped reporting. */
export const HOST_SILENT_MS = 15 * 60_000;
/** A disk with less than this share free is low, and stays low until it has `DISK_RECOVERED_SHARE` free again. */
export const DISK_LOW_SHARE = 0.1;
export const DISK_RECOVERED_SHARE = 0.12;
/** Errors are reported once they come in this many separate five-minute spans of the last hour: a brief outage fills one or two. */
export const ERROR_SPANS_REPORTED = 3;
/** Daemon starts within an hour that make a restart loop. */
export const RESTARTS_REPORTED = 3;
const ERROR_SPAN_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;
const DISK_READ_MS = 10_000;
const RECENT_ERRORS = 3;
const ERROR_TEXT_LIMIT = 300;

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

const SECRET_NAME = String.raw`[\w-]*(?:key|token|secret|passw(?:or)?d|signature|credential)[\w-]*`;

/**
 * Error text as it may leave the host, at most 300 characters: what a message could carry of a
 * credential - an authorization scheme's value, a URL's user part, the value of a name that reads as
 * a key, token, secret, password, signature or credential, in `name=value`, `name: value`, JSON or
 * `--name value` form - is replaced. The rest stays, because it is what says what failed.
 */
export function scrub(text: string): string {
  const clean = text
    .replace(/\b(Bearer|Basic)\s+[^\s,;)"']+/gi, '$1 [redacted]')
    .replace(/:\/\/[^/\s@]+@/g, '://[redacted]@')
    .replace(new RegExp(String.raw`("?${SECRET_NAME}"?\s*[:=]\s*"?)(?!\[redacted\])(?!Bearer\b|Basic\b)([^\s&,;"')]+)`, 'gi'), '$1[redacted]')
    .replace(new RegExp(String.raw`(--${SECRET_NAME}\s+)(?!\[redacted\])(\S+)`, 'gi'), '$1[redacted]');
  return clean.length > ERROR_TEXT_LIMIT ? `${clean.slice(0, ERROR_TEXT_LIMIT - 1)}…` : clean;
}

/**
 * The errors a daemon logged in the last hour: how many, in how many separate five-minute spans, and
 * the newest three, scrubbed. Counts are kept per span, so a flood never pushes older spans out.
 */
export class ErrorTally {
  private readonly perSpan = new Map<number, number>();
  private recent: { at: number; text: string }[] = [];

  record(text: string, at = Date.now()): void {
    const span = Math.floor(at / ERROR_SPAN_MS);
    this.perSpan.set(span, (this.perSpan.get(span) ?? 0) + 1);
    for (const old of this.perSpan.keys()) if (old < span - HOUR_MS / ERROR_SPAN_MS - 1) this.perSpan.delete(old);
    this.recent = [...this.recent, { at, text: scrub(text) }].sort((a, b) => a.at - b.at).slice(-RECENT_ERRORS);
  }

  lastHour(now: number): HostHealth['errors'] {
    const within = [...this.perSpan].filter(([span]) => (span + 1) * ERROR_SPAN_MS > now - HOUR_MS && span * ERROR_SPAN_MS <= now);
    return {
      lastHour: within.reduce((sum, [, count]) => sum + count, 0),
      spans: within.length,
      recent: this.recent.filter((entry) => now - entry.at < HOUR_MS && entry.at <= now).map((entry) => entry.text),
    };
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

type Statfs = (path: string) => Promise<{ bavail: number; bsize: number; blocks: number }>;

/**
 * Reads a disk's free space without ever holding the daemon for long: a read that does not answer
 * within ten seconds - a hung network mount - fails, and while it is still outstanding every next
 * read fails at once instead of starting another.
 */
export class DiskReader {
  private pending = false;
  private readonly statfsImpl: Statfs;

  constructor(statfsImpl: Statfs = statfs) {
    this.statfsImpl = statfsImpl;
  }

  async read(path: string, timeoutMs = DISK_READ_MS): Promise<{ freeBytes: number; totalBytes: number }> {
    if (this.pending) throw new Error('the previous read of the disk has not answered yet');
    this.pending = true;
    const reading = this.statfsImpl(path).finally(() => { this.pending = false; });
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

export type HealthEventName = 'host-silent' | 'disk-low' | 'disk-unreadable' | 'errors' | 'restarts';
export interface HealthEvent { name: HealthEventName; id: string; subject: string; detail: JsonObject }
export interface HealthEpisode { host: string; name: HealthEventName; since: string }

/** A host's health as its daemon last recorded it, with the conditions the primary found holding there. */
export function healthLine(h: HostHealth, episodes: readonly HealthEpisode[] = []): string {
  const disk = 'error' in h.disk ? `disk unreadable (${h.disk.error})` : h.disk.totalBytes > 0 ? `disk ${Math.round(100 * (1 - h.disk.freeBytes / h.disk.totalBytes))}% used` : 'disk unknown';
  const open = episodes.filter((episode) => episode.host === h.host);
  const silent = open.some((episode) => episode.name === 'host-silent');
  return [
    `${h.host} health (recorded ${h.at}${silent ? ', SILENT since then by the primary\'s judgement' : ''}): operator ${h.version}, started ${h.startedAt}${h.paused ? `, paused: ${h.paused}` : ''}, ${disk}, ${h.errors.lastHour} error(s) in the last hour`,
    ...open.filter((episode) => episode.name !== 'host-silent').map((episode) => `  ${episode.name} since ${episode.since}`),
    ...(h.errors.recent.length > 0 ? [`  last error: ${h.errors.recent.at(-1)}`] : []),
  ].join('\n');
}

interface Seen {
  at: string;
  /** When the primary saw this record first, by its own clock. */
  seenAt: number;
  /** Whether the primary has seen the host write since it began watching: only such a record is judged on its content. */
  written: boolean;
  /** Errors are not judged before this: they may be what an outage or the host's own silence left behind. */
  errorsFrom: number;
  starts: { startedAt: string; seenAt: number }[];
}

const episodeKey = (name: HealthEventName, host: string): string => `${name}.${host}`;

/**
 * The primary's judgement of the hosts' health records. Every age is measured on the primary's own
 * clock - since it saw a host's record change - so a host whose clock runs off is never taken for
 * silent. A primary that just started, or could not judge for a while - its own daemon down, the
 * state backend out - starts every host afresh, because their records could not be written either:
 * the full silence limit again, no judgement of a record's content before the host writes anew, and
 * no judgement of its errors for an hour. Each condition is one event per episode, and the episodes
 * live in the state, so a restarted primary raises none of them again; an episode ends only when the
 * host, writing again, shows the condition gone.
 */
export class HealthWatch {
  private readonly seen = new Map<string, Seen>();
  private readonly unreadable = new Set<string>();
  private lastJudged: number | undefined;
  private readonly docs: DocStore;
  private readonly log: Logger | undefined;

  constructor(docs: DocStore, log?: Logger) {
    this.docs = docs;
    this.log = log;
  }

  async judge(records: readonly { key: string; value: unknown }[], hosts: readonly string[], now: Date): Promise<HealthEvent[]> {
    const time = now.getTime();
    const afresh = this.lastJudged === undefined || time - this.lastJudged > 2 * HEALTH_SWEEP_MS;
    this.lastJudged = time;
    const episodes = new Map((await this.docs.list<HealthEpisode>(HEALTH_EPISODES_COLLECTION)).map((item) => [item.key, item.value]));
    const events: HealthEvent[] = [];
    for (const { key, value: record } of records) {
      if (!isHealthRecord(record)) {
        if (!this.unreadable.has(key)) this.log?.warn('a host\'s health record is not one this runtime reads; that host is not judged', { record: key });
        this.unreadable.add(key);
        continue;
      }
      this.unreadable.delete(key);
      if (!hosts.includes(record.host)) continue;
      const host = record.host;
      let seen = this.seen.get(host);
      if (seen === undefined || afresh) {
        seen = { at: record.at, seenAt: time, written: false, errorsFrom: time + HOUR_MS, starts: seen?.starts ?? [] };
        this.seen.set(host, seen);
      } else if (seen.at !== record.at) {
        seen.at = record.at;
        seen.seenAt = time;
        seen.written = true;
      }
      const subject = `host-${host}`;
      const raise = async (name: HealthEventName, detail: JsonObject, since: string): Promise<void> => {
        const opened = await this.open(episodes, name, host, since);
        events.push({ name, id: `${name}:${host}:${opened}`, subject, detail: { host, version: record.version, ...detail } });
      };
      if (time - seen.seenAt >= HOST_SILENT_MS) {
        seen.errorsFrom = time + HOUR_MS;
        await raise('host-silent', { lastHeard: record.at, unchangedSince: new Date(seen.seenAt).toISOString() }, record.at);
        continue;
      }
      if (!seen.written) continue;
      await this.close(episodes, 'host-silent', host);
      if (!seen.starts.some((start) => start.startedAt === record.startedAt)) seen.starts.push({ startedAt: record.startedAt, seenAt: time });
      seen.starts = seen.starts.filter((start) => time - start.seenAt < HOUR_MS);
      const { disk, errors } = record;
      const share = 'freeBytes' in disk && disk.totalBytes > 0 ? disk.freeBytes / disk.totalBytes : undefined;
      const wasLow = episodes.has(episodeKey('disk-low', host));
      const conditions: [HealthEventName, boolean | undefined, JsonObject][] = [
        ['disk-unreadable', 'error' in disk, 'error' in disk ? { error: disk.error } : {}],
        ['disk-low', share !== undefined && share < (wasLow ? DISK_RECOVERED_SHARE : DISK_LOW_SHARE), 'freeBytes' in disk ? { freeBytes: disk.freeBytes, totalBytes: disk.totalBytes } : {}],
        // Undefined while errors are not judged: the episode, if any, stays as it is.
        ['errors', time < seen.errorsFrom ? undefined : errors.spans >= ERROR_SPANS_REPORTED, { lastHour: errors.lastHour, spans: errors.spans, recent: errors.recent }],
        ['restarts', seen.starts.length >= RESTARTS_REPORTED, { starts: seen.starts.map((start) => start.startedAt) }],
      ];
      for (const [name, holds, detail] of conditions) {
        if (holds === true) await raise(name, detail, now.toISOString());
        else if (holds === false) await this.close(episodes, name, host);
      }
    }
    return events;
  }

  /** The episode of a condition: the one already open, or a new one from `since`. Answers when it began. */
  private async open(episodes: Map<string, HealthEpisode>, name: HealthEventName, host: string, since: string): Promise<string> {
    const key = episodeKey(name, host);
    const known = episodes.get(key);
    if (known) return known.since;
    const episode: HealthEpisode = { host, name, since };
    if ((await this.docs.create(HEALTH_EPISODES_COLLECTION, key, episode, HEALTH_TTL_MS)) === 'exists') {
      const stored = (await this.docs.get<HealthEpisode>(HEALTH_EPISODES_COLLECTION, key))?.value;
      if (stored) { episodes.set(key, stored); return stored.since; }
    }
    episodes.set(key, episode);
    return since;
  }

  private async close(episodes: Map<string, HealthEpisode>, name: HealthEventName, host: string): Promise<void> {
    const key = episodeKey(name, host);
    if (!episodes.has(key)) return;
    await this.docs.delete(HEALTH_EPISODES_COLLECTION, key);
    episodes.delete(key);
  }
}
