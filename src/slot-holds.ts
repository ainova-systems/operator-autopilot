import { hostname, userInfo } from 'node:os';
import { SUBJECT_TABS_COLLECTION, type SubjectTab } from './daemon.ts';
import { OperatorError } from './errors.ts';
import type { JobRecord } from './jobs.ts';
import type { Manifest } from './manifest.ts';
import { extraSlotKey, listExtraSlots } from './slots.ts';
import type { DocStore } from './state/types.ts';
import type { WaitRecord } from './waits.ts';

/**
 * Slot holds: a workspace member that still holds unfinished work of one subject is handed to no other
 * subject's job that names no member. In every workspaces pool that work is read from records the
 * runtime keeps anyway - an open wait whose answer resumes there, a queued job pinned to it, a kept
 * per-subject tab - so it ends when the last of them goes.
 *
 * A pool with `hold: subject` also keeps a durable subject hold per member: a run of a subject placed
 * in a member records it, a result's `slotSubject` moves it to another subject, and it ends only when a
 * result names its subject in `endSubjects`, or `operator slot release` frees the member. A declared
 * member with no record at all is adopted once from the retained job history: the subject of the newest
 * run there, unless a later result ended it; with no run retained, what ran there is unknown, so the
 * member stays held until a release. In doubt the slot is held.
 */
export const SLOT_HOLDS_COLLECTION = 'slot-holds';
/**
 * One record per member: a release frees the member from every pin recorded before `at`. A `checked`
 * record frees nothing; it only says the member's hold is known, so it is never adopted again.
 */
export const SLOT_RELEASES_COLLECTION = 'slot-releases';
/** The reasons a status entry lists for one held slot, and the holds a run's input carries. */
export const HOLD_REASONS_LIMIT = 10;
/** The subjects a status entry's `heldBy` counts pins for, at most; `subjects` is the full number. */
export const HOLD_GROUPS_LIMIT = 10;
export const INPUT_HOLDS_LIMIT = 200;
export const UNKNOWN_HOLD_REASON = 'no record of the last work in this slot';

export type PinKind = 'wait' | 'queued' | 'tab' | 'hold' | 'unknown';
/** One record that pins a member to a subject (`null`: not known); `at` is compared with a release. */
export interface SlotPin { kind: PinKind; id: string; subject: string | null; at: string }
export interface SlotRelease { pool: string; member: string; at: string; by: string; checked?: true }
/** A durable subject hold; `job` is the run that started it or moved it here. */
export interface SubjectHold { pool: string; member: string; subject: string; since: string; by: string; job?: string }
/** The pins of each pool's members: pool, then member. */
export type SlotPins = Map<string, Map<string, SlotPin[]>>;
/** `since` only on a `hold` reason; `reason` only on an `unknown` one. */
export interface HoldReason { kind: PinKind; id: string; since?: string; reason?: string }
export interface SlotHoldView { subject: string | null; reasons: HoldReason[] }
/** How many pins of each kind one subject has on a member; a kind it has none of is left out. */
export type HoldKindCounts = Partial<Record<PinKind, number>>;
/** Every subject that pins a member, as counts only: `groups[0]` is the subject `SlotHoldView` names. */
export interface SlotHeldByView { subjects: number; groups: { kinds: HoldKindCounts }[]; truncated: boolean }
const PIN_KINDS: readonly PinKind[] = ['wait', 'queued', 'tab', 'hold', 'unknown'];
/** What adopting the members without a record found: holds rebuilt from history, and members found free. */
export interface Adoption { holds: SubjectHold[]; free: { pool: string; member: string }[] }

export function slotHoldKey(pool: string, member: string): string {
  return extraSlotKey(pool, member);
}

/** The workspaces pool an operation runs in, or undefined. */
function workspacePool(manifest: Manifest, workflow: string, operation: string): string | undefined {
  const pool = manifest.pools.get(manifest.workflows.get(workflow)?.operations.get(operation)?.pool ?? '');
  return pool?.kind === 'workspaces' ? pool.name : undefined;
}

/** Whether a job runs in a `hold: subject` pool. */
export function inHoldPool(manifest: Manifest, workflow: string, operation: string): boolean {
  const pool = manifest.pools.get(workspacePool(manifest, workflow, operation) ?? '');
  return pool?.kind === 'workspaces' && pool.hold === 'subject';
}

export function hasHoldPool(manifest: Manifest): boolean {
  return [...manifest.pools.values()].some((pool) => pool.kind === 'workspaces' && pool.hold === 'subject');
}

/**
 * The declared members of `hold: subject` pools with neither a hold nor a release record, judged from
 * the retained jobs: the newest run placed there holds it for its subject (or the subject its result
 * moved the slot to), unless a result finished since that run started ended that subject.
 */
