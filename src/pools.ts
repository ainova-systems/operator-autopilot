import type { SlotHold } from './jobs.ts';
import { EndingLocks, endOwnedLock, retakeLock } from './locks.ts';
import type { Logger } from './log.ts';
import { isLocal, namesHosts, type Manifest, type WorkspaceMember } from './manifest.ts';
import { heldFromSubject, type SlotPins } from './slot-holds.ts';
import type { StateBackend } from './state/types.ts';

export type PoolDecision =
  | { granted: true; hold: SlotHold; member?: WorkspaceMember }
  | { granted: false; waitingFor: string; retryAfterMs: number; elsewhere?: true };

const LOCAL_RETRY_MS = 15_000;
const REMOTE_RETRY_MIN_MS = 30_000;

export function memberLockKey(pool: string, member: string): string {
  return `member.${pool}.${member}`;
}

/**
 * Pool limits. A `limit` pool is a Guard semaphore, shared across hosts (and across projects when
 * `shared`). A `workspaces` pool hands out named members, each held by a renewable Shield lease.
 * The host's own holds are counted first, so a pool that is full here costs no remote call.
 */
/** What a Pools instance asks its daemon: telling the owner, and whether it is stopping. */
export interface PoolHooks {
  notify?: (title: string, body: string) => Promise<void>;
  stopping?: () => boolean;
  /** This daemon's host: it takes only members without a host or with this one. */
  host?: string;
}

export class Pools {
  readonly manifest: Manifest;
  readonly backend: StateBackend;
  readonly log: Logger;
  private readonly hooks: PoolHooks;
  /** Jobs whose workspace lease was lost and the owner told, so a later renewal does not tell again. */
  private readonly lostLeases = new Set<string>();
  readonly held = new Map<string, Map<string, SlotHold>>();
  // Workspace leases this host gave back by token: the next job waits for one to lapse.
  private readonly ending = new EndingLocks();
  /** On-demand members per pool: taken only by a job that names them, never handed out as a free member. */
  private readonly extras = new Map<string, WorkspaceMember[]>();

  constructor(manifest: Manifest, backend: StateBackend, log: Logger, hooks: PoolHooks = {}) {
    this.manifest = manifest;
    this.backend = backend;
    this.log = log;
    this.hooks = hooks;
  }

  private holds(pool: string): Map<string, SlotHold> {
    let holds = this.held.get(pool);
    if (!holds) { holds = new Map(); this.held.set(pool, holds); }
    return holds;
  }

  /** Replaces every pool's on-demand members with the ones the state now records. */
  setExtras(byPool: Map<string, WorkspaceMember[]>): void {
    this.extras.clear();
    for (const [pool, members] of byPool) this.extras.set(pool, members);
  }

  /** A pool's member by name: a declared member, or an on-demand one. */
  findMember(poolName: string, name: string | undefined): WorkspaceMember | undefined {
    const pool = this.manifest.pools.get(poolName);
    if (pool?.kind !== 'workspaces' || name === undefined) return undefined;
    return pool.members.find((m) => m.name === name) ?? this.extras.get(poolName)?.find((m) => m.name === name);
  }

  /** Records a hold that already exists, e.g. a running job found again after a restart. */
  adopt(jobId: string, hold: SlotHold): void {
    this.holds(hold.pool).set(jobId, hold);
  }

