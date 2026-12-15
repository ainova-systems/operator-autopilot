import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { OperatorError } from './errors.ts';
import { expandHome, namesHosts, type Manifest, type WorkspaceMember } from './manifest.ts';
import type { DocStore } from './state/types.ts';

/** On-demand slots: extra managed worktrees made for one task each, disposed of when it is over. */
export const EXTRA_SLOTS_COLLECTION = 'extra-slots';
/** The subject each managed worktree last worked on, so a new task finds it reset. */
export const SLOT_SUBJECTS_COLLECTION = 'slot-subjects';
/** The directory each on-demand slot holds, keyed by that directory on its host, taken before the slot is recorded. */
export const SLOT_DIRS_COLLECTION = 'slot-dirs';

export interface SlotDir { pool: string; name: string; host?: string; dir: string; at: string }

export interface ExtraSlot {
  pool: string;
  name: string;
  host?: string;
  /** The directory as the manifest's group writes it, relative to the main checkout of the slot's host. */
  cwd: string;
  herdr: string;
  clean: string[];
  /** The one subject this slot serves. */
  subject: string;
  createdAt: string;
  by?: string;
  /** Asked to go as soon as nothing works in it. */
  dispose?: boolean;
  /** Why the last attempt to remove it stopped: it would have lost work. */
  blocked?: string;
}

export function extraSlotKey(pool: string, name: string): string {
  return `${pool}.${name}`;
}

/**
 * The key of the directory an on-demand slot holds: the directory resolved as its daemon resolves it,
 * on its host. Taken create-only, like the slot's own pool-and-name record, so two slots added at the
 * same moment never share a name in one pool, nor a directory in any.
 */
export function slotDirKey(manifest: Manifest, slot: ExtraSlot): string {
  return `d${createHash('sha256').update(`${slot.host ?? ''}\u0000${extraDir(manifest, slot)}`).digest('hex').slice(0, 24)}`;
}

const MAX_CANDIDATES = 1000;

/** The slot's directory on this host: resolved against this host's main checkout, like a declared member's. */
export function extraDir(manifest: Manifest, slot: ExtraSlot): string {
  return resolve(manifest.root, expandHome(slot.cwd));
}

export function extraMember(manifest: Manifest, slot: ExtraSlot): WorkspaceMember {
  return { name: slot.name, cwd: extraDir(manifest, slot), herdr: slot.herdr, ...(slot.host ? { host: slot.host } : {}), worktree: { clean: slot.clean } };
}

/**
 * The next on-demand slot of a pool on a host: named after the first managed group that runs there,
 * `<prefix>x<n>`, with the smallest `n` neither a member nor another extra slot holds.
 */
export function allocateExtraSlot(manifest: Manifest, existing: ExtraSlot[], poolName: string, subject: string, host: string, now = new Date(), reserved: SlotDir[] = []): ExtraSlot {
  const pool = manifest.pools.get(poolName);
  if (pool?.kind !== 'workspaces') throw new OperatorError('UNKNOWN_POOL', `pool ${poolName} is not a workspaces pool`);
  const group = (pool.groups ?? []).find((candidate) => candidate.host === undefined || candidate.host === host);
  if (!group) throw new OperatorError('NO_TEMPLATE', `pool ${poolName} has no group of managed worktrees (count with worktree: true) on host ${host}`);
  if (!group.cwd) throw new OperatorError('NO_TEMPLATE', `the ${group.prefix} group of pool ${poolName} has no cwd`);
  // Once hosts are named, the slot belongs to the one host whose daemon creates and removes it.
  const slotHost = namesHosts(manifest) ? group.host ?? host : undefined;
  const near = (other?: string): boolean => slotHost === undefined || other === undefined || other === slotHost;
  const taken = new Set([...pool.members.map((member) => member.name), ...existing.filter((slot) => slot.pool === poolName).map((slot) => slot.name)]);
  // A directory any slot on the same host already uses is never handed out again.
  const usedDirs = new Set([
    ...[...manifest.pools.values()].flatMap((other) => other.kind === 'workspaces' ? other.members.filter((member) => near(member.host)).map((member) => member.cwd) : []),
    ...existing.filter((slot) => near(slot.host)).map((slot) => extraDir(manifest, slot)),
    ...reserved.filter((taken) => near(taken.host)).map((taken) => taken.dir),
  ]);
  const template = group.cwd;
  let index = 1;
  const free = (candidate: string): boolean => !taken.has(candidate) && !usedDirs.has(resolve(manifest.root, expandHome(template.replaceAll('{name}', candidate))));
  while (!free(`${group.prefix}x${index}`)) {
    index += 1;
    if (index > MAX_CANDIDATES) throw new OperatorError('NO_FREE_SLOT', `pool ${poolName} has no free directory for another slot: its ${group.prefix} group's cwd must vary with {name}`);
  }
  const name = `${group.prefix}x${index}`;
  return {
    pool: poolName,
    name,
    ...(slotHost !== undefined ? { host: slotHost } : {}),
    cwd: template.replaceAll('{name}', name),
    herdr: group.herdr?.replaceAll('{name}', name) ?? name,
    clean: group.worktree.clean,
    subject,
    createdAt: now.toISOString(),
  };
}

export async function listExtraSlots(docs: DocStore): Promise<ExtraSlot[]> {
  return (await docs.list<ExtraSlot>(EXTRA_SLOTS_COLLECTION)).map((item) => item.value).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Records a new on-demand slot; the daemon of its host creates its worktree when its first job starts. */
export async function addExtraSlot(manifest: Manifest, docs: DocStore, poolName: string, subject: string, host: string, by?: string): Promise<ExtraSlot> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const reserved = (await docs.list<SlotDir>(SLOT_DIRS_COLLECTION)).map((item) => item.value);
    const slot = { ...allocateExtraSlot(manifest, await listExtraSlots(docs), poolName, subject, host, new Date(), reserved), ...(by ? { by } : {}) };
    const dirKey = slotDirKey(manifest, slot);
    const dir: SlotDir = { pool: slot.pool, name: slot.name, ...(slot.host ? { host: slot.host } : {}), dir: extraDir(manifest, slot), at: slot.createdAt };
    if ((await docs.create(SLOT_DIRS_COLLECTION, dirKey, dir)) === 'exists') continue;
    if ((await docs.create(EXTRA_SLOTS_COLLECTION, extraSlotKey(slot.pool, slot.name), slot)) === 'created') return slot;
    await docs.delete(SLOT_DIRS_COLLECTION, dirKey);
  }
  throw new OperatorError('SLOT_RACE', 'another writer kept taking the next slot name; try again');
}