export function adopt(manifest: Manifest, records: { holds: SubjectHold[]; releases: SlotRelease[]; jobs: JobRecord[] }): Adoption & { unknown: { pool: string; member: string }[] } {
  const known = new Set([...records.holds, ...records.releases].map((record) => slotHoldKey(record.pool, record.member)));
  const found: Adoption & { unknown: { pool: string; member: string }[] } = { holds: [], free: [], unknown: [] };
  for (const pool of manifest.pools.values()) {
    if (pool.kind !== 'workspaces' || pool.hold !== 'subject') continue;
    for (const { name: member } of pool.members) {
      if (known.has(slotHoldKey(pool.name, member))) continue;
      const runs = records.jobs.filter((job) => job.run?.slot?.pool === pool.name && job.run.slot.member === member && !job.run.slot.read)
        .sort((a, b) => (b.run?.startedAt ?? '').localeCompare(a.run?.startedAt ?? ''));
      const last = runs[0];
      if (!last?.run) { found.unknown.push({ pool: pool.name, member }); continue; }
      const startedAt = last.run.startedAt;
      const subject = last.outcome?.slotSubject ?? last.subject;
      const ended = records.jobs.some((job) => job.outcome !== undefined && job.outcome.finishedAt >= startedAt && (job.outcome.endSubjects ?? []).includes(subject));
      if (ended) found.free.push({ pool: pool.name, member });
      else found.holds.push({ pool: pool.name, member, subject, since: startedAt, by: 'history', job: last.id });
    }
  }
  return found;
}

/** The pins from the records as they stand, less those a release came after. */
export function slotPins(manifest: Manifest, records: { waits: WaitRecord[]; queued: JobRecord[]; tabs: SubjectTab[]; releases: SlotRelease[]; holds?: SubjectHold[]; unknown?: { pool: string; member: string }[] }): SlotPins {
  const released = new Map(records.releases.filter((release) => !release.checked).map((release) => [slotHoldKey(release.pool, release.member), Date.parse(release.at)]));
  const pins: SlotPins = new Map();
  const add = (pool: string | undefined, member: string | undefined, pin: SlotPin): void => {
    if (pool === undefined || member === undefined) return;
    if (pin.kind !== 'unknown' && Date.parse(pin.at) <= (released.get(slotHoldKey(pool, member)) ?? -Infinity)) return;
    let members = pins.get(pool);
    if (!members) { members = new Map(); pins.set(pool, members); }
    members.set(member, [...(members.get(member) ?? []), pin]);
  };
  for (const wait of records.waits) {
    if (wait.status === 'open') add(workspacePool(manifest, wait.workflow, wait.resume), wait.member, { kind: 'wait', id: wait.id, subject: wait.subject, at: wait.createdAt });
  }
  for (const job of records.queued) {
    if (job.status === 'queued') add(workspacePool(manifest, job.workflow, job.operation), job.member, { kind: 'queued', id: job.id, subject: job.subject, at: job.createdAt });
  }
  for (const tab of records.tabs) {
    add(workspacePool(manifest, tab.workflow, tab.operation), tab.member, { kind: 'tab', id: tab.tabId, subject: tab.subject, at: tab.updatedAt });
  }
  for (const hold of records.holds ?? []) {
    if (manifest.pools.get(hold.pool)?.kind === 'workspaces') add(hold.pool, hold.member, { kind: 'hold', id: hold.job ?? hold.by, subject: hold.subject, at: hold.since });
  }
  for (const { pool, member } of records.unknown ?? []) add(pool, member, { kind: 'unknown', id: slotHoldKey(pool, member), subject: null, at: '' });
  for (const members of pins.values()) for (const list of members.values()) list.sort((a, b) => a.at.localeCompare(b.at));
  return pins;
}

/**
 * Reads the pins; `queued` is the queued job list when the caller already holds it. Reads only: what an
 * adoption found is answered, and only the daemon records it (`recordAdoption`). A read that fails
 * throws, so a caller hands out nothing it could not judge.
 */