  /**
   * `member` asks for that workspace member only, e.g. the slot holding the job's subject; a job
   * waits for it rather than taking another. `read` places the job in the member without its lease.
   * Without a member named, `pins` keeps a member that holds another subject's unfinished work out of
   * the choice (slot-holds.ts); `subject` is the job's own, whose pins never keep it out.
   */
  async acquire(poolName: string, jobId: string, options: { member?: string; read?: boolean; subject?: string; pins?: SlotPins } = {}): Promise<PoolDecision> {
    const pool = this.manifest.pools.get(poolName);
    if (!pool) return { granted: false, waitingFor: `pool ${poolName} is not configured`, retryAfterMs: LOCAL_RETRY_MS };
    // With hosts named, several daemons read the same queue: a job another host's members serve is
    // left to that host, and a waiting reason names nothing one host sees and another does not.
    const host = this.hooks.host;
    const hosts = host !== undefined && namesHosts(this.manifest);
    const local = pool.kind === 'workspaces' ? pool.members.filter((m) => host === undefined || isLocal(m, host)) : [];
    // A named member is judged by its own host below: an on-demand slot may be the only one here.
    if (pool.kind === 'workspaces' && local.length === 0 && options.member === undefined) return { granted: false, waitingFor: `pool ${poolName} has no workspace on this host`, retryAfterMs: LOCAL_RETRY_MS, elsewhere: true };
    const holds = this.holds(poolName);
    const existing = holds.get(jobId);
    if (existing) return { granted: true, hold: existing };
    if (pool.kind === 'workspaces' && (options.member !== undefined || options.read)) {
      const member = this.findMember(poolName, options.member);
      if (!member) return { granted: false, waitingFor: options.member === undefined ? `read access to pool ${poolName} needs a member named by the request` : `pool ${poolName} has no member ${options.member}`, retryAfterMs: LOCAL_RETRY_MS };
      if (host !== undefined && !isLocal(member, host)) return { granted: false, waitingFor: `workspace ${member.name} runs on host ${member.host}`, retryAfterMs: LOCAL_RETRY_MS, elsewhere: true };
      const key = memberLockKey(poolName, member.name);
      if (options.read) {
        const hold: SlotHold = { pool: poolName, kind: 'workspaces', key, token: '', global: false, member: member.name, read: true };
        holds.set(jobId, hold);
        return { granted: true, hold, member };
      }
      if ([...holds.values()].some((hold) => hold.member === member.name && !hold.read)) {
        return { granted: false, waitingFor: `workspace ${member.name} of pool ${poolName} is busy`, retryAfterMs: LOCAL_RETRY_MS };
      }
      const lapsing = this.ending.remaining(key);
      if (lapsing > 0) return { granted: false, waitingFor: `workspace ${member.name} of pool ${poolName} is being given back`, retryAfterMs: lapsing };
      if (await this.backend.locks.exists(key)) {
        return { granted: false, waitingFor: `workspace ${member.name} of pool ${poolName} is busy`, retryAfterMs: LOCAL_RETRY_MS };
      }
      const lease = await this.backend.locks.acquire(key, this.manifest.runtime.leaseTtlMs, jobId);
      if (!lease.acquired) return { granted: false, waitingFor: `workspace ${member.name} of pool ${poolName} is busy`, retryAfterMs: LOCAL_RETRY_MS };
      const hold: SlotHold = { pool: poolName, kind: 'workspaces', key, token: lease.token, global: false, member: member.name };
      holds.set(jobId, hold);
      return { granted: true, hold, member };
    }
    if (pool.kind === 'limit') {
      if (holds.size >= pool.limit) return { granted: false, waitingFor: hosts ? `pool ${poolName} full` : `pool ${poolName} full (${holds.size}/${pool.limit} held by this host)`, retryAfterMs: LOCAL_RETRY_MS };
      const key = pool.perHost && host !== undefined ? `pool.${poolName}.${host}` : `pool.${poolName}`;
      const grant = await this.backend.slots.acquire(key, pool.limit, pool.slotTtlMs, { global: pool.shared });
      if (!grant.granted) return { granted: false, waitingFor: hosts ? `pool ${poolName} full` : `pool ${poolName} full (limit ${pool.limit}${pool.shared ? ', shared' : ''})`, retryAfterMs: Math.max(REMOTE_RETRY_MIN_MS, grant.retryAfterMs) };
      const hold: SlotHold = { pool: poolName, kind: 'limit', key, token: grant.token, global: pool.shared };
      holds.set(jobId, hold);
      return { granted: true, hold };
    }
    const busy = new Set([...holds.values()].filter((hold) => !hold.read).map((hold) => hold.member));
    let lapsing = 0;
    const held: string[] = [];
    for (const member of local) {
      if (busy.has(member.name) || member.manual) continue;
      // Pins are read once per pass for free; a held member costs no lease read at all.
      if (heldFromSubject(options.pins, poolName, member.name, options.subject)) { held.push(member.name); continue; }
      const key = memberLockKey(poolName, member.name);
      const left = this.ending.remaining(key);
      if (left > 0) { lapsing = lapsing === 0 ? left : Math.min(lapsing, left); continue; }
      // Reading a lease is free; acquiring one is metered, so a held member is skipped unread.
      if (await this.backend.locks.exists(key)) continue;
      const lease = await this.backend.locks.acquire(key, this.manifest.runtime.leaseTtlMs, jobId);
      if (!lease.acquired) continue;
      const hold: SlotHold = { pool: poolName, kind: 'workspaces', key, token: lease.token, global: false, member: member.name };
      holds.set(jobId, hold);
      return { granted: true, hold, member };
    }
    const names = pool.members.filter((m) => !m.manual).map((m) => m.name).join(', ');
    if (names === '') return { granted: false, waitingFor: `pool ${poolName} has no member a job may take without naming it: every one is manual`, retryAfterMs: LOCAL_RETRY_MS };
    if (held.length > 0) return { granted: false, waitingFor: hosts ? `every workspace of pool ${poolName} is busy or held for another subject's unfinished work` : `every workspace of pool ${poolName} is busy or held for another subject's unfinished work (${names}; held: ${held.join(', ')})`, retryAfterMs: lapsing > 0 ? lapsing : LOCAL_RETRY_MS };
    return { granted: false, waitingFor: hosts ? `every workspace of pool ${poolName} is busy` : `every workspace of pool ${poolName} is busy (${names})`, retryAfterMs: lapsing > 0 ? lapsing : LOCAL_RETRY_MS };
  }

