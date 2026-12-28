import { existsSync } from 'node:fs';
import { inside, real } from './activity.ts';
import { stableId, type JobRecord } from './jobs.ts';
import { OperatorError } from './errors.ts';
import { HerdrRefusal, type Herdr, type HerdrPane } from './herdr.ts';
import { errorText, type Logger } from './log.ts';
import { declaredHosts, isLocal, namesHosts, type Manifest, type WorkspaceMember } from './manifest.ts';
import { ROOT_SESSIONS_COLLECTION } from './root.ts';
import type { DocStore } from './state/types.ts';
import { SUBJECT_TABS_COLLECTION, TABS_COLLECTION } from './subject-tabs.ts';
import { checkedOutBranch } from './worktrees.ts';

/**
 * Session events (docs/events.md): something that happened to a git branch, typed as one line into the
 * agent session a person has open in the manual slot (`events: session`) that has the branch checked
 * out. A result returns them; each is delivered at most once, and one that meets no session is over:
 * nothing keeps it for a session opened later, and nobody is told.
 */
export const SESSION_EVENTS_COLLECTION = 'session-events';

const HOUR_MS = 3_600_000;
/** Every limit docs/events.md names. Texts are counted in characters. */
export const EVENT_LIMITS = { perResult: 100, id: 200, branch: 255, kind: 40, link: 2000 } as const;
/** An event that happened longer ago than this when it is first seen is ignored. */
export const EVENT_AGE_MS = 24 * HOUR_MS;
/** How long after it was stored an event may still wait for its session, or for a terminal that does not answer. */
export const EVENT_WAIT_MS = 24 * HOUR_MS;
/** How far ahead of this host's clock an event's time may lie. */
const CLOCK_SKEW_MS = HOUR_MS;
/**
 * How long after an event happened its record is kept: past the last moment it may be stored plus the
 * longest it may wait. By then its id is ignored for its age, so it needs no record any more.
 */
const EVENT_RECORD_MS = EVENT_AGE_MS + EVENT_WAIT_MS + CLOCK_SKEW_MS;

export interface EventRequest { id: string; branch: string; kind: string; link: string; at: string }

/** The session an event goes to, once its host found one: a session opened later never takes its place. */
export interface EventBinding { host: string; pool: string; member: string; pane: string; session?: string }