export async function readSlotPins(manifest: Manifest, docs: DocStore, queued?: JobRecord[], allJobs?: JobRecord[]): Promise<{ pins: SlotPins; adoption: Adoption }> {
  const [waits, jobs, tabs, releases, holds] = await Promise.all([
    docs.list<WaitRecord>('waits', { where: { status: 'open' } }),
    queued || allJobs ? Promise.resolve(undefined) : docs.list<JobRecord>('jobs', { where: { status: 'queued' } }),
    docs.list<SubjectTab>(SUBJECT_TABS_COLLECTION),
    docs.list<SlotRelease>(SLOT_RELEASES_COLLECTION),
    docs.list<SubjectHold>(SLOT_HOLDS_COLLECTION),
  ]);
  const holdRecords = holds.map((item) => item.value);
  const releaseRecords = releases.map((item) => item.value);
  // The whole job history is read only while some member of a hold pool has no record yet.
  const known = new Set([...holdRecords, ...releaseRecords].map((record) => slotHoldKey(record.pool, record.member)));
  const needsHistory = [...manifest.pools.values()].some((pool) => pool.kind === 'workspaces' && pool.hold === 'subject' && pool.members.some((member) => !known.has(slotHoldKey(pool.name, member.name))));
  const history = needsHistory ? allJobs ?? (await docs.list<JobRecord>('jobs')).map((item) => item.value) : [];
  const adoption = needsHistory ? adopt(manifest, { holds: holdRecords, releases: releaseRecords, jobs: history }) : { holds: [], free: [], unknown: [] };
  const pins = slotPins(manifest, {
    waits: waits.map((item) => item.value),
    queued: queued ?? (allJobs ? allJobs.filter((job) => job.status === 'queued') : (jobs ?? []).map((item) => item.value)),
    tabs: tabs.map((item) => item.value),
    releases: releaseRecords,
    holds: [...holdRecords, ...adoption.holds],
    unknown: adoption.unknown,
  });
  return { pins, adoption: { holds: adoption.holds, free: adoption.free } };
}

/** Records what an adoption found, create-only, so a member is adopted once; answers what it wrote. */
export async function recordAdoption(docs: DocStore, adoption: Adoption, now = new Date()): Promise<Adoption> {
  const written: Adoption = { holds: [], free: [] };
  for (const hold of adoption.holds) if ((await docs.create(SLOT_HOLDS_COLLECTION, slotHoldKey(hold.pool, hold.member), hold)) === 'created') written.holds.push(hold);
  for (const slot of adoption.free) if (await markChecked(docs, slot.pool, slot.member, 'history', now)) written.free.push(slot);
  return written;
}

/** Marks a member's hold as known without freeing anything; a release already there stays. */
async function markChecked(docs: DocStore, pool: string, member: string, by: string, now: Date): Promise<boolean> {
  const marker: SlotRelease = { pool, member, at: now.toISOString(), by, checked: true };
  return (await docs.create(SLOT_RELEASES_COLLECTION, slotHoldKey(pool, member), marker)) === 'created';
}

/** Whether the member is held for a subject other than `subject`: a pin of any other, or unknown, subject holds it. */
export function heldFromSubject(pins: SlotPins | undefined, pool: string, member: string, subject: string | undefined): boolean {
  return (pins?.get(pool)?.get(member) ?? []).some((pin) => pin.subject !== subject);
}

/**
 * Adds a subject hold to pins already read, so a later job of the same dispatch pass sees it: without
 * it, a second job of a subject that just took a member would take another free member too.
 */
export function addHoldPin(pins: SlotPins, hold: SubjectHold): void {
  let members = pins.get(hold.pool);
  if (!members) { members = new Map(); pins.set(hold.pool, members); }
  const list = members.get(hold.member) ?? [];
  if (list.some((pin) => pin.kind === 'hold' && pin.subject === hold.subject)) return;
  members.set(hold.member, [...list, { kind: 'hold' as const, id: hold.job ?? hold.by, subject: hold.subject, at: hold.since }].sort((a, b) => a.at.localeCompare(b.at)));
}

/** The member a subject's durable hold keeps in a pool, if any. */
export function heldMember(pins: SlotPins, pool: string, subject: string): string | undefined {
  return [...(pins.get(pool)?.entries() ?? [])].find(([, list]) => list.some((pin) => pin.kind === 'hold' && pin.subject === subject))?.[0];
}

/** The durable holds as a run's input carries them, bounded. */
export function inputHolds(pins: SlotPins): { pool: string; member: string; subject: string; since: string }[] {
  const holds = [];
  for (const [pool, members] of pins) {
    for (const [member, list] of members) {
      for (const pin of list) if (pin.kind === 'hold' && pin.subject !== null) holds.push({ pool, member, subject: pin.subject, since: pin.at });
    }
  }
  return holds.slice(0, INPUT_HOLDS_LIMIT);
}

/** What holds a member, as status shows it: the subject of its oldest pin, with that subject's pins. */
export function slotHold(pins: SlotPins, pool: string, member: string): SlotHoldView | null {
  const list = pins.get(pool)?.get(member) ?? [];
  const first = list[0];
  if (!first) return null;
  return {
    subject: first.subject,
    reasons: list.filter((pin) => pin.subject === first.subject).slice(0, HOLD_REASONS_LIMIT).map((pin) => ({
      kind: pin.kind,
      id: pin.id,
      ...(pin.kind === 'hold' ? { since: pin.at } : {}),
      ...(pin.kind === 'unknown' ? { reason: UNKNOWN_HOLD_REASON } : {}),
    })),
  };
}