  member(hold: SlotHold): WorkspaceMember | undefined {
    return this.findMember(hold.pool, hold.member);
  }

  /** Keeps a workspace lease alive; a lease that expired meanwhile is taken again if it is free. */
  async renew(jobId: string, hold: SlotHold): Promise<SlotHold> {
    if (hold.kind !== 'workspaces' || hold.read) return hold;
    const outcome = await this.backend.locks.renew(hold.key, hold.token, this.manifest.runtime.leaseTtlMs);
    if (outcome === 'renewed') return hold;
    // A lease past its lifetime cannot be renewed: end it by token and take the workspace again as
    // soon as it lapsed, never by deleting the key, which could remove a lease another holder took.
    // This waits up to a few seconds in the observation pass, once per lease lifetime (a day) of a
    // running job: the gap is when another host could take the member, so it is closed at once.
    if (outcome === 'lifetime-exceeded') await endOwnedLock(this.backend.locks, hold.key, hold.token);
    const token = outcome === 'lifetime-exceeded'
      ? await retakeLock(this.backend.locks, hold.key, this.manifest.runtime.leaseTtlMs, jobId, undefined, this.hooks.stopping)
      : await this.backend.locks.acquire(hold.key, this.manifest.runtime.leaseTtlMs, jobId).then((lease) => (lease.acquired ? lease.token : undefined));
    // Stopping: the retake was cut short, not lost to anyone, and the next daemon takes it from here.
    if (token === undefined && this.hooks.stopping?.()) return hold;
    if (token === undefined) {
      // Told once per job: renewal keeps trying every third of a lease, and each try fails the same way.
      if (this.lostLeases.has(jobId)) return hold;
      this.lostLeases.add(jobId);
      this.log.warn('workspace lease lost to another holder; the running job keeps working in a workspace it no longer holds', { job: jobId, pool: hold.pool, member: hold.member });
      await this.hooks.notify?.('operator: workspace lease lost', `job ${jobId} keeps running in ${hold.pool}/${hold.member ?? '-'} without holding it; another job may be placed there`).catch(() => undefined);
      return hold;
    }
    if (this.lostLeases.delete(jobId)) this.log.info('workspace lease taken again', { job: jobId, pool: hold.pool, member: hold.member });
    const renewed = { ...hold, token };
    this.holds(hold.pool).set(jobId, renewed);
    return renewed;
  }

  async release(jobId: string, hold: SlotHold): Promise<void> {
    this.holds(hold.pool).delete(jobId);
    this.lostLeases.delete(jobId);
    if (hold.kind === 'limit') { await this.backend.slots.release(hold.key, hold.token, { global: hold.global }); return; }
    if (hold.read) return;
    if ((await endOwnedLock(this.backend.locks, hold.key, hold.token)) === 'ended') this.ending.ended(hold.key);
  }
}