/** Collection `session-events`, key `eventKey(id)`: written create-only, so one id is one event. */
export interface EventRecord extends EventRequest {
  createdAt: string;
  /** The event's place in the list that brought it. */
  order: number;
  /** The job whose result carried it. */
  by: string;
  state: 'open' | 'delivered' | 'ended';
  /** The hosts that looked and had no session for it; the event ends once every host that could have one did. */
  passed: string[];
  bound?: EventBinding;
  deliveredAt?: string;
  /** Why it ended without being delivered. */
  reason?: string;
  updatedAt: string;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Whitespace, and characters that show as nothing: controls, format and unassigned ones. */
const UNSEEN = /[\s\p{C}]/u;
const KIND = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/** With its zone: a time without one is another moment on every host. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

export function eventKey(id: string): string {
  return stableId('e', id);
}

/**
 * The line typed into a session. Should the session close just before it arrives, a shell reads the line:
 * the marker and the kind are plain words there, and the single quotes keep it from running anything in a
 * branch or a link, whose rules allow no single quote.
 */
export function eventLine(event: Pick<EventRequest, 'kind' | 'branch' | 'link'>): string {
  return '[operator event] ' + event.kind + " '" + event.branch + "' '" + event.link + "'";
}

function isWebLink(value: string): boolean {
  if (!/^https?:\/\//i.test(value)) return false;
  try { return new URL(value).hostname !== ''; } catch { return false; }
}

/**
 * Reads a result's `events`: the events that keep the rules, and why each other one was dropped. A
 * reason names the event's place and the rule it broke, never its values.
 */
export function parseEvents(raw: unknown, now = new Date()): { events: EventRequest[]; dropped: string[] } {
  if (raw === undefined || raw === null) return { events: [], dropped: [] };
  if (!Array.isArray(raw)) return { events: [], dropped: ['events: expected an array'] };
  const events: EventRequest[] = [];
  const dropped: string[] = [];
  raw.slice(0, EVENT_LIMITS.perResult).forEach((item: unknown, index: number) => {
    const path = 'events[' + index + ']';
    if (!isObject(item)) { dropped.push(path + ': expected {id, branch, kind, link, at}'); return; }
    const { id, branch, kind, link, at } = item;
    if (typeof id !== 'string' || id.trim() === '' || id.length > EVENT_LIMITS.id || /\p{Cc}/u.test(id)) dropped.push(path + '.id: expected 1 to ' + EVENT_LIMITS.id + ' characters without control characters');
    else if (typeof branch !== 'string' || branch === '' || branch.length > EVENT_LIMITS.branch || UNSEEN.test(branch) || branch.includes("'")) dropped.push(path + '.branch: expected a branch name of 1 to ' + EVENT_LIMITS.branch + ' characters without whitespace or a single quote');
    else if (typeof kind !== 'string' || kind.length > EVENT_LIMITS.kind || !KIND.test(kind)) dropped.push(path + '.kind: expected a lower-case word with dashes, at most ' + EVENT_LIMITS.kind + ' characters');
    else if (typeof link !== 'string' || link.length > EVENT_LIMITS.link || UNSEEN.test(link) || link.includes("'") || !isWebLink(link)) dropped.push(path + '.link: expected an http(s) URL without whitespace or a single quote, at most ' + EVENT_LIMITS.link + ' characters');
    else if (typeof at !== 'string' || !ISO_TIME.test(at) || Number.isNaN(Date.parse(at))) dropped.push(path + '.at: expected an ISO 8601 time with its zone');
    else if (Date.parse(at) - now.getTime() > CLOCK_SKEW_MS) dropped.push(path + '.at: lies in the future');
    else events.push({ id, branch, kind, link, at });
  });
  if (raw.length > EVENT_LIMITS.perResult) dropped.push('events: ' + (raw.length - EVENT_LIMITS.perResult) + ' beyond the first ' + EVENT_LIMITS.perResult + ' dropped');
  return { events, dropped };
}

/** The reasons as one line for a job's history: the first five, and how many more. */
export function droppedEventsDetail(dropped: string[]): string {
  const shown = 5;
  return dropped.length + ' event(s) dropped: ' + dropped.slice(0, shown).join('; ') + (dropped.length > shown ? '; and ' + (dropped.length - shown) + ' more' : '');
}

function ttlFor(event: EventRequest): number {
  return Math.max(60_000, Date.parse(event.at) + EVENT_RECORD_MS - Date.now());
}

function eventOrder(a: EventRecord, b: EventRecord): number {
  return a.createdAt.localeCompare(b.createdAt) || a.order - b.order || a.id.localeCompare(b.id);
}

export interface SessionEventsDeps {
  manifest: Manifest;
  docs: DocStore;
  herdr: Herdr;
  host: string;
  log: Logger;
  /** Whether a record made under this host name, with this run directory, is this host's. */
  mine(host: string | undefined, runDir?: string): boolean;
}

interface Slot { pool: string; member: WorkspaceMember }

/** The terminal's panes that may be a person's session, as one listing showed them. */
interface Listing { panes: HerdrPane[]; shells: Map<string, boolean> }

const slotFields = (slot: Slot): { pool: string; member: string } => ({ pool: slot.pool, member: slot.member.name });

/** Stores the events results return and types each into the session it belongs to. */
export class SessionEvents {
  private readonly deps: SessionEventsDeps;
  /** Events ignored for their age, so one a discovery returns every cycle is logged once. */
  private readonly ignored = new Set<string>();

  constructor(deps: SessionEventsDeps) {
    this.deps = deps;
  }

  private slots(): Slot[] {
    return [...this.deps.manifest.pools.values()].flatMap((pool) => (pool.kind === 'workspaces' ? pool.members.filter((member) => member.events === 'session').map((member) => ({ pool: pool.name, member })) : []));
  }

  /** The hosts that look for a session: the event is over once each of them passed. */
  private lookingHosts(): string[] {
    const every = namesHosts(this.deps.manifest) ? declaredHosts(this.deps.manifest) : [this.deps.host];
    return this.slots().flatMap(({ member }) => (member.host === undefined ? every : [member.host]));
  }

  /**
   * Stores each new event a result returned and answers why each one that breaks a rule was dropped.
   * While no member takes events the field is not read at all.
   */
  async apply(job: Pick<JobRecord, 'id' | 'operation'>, carried: unknown, now = new Date()): Promise<string[]> {
    if (carried === undefined || this.slots().length === 0) return [];
    const { docs, log } = this.deps;
    const { events, dropped } = parseEvents(carried, now);
    if (dropped.length > 0) log.warn('dropped events the run returned that break the rules for events; the rest of its result applies', { job: job.id, operation: job.operation, dropped: dropped.length, detail: droppedEventsDetail(dropped) });
    if (events.length === 0) return dropped;
    try {
      const known = new Set((await docs.list<EventRecord>(SESSION_EVENTS_COLLECTION)).map((item) => item.key));
      for (const [order, event] of events.entries()) {
        const key = eventKey(event.id);
        if (known.has(key)) continue;
        if (now.getTime() - Date.parse(event.at) > EVENT_AGE_MS) {
          if (this.ignored.size > 10_000) this.ignored.clear();
          if (!this.ignored.has(key)) log.info('skipped an event: it happened more than 24 hours ago', { event: event.id, kind: event.kind, branch: event.branch, job: job.id });
          this.ignored.add(key);
          continue;
        }
        const at = now.toISOString();
        const record: EventRecord = { ...event, createdAt: at, order, by: job.id, state: 'open', passed: [], updatedAt: at };
        if ((await docs.create(SESSION_EVENTS_COLLECTION, key, record, ttlFor(event))) === 'created') log.info('stored an event for the session of its branch', { event: event.id, kind: event.kind, branch: event.branch, job: job.id });
      }
    } catch (error) {
      log.warn('could not store the events the run returned; a later result carrying them stores them', { job: job.id, error: errorText(error) });
    }
    return dropped;
  }

  /** Read-modify-write with compare-and-swap; undefined when `mutate` left the event as it is. */
  private async update(event: EventRecord, mutate: (event: EventRecord) => EventRecord | undefined): Promise<EventRecord | undefined> {
    const key = eventKey(event.id);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const current = await this.deps.docs.get<EventRecord>(SESSION_EVENTS_COLLECTION, key);
      if (!current) return undefined;
      const next = mutate(structuredClone(current.value));
      if (!next) return undefined;
      next.updatedAt = new Date().toISOString();
      if ((await this.deps.docs.replace(SESSION_EVENTS_COLLECTION, key, next, { etag: current.etag, ttlMs: ttlFor(next), missingIsConflict: true })) === 'written') return next;
    }
    throw new OperatorError('STATE_CONTENTION', 'event ' + event.id + ' kept changing under eight consecutive updates');
  }

  /** Whether this host may still decide about the event as the state holds it now. */
  private undecided(event: EventRecord): boolean {
    return event.state === 'open' && (event.bound ? event.bound.host === this.deps.host : !event.passed.includes(this.deps.host));
  }

  /** Ends the event for every host. */
  private async end(event: EventRecord, reason: string): Promise<void> {
    const ended = await this.update(event, (current) => (this.undecided(current) ? { ...current, state: 'ended', reason } : undefined));
    if (ended) this.logSkipped(event, reason);
  }

  /** This host has no session for the event; another host may, so it ends only once each one looked. */
  private async pass(event: EventRecord, reason: string): Promise<void> {
    const passed = await this.update(event, (current) => {
      if (!this.undecided(current)) return undefined;
      const hosts = [...current.passed, this.deps.host];
      return { ...current, passed: hosts, ...(this.lookingHosts().every((host) => hosts.includes(host)) ? { state: 'ended' as const, reason } : {}) };
    });
    if (passed) this.logSkipped(event, reason);
  }

  private logSkipped(event: EventRecord, reason: string): void {
    this.deps.log.info('skipped an event: ' + reason, { event: event.id, kind: event.kind, branch: event.branch, host: this.deps.host });
  }

  /**
   * One look at every open event this host has not decided about: the first look finds the session or
   * ends the event here; an event whose session is busy waits for it, and ends when it closes.
   */
  async deliver(now: Date): Promise<void> {
    const slots = this.slots().filter(({ member }) => isLocal(member, this.deps.host));
    if (slots.length === 0) return;
    const open = (await this.deps.docs.list<EventRecord>(SESSION_EVENTS_COLLECTION, { where: { state: 'open' } })).map((item) => item.value).filter((event) => this.undecided(event)).sort(eventOrder);
    const branches = new Map<string, Promise<string | null | undefined>>();
    const branchOf = (slot: Slot): Promise<string | null | undefined> => {
      const read = branches.get(slot.member.cwd) ?? this.branchIn(slot.member.cwd);
      branches.set(slot.member.cwd, read);
      return read;
    };
    const typedInto = new Set<string>();
    let listing: Listing | undefined;
    for (const event of open) {
      if (now.getTime() - Date.parse(event.createdAt) > EVENT_WAIT_MS) { await this.end(event, 'it waited 24 hours'); continue; }
      // Listed again after a line was typed: that may have taken a minute, and the statuses moved on.
      listing ??= await this.list();
      if (!listing) { this.deps.log.debug('events wait for the terminal to answer', { events: open.length }); return; }
      const found = event.bound ? await this.boundSession(event, event.bound, slots, listing) : await this.findSession(event, slots, listing, branchOf);
      if (!found) continue;
      const { slot, pane } = found;
      const ready = (pane.status === 'idle' || pane.status === 'done') && !typedInto.has(pane.paneId);
      if (!ready) {
        if (!event.bound) await this.bind(event, slot, pane);
        continue;
      }
      if (event.bound) {
        // Its session may have moved the checkout on while the event waited for it.
        const branch = await branchOf(slot);
        if (branch === undefined) continue;
        if (branch !== event.branch) { await this.end(event, 'its slot has another branch checked out by now'); continue; }
      }
      typedInto.add(pane.paneId);
      listing = undefined;
      await this.type(event, slot, pane);
    }
  }

  /** The branch a checkout holds; null when it holds none (detached, or no checkout), undefined when git did not answer. */
  private async branchIn(cwd: string): Promise<string | null | undefined> {
    if (!existsSync(cwd)) return null;
    try { return (await checkedOutBranch(cwd)) ?? null; } catch (error) {
      // An exit code is git's answer that there is no checkout to read; anything else is no answer.
      return typeof (error as { code?: unknown }).code === 'number' ? null : undefined;
    }
  }

  /** The first session of the first slot that has the event's branch; ends the event here when there is none. */
  private async findSession(event: EventRecord, slots: Slot[], listing: Listing, branchOf: (slot: Slot) => Promise<string | null | undefined>): Promise<{ slot: Slot; pane: HerdrPane } | undefined> {
    let matched = false;
    let unsure = false;
    for (const slot of slots) {
      const branch = await branchOf(slot);
      if (branch === undefined) unsure = true;
      if (branch !== event.branch) continue;
      matched = true;
      for (const pane of listing.panes) if (await this.holdsSession(slot, pane, listing)) return { slot, pane };
    }
    if (unsure) this.deps.log.debug('an event waits for git to answer in a slot', { event: event.id, branch: event.branch });
    else await this.pass(event, matched ? 'no agent session is open in the slot that has its branch checked out' : 'no slot on this host that takes events has its branch checked out');
    return undefined;
  }

  /** The session an event waits for, while it is still the one the event was bound to; ends the event when it closed. */
  private async boundSession(event: EventRecord, bound: EventBinding, slots: Slot[], listing: Listing): Promise<{ slot: Slot; pane: HerdrPane } | undefined> {
    const slot = slots.find((one) => one.pool === bound.pool && one.member.name === bound.member);
    const pane = listing.panes.find((one) => one.paneId === bound.pane);
    const same = pane !== undefined && (bound.session === undefined || pane.session === undefined || bound.session === pane.session);
    if (slot && pane && same && (await this.holdsSession(slot, pane, listing))) return { slot, pane };
    await this.end(event, slot ? 'the session it waited for closed' : 'its slot takes no events any more');
    return undefined;
  }

  /** Whether the pane holds an agent working in the slot's directory, and not in another member's inside it. */
  private async holdsSession(slot: Slot, pane: HerdrPane, listing: Listing): Promise<boolean> {
    // herdr names the agent it detected. On hc a program's own status report makes it one - a plain shell
    // or program reports none - and naming the agent in it is optional.
    const agent = pane.agent !== undefined || (this.deps.manifest.terminal === 'hc' && pane.status !== undefined && pane.status !== 'unknown');
    if (!agent) return false;
    const cwd = pane.foregroundCwd ?? pane.cwd;
    const dir = real(slot.member.cwd);
    if (!inside(cwd, dir)) return false;
    for (const pool of this.deps.manifest.pools.values()) {
      if (pool.kind !== 'workspaces') continue;
      for (const other of pool.members) {
        const nested = real(other.cwd);
        if (isLocal(other, this.deps.host) && nested !== dir && inside(nested, dir) && inside(cwd, nested)) return false;
      }
    }
    // herdr may still name the agent of a session that ended; the shell holding the pane says so. On hc
    // the agent is the program's own status, cleared once the shell is back, and a session started
    // directly is the terminal's first program, which would read as its shell.
    if (this.deps.manifest.terminal !== 'herdr') return true;
    const shell = listing.shells.get(pane.paneId) ?? (await this.deps.herdr.atShell(pane.paneId).catch(() => undefined)) === true;
    listing.shells.set(pane.paneId, shell);
    return !shell;
  }

  /** The panes that are not the runtime's own, in the terminal's order; undefined when the terminal does not answer. */
  private async list(): Promise<Listing | undefined> {
    const { docs, herdr, mine } = this.deps;
    const panes = await herdr.listPanes?.().catch((error: unknown) => {
      this.deps.log.debug('the terminal did not list its panes', { error: errorText(error) });
      return undefined;
    });
    if (!panes) return undefined;
    const [running, kept, subjects, roots] = await Promise.all([
      docs.list<JobRecord>('jobs', { where: { status: 'running' } }),
      docs.list<{ host?: string; runDir?: string; tabId: string; paneId?: string }>(TABS_COLLECTION),
      docs.list<{ host: string; runDir: string; paneId: string }>(SUBJECT_TABS_COLLECTION),
      docs.list<{ host: string; paneId: string }>(ROOT_SESSIONS_COLLECTION),
    ]);
    // A pane id names a pane of one host's terminal, so only this host's records count.
    const own = new Set<string | undefined>([
      ...running.map(({ value }) => (mine(value.run?.host, value.run?.runDir) ? value.run?.placement.paneId : undefined)),
      ...[...kept, ...subjects, ...roots].map(({ value }) => (mine(value.host, 'runDir' in value ? value.runDir : undefined) ? value.paneId : undefined)),
    ]);
    const tabs = new Set(kept.filter(({ value }) => value.paneId === undefined && mine(value.host, value.runDir)).map(({ value }) => value.tabId));
    // `machine/t7` is a terminal of another machine, whose directories are not this host's.
    return { panes: panes.filter((pane) => !own.has(pane.paneId) && !(pane.tabId !== undefined && tabs.has(pane.tabId)) && !pane.paneId.includes('/')), shells: new Map() };
  }

  private binding(slot: Slot, pane: HerdrPane): EventBinding {
    return { host: this.deps.host, ...slotFields(slot), pane: pane.paneId, ...(pane.session ? { session: pane.session } : {}) };
  }

  /** The event waits for this session and no other. */
  private async bind(event: EventRecord, slot: Slot, pane: HerdrPane): Promise<void> {
    const bound = await this.update(event, (current) => (this.undecided(current) ? { ...current, bound: this.binding(slot, pane) } : undefined));
    if (bound) this.deps.log.info('an event waits for its session to be idle', { event: event.id, kind: event.kind, branch: event.branch, ...slotFields(slot), pane: pane.paneId, status: pane.status });
  }

  /** Marks the event delivered, then types it: a crash or an unanswered call in between never types it twice. */
  private async type(event: EventRecord, slot: Slot, pane: HerdrPane): Promise<void> {
    const { herdr, log } = this.deps;
    const bound = this.binding(slot, pane);
    const claimed = await this.update(event, (current) => (this.undecided(current) ? { ...current, state: 'delivered', bound, deliveredAt: new Date().toISOString() } : undefined));
    if (!claimed) return;
    const fields = { event: event.id, kind: event.kind, branch: event.branch, ...slotFields(slot), pane: pane.paneId };
    try {
      await herdr.runInPane(pane.paneId, eventLine(event));
    } catch (error) {
      // Only a terminal that says it refused a blocked session surely typed nothing.
      const refused = error instanceof HerdrRefusal && error.reason === 'blocked';
      await this.update(event, (current) => {
        if (refused) { delete current.deliveredAt; return { ...current, state: 'open' }; }
        return { ...current, state: 'ended', reason: 'the terminal failed while typing it' };
      });
      const code = error instanceof OperatorError ? error.code : 'TERMINAL_FAILED';
      if (refused) log.info('an event waits: its session asks something', { ...fields, error: code });
      else log.warn('skipped an event: the terminal failed while typing it, and it is not typed again because it may have arrived', { ...fields, error: code });
      return;
    }
    log.info('typed an event into the session of its slot', fields);
  }
}