/**
 * Every subject that pins one member, oldest pin first, each as how many pins of each kind it has. It
 * names no subject, id or text, so it shows what `slotHold` leaves out - the pins of the other subjects
 * - without revealing more than that they exist. `null` when nothing pins the member.
 */
export function slotHeldBy(pins: SlotPins, pool: string, member: string): SlotHeldByView | null {
  const list = pins.get(pool)?.get(member) ?? [];
  if (list.length === 0) return null;
  // The pins are sorted oldest first, so the first subject met is the one `slotHold` names.
  const bySubject = new Map<string | null, Map<PinKind, number>>();
  for (const pin of list) {
    const counts = bySubject.get(pin.subject) ?? new Map<PinKind, number>();
    counts.set(pin.kind, (counts.get(pin.kind) ?? 0) + 1);
    bySubject.set(pin.subject, counts);
  }
  const groups = [...bySubject.values()].map((counts) => ({ kinds: Object.fromEntries(PIN_KINDS.filter((kind) => counts.has(kind)).map((kind) => [kind, counts.get(kind) ?? 0])) as HoldKindCounts }));
  return { subjects: groups.length, groups: groups.slice(0, HOLD_GROUPS_LIMIT), truncated: groups.length > HOLD_GROUPS_LIMIT };
}

/**
 * Ends every hold on one member: ends its subject hold and records the release, after which the pins
 * written before it no longer hold the member. Answers what held it, so the caller can say what it released.
 */
export async function releaseSlot(manifest: Manifest, docs: DocStore, poolName: string, member: string, now = new Date(), by = `${userInfo().username}@${hostname()}`): Promise<{ release: SlotRelease; held: SlotHoldView | null }> {
  const pool = manifest.pools.get(poolName);
  if (pool?.kind !== 'workspaces') throw new OperatorError('UNKNOWN_POOL', `pool ${poolName} is not a workspaces pool`);
  const known = pool.members.some((candidate) => candidate.name === member)
    || (await listExtraSlots(docs)).some((slot) => slot.pool === poolName && slot.name === member);
  if (!known) throw new OperatorError('NOT_FOUND', `pool ${poolName} has no member ${member}`);
  const held = slotHold((await readSlotPins(manifest, docs)).pins, poolName, member);
  const release: SlotRelease = { pool: poolName, member, at: now.toISOString(), by };
  await docs.replace(SLOT_RELEASES_COLLECTION, slotHoldKey(poolName, member), release);
  // The release alone already outdates it; deleting it keeps the collection to holds that count.
  await docs.delete(SLOT_HOLDS_COLLECTION, slotHoldKey(poolName, member));
  return { release, held };
}

/** Create-only: the hold a run's placement starts; one already there, of any subject, stays. */
export async function recordHold(docs: DocStore, hold: SubjectHold): Promise<{ hold: SubjectHold; created: boolean }> {
  const key = slotHoldKey(hold.pool, hold.member);
  if ((await docs.create(SLOT_HOLDS_COLLECTION, key, hold)) === 'created') return { hold, created: true };
  const found = (await docs.get<SubjectHold>(SLOT_HOLDS_COLLECTION, key))?.value;
  return { hold: found ?? hold, created: false };
}

/**
 * Moves a member's hold from `from` to `to`, as a result's `slotSubject` asks; a hold of another
 * subject, written meanwhile, stays. Answers whether it moved.
 */
export async function transferHold(docs: DocStore, pool: string, member: string, from: string, to: string, job: string, by: string): Promise<boolean> {
  const key = slotHoldKey(pool, member);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const stored = await docs.get<SubjectHold>(SLOT_HOLDS_COLLECTION, key);
    const next: SubjectHold = { pool, member, subject: to, since: new Date().toISOString(), by, job };
    if (!stored) { if ((await docs.create(SLOT_HOLDS_COLLECTION, key, next)) === 'created') return true; continue; }
    if (stored.value.subject !== from) return false;
    if ((await docs.replace(SLOT_HOLDS_COLLECTION, key, next, { etag: stored.etag, missingIsConflict: true })) === 'written') return true;
  }
  throw new OperatorError('STATE_CONTENTION', `the hold of ${pool}/${member} kept changing; a later result retries`);
}

/**
 * Ends the subject holds of subjects a result named in `endSubjects`; the member stays marked as known,
 * so it is free rather than adopted again. Answers the holds it ended.
 */
export async function endSubjectHolds(docs: DocStore, subjects: string[], now = new Date()): Promise<SubjectHold[]> {
  const ended: SubjectHold[] = [];
  for (const { key, value } of await docs.list<SubjectHold>(SLOT_HOLDS_COLLECTION)) {
    if (!subjects.includes(value.subject)) continue;
    await markChecked(docs, value.pool, value.member, 'ended', now);
    if (await docs.delete(SLOT_HOLDS_COLLECTION, key)) ended.push(value);
  }
  return ended;
}
