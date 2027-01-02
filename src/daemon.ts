import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { collectRun, readExit } from './collect.ts';
import { ControlUpdater } from './control.ts';
import { isOrderAction, listOrders, ORDER_ACTIONS, settleOrder, type HostOrder } from './orders.ts';
import type { OperationResult } from './contract.ts';
import { codexFallback, onProvider } from './engines.ts';
import { cooldownKey, coolingProvider, PROVIDER_COOLDOWNS, quotaFromLines, readEventTail, rememberQuota, unrunnableProvider, type Provider, type QuotaResume, type QuotaWait } from './provider-quota.ts';
import { OperatorError } from './errors.ts';
import { countingErrors, DiskReader, ErrorTally, HEALTH_RECORD_MS, HEALTH_SWEEP_MS, HEALTH_TTL_MS, HEALTH_WINDOW_MS, HealthWatch, HOST_HEALTH_COLLECTION, hostSilent, isHealthRecord, scrub, type HostHealth } from './health.ts';
import { RUNTIME_VERSION } from './version.ts';
import { HerdrRefusal, type Herdr } from './herdr.ts';
import { SUBJECT_TABS_COLLECTION, subjectTabKey, TABS_COLLECTION, type SubjectTab } from './subject-tabs.ts';
import { applyTasks, projectId, stripPublishedTasks, type TasksApplied } from './tasks.ts';
import { addHistory, enqueue, JobStore, stableId, type JobRecord, type JobRun, type SlotHold } from './jobs.ts';
import { resultProblems, resultWritten, signalCommand } from './job-exec.ts';
import { jobTitle, openHerdrTab, prepareRun, runDirFor, startHeadless, startInHerdr } from './launch.ts';
import { END_MS, EndingLocks, endOwnedLock, RETAKE_WITHIN_MS, retakeLock } from './locks.ts';
import { errorText, type Logger } from './log.ts';
import { hostname } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { declaredHosts, isLocal, ManifestError, namesHosts, parseManifest, ROOT_WORKFLOW, thisHost, type Manifest, type OperationSpec, type WorkspaceMember } from './manifest.ts';
import { lastAssistantMessage } from './activity.ts';
import { droppedDetail, keyOf, NOTE_LIMITS, NOTE_PENDING_MS, noteLine, NoteStore, parseNotes, type NoteRecord } from './notes.ts';
import { droppedEventsDetail, SessionEvents } from './session-events.ts';
import { claudeSessionPath } from './claude-session.ts';
import { deliverInbox, ensureCommunication, isRootHost, jobSummary, knownHosts, monitorHost, postInbox, raiseEvent, waitNotice } from './root.ts';
import { EXTRA_SLOTS_COLLECTION, extraDir, extraMember, extraSlotKey, listExtraSlots, SLOT_SUBJECTS_COLLECTION, updateExtraSlot, type ExtraSlot } from './slots.ts';
import { ensureWorktree, offBranch, removeWorktree, resetWorktree } from './worktrees.ts';
import { clearPause, markQuiet, readPause, type PauseRecord } from './pause.ts';
import { Pools } from './pools.ts';
import { addHoldPin, endSubjectHolds, hasHoldPool, heldMember, inHoldPool, inputHolds, readSlotPins, recordAdoption, recordHold, SLOT_HOLDS_COLLECTION, slotHoldKey, transferHold, type SlotPins, type SubjectHold } from './slot-holds.ts';
import { ageMs, processAlive, processIdentity, sameProcess, readJsonFile, runPath, writeJsonAtomic, type CommandInfo, type ExitInfo, type WrapperInfo } from './runfiles.ts';
import type { Acquired, StateBackend } from './state/types.ts';
import { capabilityProblems, fileStateProblem, openState } from './state/open.ts';
import { startEnvironment } from './env.ts';
import { dueFirings, type TimerFiring } from './triggers.ts';
import { WaitStore } from './waits.ts';

export interface DaemonOptions {
  manifest: Manifest;
  backend: StateBackend;
  log: Logger;
  herdr: Herdr;
  dryRun?: boolean;
  host?: string;
}

/**
 * This host's leader lease. `lapsesAt` is set when a stopping daemon ended its lease by token, so a
 * daemon starting on the same host takes the lease as soon as it lapsed instead of waiting it out.
 */
interface LeaderFile { token: string; pid: number; host: string; acquiredAt: string; lapsesAt?: string }

const HEARTBEAT_STALE_MS = 30_000;
/** How long a live session stopped for a long usage-limit wait has to exit before it is killed. */
const LEAVE_GRACE_MS = 30_000;
const START_GRACE_MS = 60_000;
/**
 * How long another host's run lease may be missing before its run reads as expired: a host taking
 * the lease again after its lifetime leaves the key absent for up to a second plus the retake window.
 */
const LEASE_GAP_GRACE_MS = END_MS + RETAKE_WITHIN_MS;
const MAX_INTERRUPTIONS = 3;
const WAIT_SWEEP_MS = 60_000;
/** How often the daemon lets the state backend remove what has expired. */
const STATE_MAINTENANCE_MS = 10 * 60_000;
const TAB_RETRY_MS = 60_000;
// A dispatch the state backend failed is tried again after this, not on every poll.
const BACKEND_RETRY_MS = 30_000;
// Guard slot leases end within a day.
const DAY_MS = 86_400_000;
const QUOTA_RESUME_RETRY_MS = 60_000;
const QUOTA_RESUME_ATTEMPTS = 3;
export const PROVIDER_AFFINITIES = 'provider-affinities';
const TAB_RECORD_TTL_MS = 7 * 86_400_000;
/** Nudges an idle interactive session gets before the owner is told. */
const IDLE_NUDGES = 2;

/**
 * What an idle session is asked; it is typed into the session as the operator's next message. Unless
 * the session may ask the person itself (`runtime.sessionQuestions`), it is told where a question goes.
 */
export function idleNudgeText(minutes: number, sessionQuestions: boolean): string {
  const ask = sessionQuestions ? '' : ' If you need a decision from the person, do not wait for it here: end the run with a needs-input result that asks it.';
  return `operator: this run has been idle for ${minutes} min without a result. If the work is finished, write your result now. If you are waiting on a subagent or a background task, reply in one line with what you wait for and keep waiting.${ask}`;
}
/** What an idle session that wrote a result the contract rejects is told, so it rewrites it. */
export function invalidResultNudgeText(problems: string[]): string {
  return `operator: your result file ($OPERATOR_RESULT) breaks the result contract, so nothing reads it: ${problems.slice(0, 5).join('; ')}${problems.length > 5 ? `; and ${problems.length - 5} more` : ''}. Rewrite it per operator-contract now; the run ends only when it is valid.`;
}
/** What each host's runs are doing, for the other hosts: one record per host, renewed every minute. */
export const HOST_ACTIVITY_COLLECTION = 'host-activity';
const ROOT_PASS_MS = 30_000;
const STUCK_SWEEP_MS = 5 * 60_000;
const SLOT_PASS_MS = 60_000;
const EXTRAS_READ_MS = 30_000;
/** How long a new on-demand slot is kept before its first job, so the request that made it can queue one. */
const EXTRA_GRACE_MS = 10 * 60_000;
const SLOT_RETRY_MS = 60_000;
const SUBJECT_TAB_TTL_MS = 30 * 86_400_000;
/** How long a retained session gets to end before the next run in its tab; then it is killed. */
const END_SESSION_WAIT_MS = 15_000;
/** How long a pane whose session just ended gets to read as free before the next run is typed in. */
const PANE_SETTLE_MS = 5_000;
/** Polls after which an `unknown` answer nobody asked again no longer counts towards a confirmation. */
const UNKNOWN_STALE_POLLS = 3;
/** How long a tab may stay in use before the owner is told, when `runtime.idleNudge` is off. */
const IN_USE_WARN_MS = 30 * 60_000;
/** Kept tab records are renewed at most this often while their tab is still open. */
const RECORD_REFRESH_MS = 3_600_000;

/** Where a tab to close runs: its pane, the run directory of the session in it, and whether to wait while it is in use. */
interface TabPane { paneId?: string; runDir?: string; guard?: boolean }
/** A tab a later poll closes. */
/** `host`: the host whose herdr holds the tab, the only one that may close it. */
interface TabRecord extends TabPane { tabId: string; jobId: string; since: string; closeAt?: string; refreshedAt?: string; host: string }

/** When a kept tab record was last written or renewed. */
function lastRenewal(value: TabRecord | SubjectTab): number {
  return Date.parse(value.refreshedAt ?? ('updatedAt' in value ? value.updatedAt : value.since));
}

/**
 * The runtime's single active process per project. It holds the leader lease, fires timers, starts
 * queued jobs within their pools, observes running ones through their run directories, and turns
 * each finished run into its follow-on jobs or wait. It never decides anything a skill decides.
 */
/** The lease a host's daemon holds while it leads: one per host once a manifest names hosts. */
export function leaderKey(hostScope: string | undefined): string {
  return hostScope === undefined ? 'leader' : `leader.${hostScope}`;
}

/**
 * How long a job of an operation this host's manifest does not have stays queued once the manifest
 * names hosts: each host loads a changed manifest on its own, so the job may come from one that loaded
 * it first. Longer than the spacing between two restarts; the `control` interval is added to it.
 */
export const UNKNOWN_OPERATION_GRACE_MS = 30 * 60_000;

/** The least time a daemon that has just met such a job - after a start, a pause or a hold - gives its host to load a change. */
const UNKNOWN_OPERATION_RESEEN_MS = 5 * 60_000;

/** When a queued job was last queued: its latest queueing, interruption or scheduled retry, else its creation. */
function queuedSince(job: JobRecord): number {
  return Date.parse(job.history.findLast((entry) => entry.event === 'queued' || entry.event === 'interrupted' || entry.event === 'retry scheduled')?.at ?? job.createdAt);
}

/** How often a daemon reads the orders other hosts left for it. */
const ORDER_PASS_MS = 30_000;

/**
 * Whether `job` is one an earlier slot of the same interval queued and that has not started yet, a
 * wait for its provider included. It does the same work once it starts, so another one behind it would
 * only lengthen the queue. A retry waiting out its delay does not count, nor does a cron, whose slots
 * are times someone chose.
 */
function waitsForSameInterval(job: JobRecord, { workflow, trigger }: TimerFiring, now: Date): boolean {
  if (trigger.kind !== 'every' || job.trigger.kind !== 'timer' || !job.trigger.id.startsWith(`every:${trigger.index}:`)) return false;
  if (job.workflow !== workflow || job.operation !== trigger.run || job.subject !== trigger.subject || !isDeepStrictEqual(job.input, trigger.input)) return false;
  return job.quotaWait !== undefined || !job.notBefore || Date.parse(job.notBefore) <= now.getTime();
}

/** A host's own monitor runs beside the primary's: one at a time on each host, not across them. */
function exclusiveScope(job: JobRecord): string {
  return job.workflow === ROOT_WORKFLOW && job.host !== undefined ? job.host : '';
}

export class Daemon {
  readonly manifest: Manifest;
  readonly backend: StateBackend;
  readonly log: Logger;
  readonly herdr: Herdr;
  readonly dryRun: boolean;
  readonly host: string;
  /** The project's id (tasks.ts): the label a terminal carries, so a task board finds a task's terminals. */
  readonly projectId: string;
  /**
   * Set when the manifest names hosts: each host runs its own daemon, under its own leader lease, and
   * keeps its own provider cooldowns and pause, because its accounts and its restarts are its own.
   */
  private readonly hostScope: string | undefined;
  private legacyLeaderLogged = false;
  readonly jobs: JobStore;
  readonly waits: WaitStore;
  readonly notes: NoteStore;
  readonly events: SessionEvents;
  readonly pools: Pools;
  /** Number of runs this process started; tests use it to prove nothing launched twice. */
  launches = 0;
  /** Set when the daemon stopped to load a changed manifest, so `operator run` exits for its service manager to start it again. */
  restartRequested = false;
  /** The manifest's `control` update, when it has one and this is no dry run. */
  private readonly control: ControlUpdater | undefined;
  private leader: { token: string; renewedAt: number } | undefined;
  // Run leases this daemon ended by token, until they lapse.
  private readonly endingLeases = new EndingLocks();
  /** Live sessions stopped so their task can move to the other engine, by job id: when the stop was sent. */
  private readonly leaving = new Map<string, number>();
  /** Jobs of other hosts whose run lease was found missing, and when, so a brief gap is waited out. */
  private readonly missingLeases = new Map<string, number>();
  private renewing: Promise<void> | undefined;
  private readonly timerMemo = new Map<string, string>();
  private readonly deferred = new Map<string, number>();
  /** Queued jobs of an operation this host's manifest does not have, and when this daemon first met each. */
  private readonly unknownSince = new Map<string, number>();
  /** This host's provider cooldowns as the last poll read them. */
  private cooldownsSeen?: string;
  private readonly renewedAt = new Map<string, number>();
  /** The run lease token this daemon last took per job, ahead of the job record that may not have saved it. */
  private readonly runTokens = new Map<string, string>();
  /** Runs started or adopted here, by run directory, so one whose job another daemon took over is stopped. */
  private readonly localRuns = new Map<string, { jobId: string; attempt: number }>();
  private localRunsScanned = false;
  private readonly notified = new Set<string>();
  /** Notices the root inbox could not take yet, by key; every poll posts them again until it does. */
  private readonly unsent = new Map<string, string>();
  /** Per running job: how many times its agent has been blocked, whether it is now, and whether the root heard of it. */
  private readonly blocked = new Map<string, { episode: number; open: boolean; told: boolean }>();
  /** Interactive sessions seen idle without a result: since when, and how often they were nudged. */
  private readonly idle = new Map<string, { since?: number; nudges: number; warned: boolean; invalid?: string }>();
  private tabsPending = true;
  private readonly tabsWarned = new Set<string>();
  /** Tabs whose close or reuse waits because someone works in them, since when, and whether the owner was told. */
  private readonly inUse = new Map<string, { since: number; warned: boolean; notified: boolean }>();
  /** Panes herdr last reported `unknown` for, and in which poll: a second one in a later poll reads as a shell. */
  private readonly unknownPanes = new Map<string, { first: number; last: number }>();
  /** Counts observation passes, so two answers in one pass never count as two polls. */
  private polls = 0;
  private lastSubjectTabRefresh = 0;
  /** When the close retries run next: every minute, or on the next poll while a pane is being confirmed. */
  private nextTabRetry = 0;
  private lastPoll = 0;
  private lastWaitSweep = 0;
  private stopped = false;
  /** The pause in force at the last check; undefined while running normally. */
  private paused: PauseRecord | undefined;
  /**
   * What the main checkout held at the last check when it was not on the manifest's `base`: no job
   * starts while it is set. Separate from a pause: it is never written to, or cleared from, the state.
   */
  private held: string | undefined;
  private lastRootPass = 0;
  private lastStuckSweep = 0;
  private lastSlotPass = 0;
  private lastExtrasRead = 0;
  private lastHealthRecord = 0;
  private lastHealthSweep = 0;
  private lastOrderPass = Number.NEGATIVE_INFINITY;
  /** The order pass in flight: an update it carries out may take minutes, and no tick waits on it. */
  private ordering: Promise<void> | undefined;
  private lastMaintenance = 0;
  /** The errors this daemon logged, for its health record. */
  private readonly errorTally = new ErrorTally();
  private readonly diskReader = new DiskReader();
  /** The primary's judgement of every host's health records, kept between sweeps. */
  private readonly healthWatch: HealthWatch;
  /** A worker's watch of the primary's health record: only whether it went silent. */
  private readonly primaryWatch: HealthWatch;
  private readonly startedAt = new Date().toISOString();
  /** This host's daemon starts of the last hour, carried from the record the previous daemon left; read at the first record. */
  private recentStarts: string[] | undefined;
  /** When this daemon last could not write its health record. */
  private healthWriteFailedAt: string | undefined;
  private rootWarned = false;
  private offPrimaryWarned = false;
  /** Since when the communication session has read idle, for notice delivery. */
  private readonly rootQuiet: { idleSince?: number } = {};
  /** The on-demand slots as the state last recorded them. */
  private extraSlots: ExtraSlot[] = [];
  /** The slot pins of one dispatch pass, read once by the first job that picks a free member. */
  private passPins: Promise<SlotPins> | undefined;
  private passQueued: JobRecord[] = [];

  constructor(options: DaemonOptions) {
    this.manifest = options.manifest;
    this.backend = options.backend;
    this.log = countingErrors(options.log, this.errorTally);
    this.healthWatch = new HealthWatch(options.backend.docs, this.log);
    this.primaryWatch = new HealthWatch(options.backend.docs, this.log, { silenceOnly: true });
    this.herdr = options.herdr;
    this.dryRun = options.dryRun === true;
    this.host = options.host ?? thisHost();
    this.projectId = projectId(this.manifest.state, this.host);
    this.hostScope = namesHosts(this.manifest) ? this.host : undefined;
    this.jobs = new JobStore(this.backend.docs, this.manifest.runtime.retentionMs);
    this.waits = new WaitStore(this.backend.docs);
    this.notes = new NoteStore(this.backend.docs, this.manifest.runtime.retentionMs);
    this.events = new SessionEvents({ manifest: this.manifest, docs: this.backend.docs, herdr: this.herdr, host: this.host, log: this.log, mine: (host, runDir) => this.mine(host, runDir) });
    this.pools = new Pools(this.manifest, this.backend, this.log, { notify: async (title, body) => { await this.alert(stableId('l', title, body), title, body); }, stopping: () => this.stopped, host: this.host });
    this.control = this.manifest.control && !this.dryRun
      ? new ControlUpdater({
        manifest: this.manifest,
        log: this.log,
        // A stop that came first stays a stop: it exits 0, not with the restart status.
        restart: () => { if (this.stopped) return false; this.restartRequested = true; this.stop(); return true; },
        check: (next) => this.startProblems(next),
        // Read from the state, not this daemon's last poll: a pause asked for while the update ran holds the restart.
        canRestart: async () => !this.stopped && this.held === undefined && !(await readPause(this.backend.docs, this.hostScope)),
      })
      : undefined;
  }

  /** Settles once no order is being carried out; tests wait on it. */
  async ordersIdle(): Promise<void> {
    await this.ordering;
  }

  /** Settles once no control update runs; tests wait on it. */
  async controlIdle(): Promise<void> {
    await this.control?.idle();
  }

  private get leaseTtl(): number { return this.manifest.runtime.leaseTtlMs; }
  /**
   * A run, wrapper or tab of this host: recorded under its name, or - by a daemon from before hosts
   * were named - under the machine's name with its run directory on this disk.
   */
  private mine(host: string | undefined, runDir?: string): boolean {
    if (host === this.host) return true;
    return host === hostname() && runDir !== undefined && runDir !== '' && existsSync(runDir);
  }

  private get leaderKey(): string { return leaderKey(this.hostScope); }
  private get leaderFile(): string { return join(this.manifest.runtime.stateDir, 'leader.json'); }

  /** Runs until stop(): waits for the leader lease, then ticks. */
  async run(): Promise<void> {
    let waitingLogged = false;
    while (!this.stopped && !(await this.acquireLeader())) {
      if (!waitingLogged) { this.log.info('another daemon holds the leader lease; waiting for it', { project: this.manifest.project }); waitingLogged = true; }
      await sleep(Math.max(1000, this.leaseTtl / 3));
    }
    // Stopped while the lease was being taken: give it back now, since the loop below never runs.
    if (this.stopped) { await this.releaseLeader(); return; }
    this.log.info('daemon started', { project: this.manifest.project, host: this.host, state: this.backend.kind, dryRun: this.dryRun, workflows: [...this.manifest.workflows.keys()].join(',') });
    await this.resumeAfterRestart();
    // The lease is renewed on its own clock, so a slow pass cannot outlive it unnoticed.
    const renewal = setInterval(() => {
      this.ensureLeader().catch((error: unknown) => {
        if (error instanceof OperatorError && error.code === 'LEADER_LOST') { this.log.error('leader lease lost; stopping', { error: errorText(error) }); this.stop(); return; }
        this.log.warn('renewing the leader lease failed; retrying', { error: errorText(error) });
      });
    }, Math.max(1000, this.leaseTtl / 3));
    renewal.unref();
    try {
      while (!this.stopped) {
        try {
          await this.tick();
        } catch (error) {
          if (error instanceof OperatorError && error.code === 'LEADER_LOST') throw error;
          this.log.error('tick failed; retrying next tick', { error: errorText(error) });
          // A tick that failed while the health record was due could not write it either: the next record says so.
          if (Date.now() - this.lastHealthRecord >= HEALTH_RECORD_MS) this.healthWriteFailedAt = new Date().toISOString();
        }
        await sleep(this.manifest.runtime.tickMs);
      }
    } finally {
      clearInterval(renewal);
      await this.releaseLeader();
      // What the control update still writes - the record of a restart it asked for - lands before the exit.
      await this.control?.settle();
      this.log.info('daemon stopped', { project: this.manifest.project });
    }
  }

  stop(): void {
    this.stopped = true;
    this.control?.stop();
  }

  /** What `startProblems` finds for the manifest file as it is on disk now, a file that does not parse included. */
  private async diskManifestProblems(): Promise<string[]> {
    let next: Manifest;
    try {
      next = parseManifest(await readFile(this.manifest.path, 'utf8'), this.manifest.path).manifest;
    } catch (error) {
      return [error instanceof ManifestError ? error.problems.join('; ') : errorText(error)];
    }
    return this.startProblems(next);
  }

  /**
   * What `operator run` would refuse at its start with `next`: an env file it cannot read, a state the
   * manifest cannot run on, a backend it cannot open or that lacks what the manifest needs. The backend
   * is the one a fresh start would open, from the environment it would start with - not this daemon's,
   * which still holds what its own env file gave it - and a failure to reach it is a problem too, so a
   * restart never lands on what was not checked.
   */
  private async startProblems(next: Manifest): Promise<string[]> {
    const start = startEnvironment(next.envFile, next.envKeys);
    const file = fileStateProblem(next);
    if (start.problem || file) return [...(start.problem ? [start.problem] : []), ...(file ? [file.message] : [])];
    try {
      return capabilityProblems(next, await openState(next, { env: start.env }).capabilities());
    } catch (error) {
      return [`its state could not be checked: ${errorText(error)}`];
    }
  }

  /** One attempt at the leader lease, serialised against other daemons on this host. */
  async acquireLeader(): Promise<boolean> {
    // Without named hosts one daemon runs everything; with a primary named, it is the primary's.
    if (this.hostScope === undefined && !this.dryRun && this.manifest.primary !== undefined && this.manifest.primary !== this.host) {
      if (!this.offPrimaryWarned) {
        this.offPrimaryWarned = true;
        this.log.warn('this host is not the primary, and the manifest names no other hosts: this daemon stays idle', { primary: this.manifest.primary, host: this.host });
      }
      return false;
    }
    await mkdir(this.manifest.runtime.stateDir, { recursive: true });
    const lockPath = join(this.manifest.runtime.stateDir, 'leader.lock');
    let lock;
    try {
      lock = await open(lockPath, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const holder = Number((await readJsonFile<{ pid: number }>(lockPath).catch(() => undefined))?.pid);
      if (Number.isInteger(holder) && processAlive(holder)) return false;
      await rm(lockPath, { force: true });
      return false;
    }
    try {
      await lock.writeFile(JSON.stringify({ pid: process.pid }));
      return await this.acquireLeaderLocked();
    } finally {
      await lock.close();
      await rm(lockPath, { force: true });
    }
  }

  private async acquireLeaderLocked(): Promise<boolean> {
    const previous = await readJsonFile<LeaderFile>(this.leaderFile);
    if (previous && previous.host === this.host && previous.pid !== process.pid) {
      if (processAlive(previous.pid)) return false;
      // The previous daemon on this host died without releasing; its lease is ours to continue.
      if ((await this.backend.locks.renew(this.leaderKey, previous.token, this.leaseTtl)) === 'renewed') {
        await this.writeLeader(previous.token);
        this.log.info(previous.lapsesAt ? 'took back the leader lease the previous daemon on this host gave back as it stopped' : 'adopted the leader lease of a daemon that stopped without releasing it', { previousPid: previous.pid });
        return true;
      }
    }
    if (previous?.host === this.host && previous.lapsesAt) {
      // The previous daemon here gave the lease back as it stopped: take it once that second passed,
      // rather than reading it as another daemon's and waiting a third of a lease.
      const token = await retakeLock(this.backend.locks, this.leaderKey, this.leaseTtl, `${this.host}:${process.pid}`, Math.max(0, Date.parse(previous.lapsesAt) - Date.now()) + RETAKE_WITHIN_MS, () => this.stopped);
      if (token === undefined && this.stopped) return false;
      if (token === undefined) {
        // Another daemon took it meanwhile: the note is spent, and later attempts wait like any other.
        await rm(this.leaderFile, { force: true });
        return false;
      }
      await this.writeLeader(token);
      this.log.info('took the leader lease the previous daemon on this host gave back as it stopped', { previousPid: previous.pid });
      return true;
    }
    // A daemon of a manifest without hosts places every job anywhere: hosted daemons wait for it to stop.
    if (this.hostScope !== undefined && (await this.backend.locks.exists('leader'))) {
      if (!this.legacyLeaderLogged) { this.log.warn('a daemon without hosts still holds the project\'s leader lease; waiting for it to stop'); this.legacyLeaderLogged = true; }
      return false;
    }
    if (await this.backend.locks.exists(this.leaderKey)) return false;
    const lease = await this.backend.locks.acquire(this.leaderKey, this.leaseTtl, `${this.host}:${process.pid}`);
    if (!lease.acquired) return false;
    await this.writeLeader(lease.token);
    return true;
  }

  private async writeLeader(token: string): Promise<void> {
    this.leader = { token, renewedAt: Date.now() };
    await mkdir(this.manifest.runtime.stateDir, { recursive: true });
    await writeJsonAtomic(this.leaderFile, { token, pid: process.pid, host: this.host, acquiredAt: new Date().toISOString() } satisfies LeaderFile, 0o600);
  }

  /** Renews the leader lease when a third of it has passed; throws LEADER_LOST when it is gone. */
  private async ensureLeader(): Promise<void> {
    if (!this.leader) throw new OperatorError('LEADER_LOST', 'this daemon does not hold the leader lease');
    if (Date.now() - this.leader.renewedAt < this.leaseTtl / 3) return;
    this.renewing ??= this.renewLeader().finally(() => { this.renewing = undefined; });
    await this.renewing;
  }

  private async renewLeader(): Promise<void> {
    if (!this.leader) throw new OperatorError('LEADER_LOST', 'this daemon does not hold the leader lease');
    const outcome = await this.backend.locks.renew(this.leaderKey, this.leader.token, this.leaseTtl);
    if (outcome === 'renewed') { this.leader.renewedAt = Date.now(); return; }
    if (outcome === 'lifetime-exceeded') {
      // Past its lifetime the lease cannot be renewed: end it by token and take it again as soon as
      // it lapsed; a standby that takes it first becomes the leader, and this daemon stops.
      await endOwnedLock(this.backend.locks, this.leaderKey, this.leader.token);
      const token = await retakeLock(this.backend.locks, this.leaderKey, this.leaseTtl, `${this.host}:${process.pid}`, undefined, () => this.stopped);
      if (token !== undefined) { await this.writeLeader(token); this.log.info('leader lease re-acquired after its 24h lifetime'); return; }
      // Stopping anyway: the lease was given back, so there is nothing left to release.
      if (this.stopped) { this.leader = undefined; return; }
    }
    if (outcome === 'lost' && !this.stopped) {
      // Shield drops a lease at the end of its 24h lifetime without always saying so, and a late
      // renewal finds it gone too. Gone is not taken: take it again, and stop only when another
      // daemon holds it now.
      const lease = await this.backend.locks.acquire(this.leaderKey, this.leaseTtl, `${this.host}:${process.pid}`);
      if (lease.acquired) {
        // Stopped while taking it: give it back now, since the run loop may have released already.
        if (this.stopped) { await endOwnedLock(this.backend.locks, this.leaderKey, lease.token); this.leader = undefined; return; }
        await this.writeLeader(lease.token);
        this.log.warn('leader lease was gone at renewal; taken again');
        return;
      }
    }
    this.leader = undefined;
    throw new OperatorError('LEADER_LOST', 'the leader lease was lost; another daemon may be running for this project');
  }

  private async releaseLeader(): Promise<void> {
    if (!this.leader) return;
    try {
      const end = await endOwnedLock(this.backend.locks, this.leaderKey, this.leader.token);
      const previous = await readJsonFile<LeaderFile>(this.leaderFile);
      // Only this leader's own note is touched. A shortened lease is recorded for the daemon that
      // starts next on this host, since it lapses within a second; any other end leaves nothing to take.
      if (previous?.token === this.leader.token) {
        if (end === 'ended') await writeJsonAtomic(this.leaderFile, { ...previous, lapsesAt: new Date(Date.now() + END_MS).toISOString() } satisfies LeaderFile, 0o600);
        else await rm(this.leaderFile, { force: true });
      }
    } catch (error) {
      this.log.warn('could not release the leader lease; it expires by itself', { error: errorText(error) });
    }
    this.leader = undefined;
  }

  /**
   * A pause ends when the service starts again: it exists to let running jobs finish before the
   * service or its host goes down, and a restart is that moment passing. A quota wait was decided
   * by the daemon that queued it, so each is decided again against this manifest and the current
   * cooldowns: a job still pinned to a cooling provider gets the same wait back.
   */
  async resumeAfterRestart(): Promise<void> {
    const pause = await readPause(this.backend.docs, this.hostScope);
    if (pause && (await clearPause(this.backend.docs, this.hostScope))) this.log.info('resumed: a pause ends when the service starts', { pausedSince: pause.since, by: pause.by });
    this.paused = undefined;
    await this.reopenQuotaWaits('quota wait is decided again after the restart');
  }

  /** Lets each queued job's next start decide its quota wait against the current cooldowns. */
  private async reopenQuotaWaits(message: string): Promise<void> {
    for (const job of await this.jobs.list('queued')) {
      if (!job.quotaWait || !job.notBefore) continue;
      const reopened = await this.jobs.update(job.id, (current) => {
        if (current.status !== 'queued' || !current.quotaWait || !current.notBefore) return undefined;
        delete current.notBefore;
        return current;
      });
      if (reopened) this.log.info(message, { job: job.id, provider: job.quotaWait.provider, until: job.quotaWait.until });
    }
  }

  /**
   * A cooldown that changed since the last poll - ended early by `operator cooldown clear`, or a new
   * limit - makes every quota wait decided against the old records stale: a freed provider may be the
   * one a job waits for or the fallback it may move to. Each is decided again, the in-memory deferral
   * of a job any host may run included. The first poll has nothing to compare with, and a run it
   * collected may have queued its wait against a cooldown cleared since, so it decides them too.
   */
  private async noticeCooldowns(): Promise<void> {
    const keys = new Set((['claude', 'codex'] as const).map((provider) => cooldownKey(provider, this.hostScope)));
    const records = (await this.backend.docs.list<QuotaWait>(PROVIDER_COOLDOWNS)).filter((item) => keys.has(item.key));
    const seen = JSON.stringify(records.sort((a, b) => a.key.localeCompare(b.key)));
    if (seen === this.cooldownsSeen) return;
    this.deferred.clear();
    await this.reopenQuotaWaits('quota wait is decided again against the current cooldowns');
    // Only a finished reopening consumes the change: one that failed is retried by the next poll.
    this.cooldownsSeen = seen;
  }

  /** Reads the pause switch, logging each change of it. */
  private async refreshPause(): Promise<void> {
    const pause = await readPause(this.backend.docs, this.hostScope);
    if (pause && pause.since !== this.paused?.since) {
      const running = (await this.runningHere()).length;
      this.log.info('paused: no timer fires and no queued job starts; running jobs finish first', { by: pause.by, reason: pause.reason ?? '', running });
    } else if (!pause && this.paused) {
      this.log.info('resumed', { pausedSince: this.paused.since });
    }
    this.paused = pause;
  }

  /**
   * With a `base` in the manifest, reads which branch the main checkout holds: on another branch or a
   * detached HEAD the scripts it runs and what it would hand out are not the base's, so nothing starts
   * until it is back. Logs each change of it.
   */
  private async refreshHold(): Promise<void> {
    const base = this.manifest.base;
    const found = base === undefined ? undefined : await offBranch(this.manifest.root, base);
    if (found !== undefined && found !== this.held) {
      const running = (await this.runningHere()).length;
      this.log.info('holding: the main checkout is not on the base branch, so no timer fires and no queued job starts; running jobs finish, and jobs start again once it is back', { found, base: base ?? '', running });
    } else if (found === undefined && this.held !== undefined) {
      this.log.info('released: the main checkout is back on the base branch; jobs start again', { base: base ?? '', was: this.held });
    }
    this.held = found;
  }

  async tick(now: Date = new Date()): Promise<void> {
    await this.ensureLeader();
    await this.refreshPause();
    await this.refreshHold();
    // Runs in the background, so a slow update never holds the tick; paused or held, the checkout is left as it is.
    if (this.control && !this.paused && this.held === undefined && !this.stopped) this.control.tick(now.getTime());
    // Orders are explicit, so a pause does not hold them; they run in the background like the update.
    // Only another host gives orders, so a project on one host reads none.
    if (!this.dryRun && this.hostScope !== undefined && !this.stopped && this.ordering === undefined && now.getTime() - this.lastOrderPass >= ORDER_PASS_MS) {
      this.lastOrderPass = now.getTime();
      this.ordering = this.orderPass().catch((error: unknown) => {
        this.log.warn('reading this host\'s orders failed; trying again later', { error: errorText(error) });
      }).finally(() => { this.ordering = undefined; });
    }
    if (!this.paused && this.held === undefined) await this.fireTimers(now);
    if (now.getTime() - this.lastPoll >= this.manifest.runtime.pollMs) {
      this.lastPoll = now.getTime();
      await this.poll(now);
    }
  }

  /** One observation pass without the timer and poll cadence; tests drive the daemon with it. */
  async poll(now: Date = new Date()): Promise<void> {
    this.polls += 1;
    await this.ensureLeader();
    await this.refreshPause();
    await this.refreshHold();
    await this.healthPass(now);
    await this.maintenancePass(now);
    await this.postUnsent();
    const running = await this.jobs.list('running');
    for (const id of this.missingLeases.keys()) if (!running.some((job) => job.id === id)) this.missingLeases.delete(id);
    for (const job of running) {
      try { await this.observe(job, now); } catch (error) { this.log.error('observing a running job failed', { job: job.id, error: errorText(error) }); }
    }
    await this.stopTakenOverRuns(running);
    if (now.getTime() - this.lastExtrasRead >= EXTRAS_READ_MS) {
      this.lastExtrasRead = now.getTime();
      await this.readExtraSlots().catch((error: unknown) => this.log.warn('reading the on-demand slots failed; retrying later', { error: errorText(error) }));
    }
    // A paused or held host loads no changed manifest, so a job it does not know gets another control interval once it is back.
    if (this.paused || this.held !== undefined) this.unknownSince.clear();
    if (this.paused) await this.reportQuiet(this.paused, now);
    else if (this.held === undefined) {
      await this.noticeCooldowns();
      this.passQueued = await this.jobs.list('queued');
      this.passPins = undefined;
      const queuedIds = new Set(this.passQueued.map((job) => job.id));
      for (const id of this.unknownSince.keys()) if (!queuedIds.has(id)) this.unknownSince.delete(id);
      for (const job of this.passQueued) {
        try { await this.dispatch(job, now); } catch (error) { this.log.error('starting a queued job failed', { job: job.id, error: errorText(error) }); }
      }
    }
    await this.notesPass(now).catch((error: unknown) => this.log.warn('the notes pass failed; retrying on the next poll', { error: errorText(error) }));
    if (!this.dryRun) await this.events.deliver(now).catch((error: unknown) => this.log.warn('the events pass failed; retrying on the next poll', { error: errorText(error) }));
    if (now.getTime() - this.lastWaitSweep >= WAIT_SWEEP_MS) {
      this.lastWaitSweep = now.getTime();
      await this.sweepWaits(now);
    }
    if (now.getTime() - this.lastSubjectTabRefresh >= RECORD_REFRESH_MS) {
      this.lastSubjectTabRefresh = now.getTime();
      await this.refreshSubjectTabs(now).catch((error: unknown) => this.log.warn('renewing per-subject tab records failed; retrying later', { error: errorText(error) }));
    }
    if ((this.tabsPending || this.hostScope !== undefined) && now.getTime() >= this.nextTabRetry) {
      await this.retryTabs(now);
    }
    if (!this.dryRun && isRootHost(this.manifest, this.host) && now.getTime() - this.lastRootPass >= ROOT_PASS_MS) {
      this.lastRootPass = now.getTime();
      await this.rootPass(now).catch((error: unknown) => this.log.warn('the root pass failed; retrying later', { error: errorText(error) }));
    }
    if (!this.dryRun && now.getTime() - this.lastSlotPass >= SLOT_PASS_MS) {
      this.lastSlotPass = now.getTime();
      await this.slotPass(now).catch((error: unknown) => this.log.warn('the slot pass failed; retrying later', { error: errorText(error) }));
    }
  }

  /** Keeps the communication session running, hands it the person's notices, and reports stuck jobs. */
  private async rootPass(now: Date): Promise<void> {
    const deps = { manifest: this.manifest, docs: this.backend.docs, herdr: this.herdr, host: this.host, log: this.log };
    if (await this.herdr.available()) {
      this.rootWarned = false;
      await ensureCommunication(deps, { now });
      await deliverInbox(deps, this.rootQuiet, now);
    } else if (!this.rootWarned) {
      this.log.warn('herdr is not reachable; the communication session waits for it');
      this.rootWarned = true;
    }
    const monitor = this.manifest.rootSessions?.monitor;
    if (!monitor || this.paused || this.held !== undefined || now.getTime() - this.lastStuckSweep < STUCK_SWEEP_MS) return;
    this.lastStuckSweep = now.getTime();
    for (const job of await this.jobs.list('queued')) {
      if (job.workflow === ROOT_WORKFLOW) {
        if (job.host !== undefined) await this.unpinStuckMonitor(job, now, monitor.stuckAfterMs);
        continue;
      }
      if (job.notBefore && Date.parse(job.notBefore) > now.getTime()) continue;
      if (job.stuckReported === job.attempt) continue;
      const since = queuedSince(job);
      if (now.getTime() - since < monitor.stuckAfterMs) continue;
      const host = await this.stuckHost(job);
      const raised = await raiseEvent(this.jobs, this.manifest, { name: 'stuck', id: `stuck:${job.id}:${job.attempt}`, subject: job.subject, detail: { job: jobSummary(job, 'queued', job.waitingFor), queuedSince: new Date(since).toISOString() }, ...(host ? { host } : {}) });
      // Recorded on the job, so the attempt is reported once however long it stays queued.
      await this.jobs.update(job.id, (current) => {
        if (current.status !== 'queued' || current.attempt !== job.attempt) return undefined;
        current.stuckReported = current.attempt;
        addHistory(current, 'reported stuck', raised?.id);
        return current;
      });
      if (raised?.created) this.log.info('a job waits past root.monitor.stuckAfter; the monitor looks at it', { job: job.id, operation: job.operation, subject: job.subject, waitingFor: job.waitingFor });
    }
  }

  /**
   * Carries out the orders another host left for this one, oldest first. Each is one of the fixed
   * actions (orders.ts) and carries no command: an update runs the manifest's own control update, a
   * restart stops the daemon so its service manager starts it again. Each is logged with who asked
   * and recorded done or failed with what happened.
   */
  private async orderPass(): Promise<void> {
    for (const order of (await listOrders(this.backend.docs, this.host)).filter((item) => item.status === 'pending')) {
      if (this.stopped) return;
      await this.carryOut(order);
    }
  }

  private async carryOut(order: HostOrder): Promise<void> {
    const docs = this.backend.docs;
    if (!isOrderAction(order.action)) {
      this.log.warn('refused an order with an unknown action', { order: order.id, action: String(order.action), by: order.by });
      await settleOrder(docs, order, 'failed', `refused: ${JSON.stringify(order.action)} is no action; only ${ORDER_ACTIONS.join(', ')} are carried out`);
      return;
    }
    this.log.info('carrying out an order', { order: order.id, action: order.action, by: order.by });
    if (order.action === 'restart') {
      // The service starts again on the manifest on disk: a restart into one it cannot start on would loop.
      const problems = await this.diskManifestProblems();
      // A stop that came while the manifest was checked stays a stop.
      if (this.stopped) {
        await settleOrder(docs, order, 'failed', 'the daemon is stopping; it was not restarted');
        return;
      }
      if (problems.length > 0) {
        await settleOrder(docs, order, 'failed', `refused: the daemon could not start on the manifest on disk (${problems.join('; ')}); it keeps running on the one it loaded`);
        this.log.warn('refused a restart order: the daemon could not start on the manifest on disk', { order: order.id, by: order.by, error: problems.join('; ') });
        return;
      }
      await settleOrder(docs, order, 'done', 'the daemon stopped for its service manager to start it again; running jobs are picked up again');
      this.restartRequested = true;
      this.stop();
      return;
    }
    if (!this.control) {
      await settleOrder(docs, order, 'failed', 'the manifest declares no control update');
      return;
    }
    if (this.held !== undefined) {
      await settleOrder(docs, order, 'failed', `the main checkout is on ${this.held}, not the base ${this.manifest.base ?? ''}; nothing is updated until it is back`);
      return;
    }
    const outcome = await this.control.now(Date.now());
    await settleOrder(docs, order, outcome.ok ? 'done' : 'failed', outcome.result);
    this.log.info('an order was carried out', { order: order.id, action: order.action, by: order.by, ok: outcome.ok, result: outcome.result });
  }

  /**
   * A host's own monitor that has not started within `stuckAfter` - its host paused, held off the
   * base, or gone before its silence was noticed - moves to the primary's monitor, so no event waits
   * on a host that does not take it. The input says where it came from.
   */
  private async unpinStuckMonitor(job: JobRecord, now: Date, stuckAfterMs: number): Promise<void> {
    if (job.notBefore && Date.parse(job.notBefore) > now.getTime()) return;
    const since = Date.parse(job.history.findLast((entry) => entry.event === 'queued' || entry.event === 'interrupted' || entry.event === 'retry scheduled')?.at ?? job.createdAt);
    if (now.getTime() - since < stuckAfterMs) return;
    const from = job.host;
    const moved = await this.jobs.update(job.id, (current) => {
      if (current.status !== 'queued' || current.host !== from) return undefined;
      delete current.host;
      current.input = { ...current.input, runsOn: this.host, movedFrom: from ?? '' };
      addHistory(current, 'moved to the primary', `the monitor of ${from ?? ''} did not start within root.monitor.stuckAfter`);
      return current;
    });
    if (moved) this.log.warn('a host\'s own monitor did not start in time; the primary\'s looks at its event', { job: job.id, from, event: String(job.input['event'] ?? '') });
  }

  /**
   * The host whose own monitor looks at a stuck job: the worker its named workspace member lives on,
   * which alone can read why it does not start there - unless that host went silent, when the
   * primary's monitor hears of it, since a silent host's monitor would never start.
   */
  private async stuckHost(job: JobRecord): Promise<string | undefined> {
    const op = this.operation(job);
    const member = op?.pool && job.member ? this.pools.findMember(op.pool, job.member) : undefined;
    if (member?.host === undefined || member.host === this.manifest.primary) return undefined;
    return (await hostSilent(this.backend.docs, member.host)) ? undefined : member.host;
  }

  /**
   * Lets the state backend remove what has expired every ten minutes. Nothing waits on it, so a failure
   * is logged and tried again at the next mark.
   */
  private async maintenancePass(now: Date): Promise<void> {
    if (!this.backend.maintain || now.getTime() - this.lastMaintenance < STATE_MAINTENANCE_MS) return;
    this.lastMaintenance = now.getTime();
    await this.backend.maintain().catch((error: unknown) => this.log.warn('removing expired state failed; retrying later', { error: errorText(error) }));
  }

  /**
   * Records this host's health every five minutes, and on the primary hands the monitor what the
   * hosts' records show. It runs before the rest of the poll, so a step that fails later never keeps
   * a host from reporting, and whatever the pause: a paused primary still learns of a host gone quiet.
   */
  private async healthPass(now: Date): Promise<void> {
    if (this.dryRun) return;
    let recorded = false;
    if (now.getTime() - this.lastHealthRecord >= HEALTH_RECORD_MS) {
      try {
        await this.recordHealth(now);
        this.lastHealthRecord = now.getTime();
        recorded = true;
      } catch (error) {
        // Tried again in a minute rather than at the next five-minute mark, so one failed write never reads as a silence.
        this.lastHealthRecord = now.getTime() - HEALTH_RECORD_MS + 60_000;
        this.healthWriteFailedAt = now.toISOString();
        this.log.warn('recording this host\'s health failed; retrying in a minute', { error: errorText(error) });
      }
    }
    if (!this.manifest.rootSessions?.monitor || now.getTime() - this.lastHealthSweep < HEALTH_SWEEP_MS) return;
    if (isRootHost(this.manifest, this.host)) {
      this.lastHealthSweep = now.getTime();
      await this.healthSweep(now, recorded).catch((error: unknown) => this.log.warn('judging the hosts\' health failed; retrying later', { error: errorText(error) }));
    } else if (this.manifest.primary !== undefined && monitorHost(this.manifest, this.host) === this.host) {
      this.lastHealthSweep = now.getTime();
      await this.primarySweep(now, this.manifest.primary).catch((error: unknown) => this.log.warn('judging the primary\'s health failed; retrying later', { error: errorText(error) }));
    }
  }

  /**
   * A worker's watch of the primary, which no host would otherwise report: only a silence, since the
   * primary judges the rest of its own record. The worker's own monitor hears of it, and its result
   * reaches the person through the inbox, delivered once the primary is back, and this host's
   * terminal notification meanwhile.
   */
  private async primarySweep(now: Date, primary: string): Promise<void> {
    const record = await this.backend.docs.get<unknown>(HOST_HEALTH_COLLECTION, primary);
    for (const event of await this.primaryWatch.judge(record ? [{ key: primary, value: record.value }] : [], [primary], now)) {
      const raised = await raiseEvent(this.jobs, this.manifest, { ...event, host: this.host });
      if (raised?.created) this.log.warn('the primary has gone quiet; this host\'s monitor looks at it', { primary, event: event.name });
    }
  }

  /** Hands the monitor what the hosts' health records show: a host gone quiet, a disk running full or unreadable, recurring errors, a restart loop. */
  private async healthSweep(now: Date, recorded: boolean): Promise<void> {
    const hosts = namesHosts(this.manifest) ? knownHosts(this.manifest) : [this.host];
    const records = await this.backend.docs.list<unknown>(HOST_HEALTH_COLLECTION);
    // Its own record, just written, needs no second sight: a primary that keeps restarting is judged at once.
    for (const event of await this.healthWatch.judge(records, hosts, now, recorded ? this.host : undefined)) {
      // A host's disk, errors and restarts are read best on that host: its own monitor looks at them.
      // A silent host's monitor would never start, so the primary's looks at a silence.
      const about = typeof event.detail['host'] === 'string' ? event.detail['host'] : undefined;
      const raised = await raiseEvent(this.jobs, this.manifest, { ...event, ...(event.name !== 'host-silent' && about ? { host: about } : {}) });
      if (raised?.created) this.log.warn('a host needs a look; the monitor looks at it', { event: event.name, subject: event.subject });
    }
  }

  /** This host's health for the primary: the runtime's version, its daemon starts, the free space where the project lives, and the errors of the last hour. */
  private async recordHealth(now: Date): Promise<void> {
    if (this.recentStarts === undefined) {
      // Read before anything is written, so daemons that keep failing soon after their start add up to a
      // loop; one that fails before its first poll leaves the record unchanged, which reads as a silence.
      const previous = (await this.backend.docs.get<unknown>(HOST_HEALTH_COLLECTION, this.host))?.value;
      this.recentStarts = [...new Set([...(isHealthRecord(previous) ? previous.starts : []), this.startedAt])];
    }
    this.recentStarts = this.recentStarts.filter((start) => start === this.startedAt || now.getTime() - Date.parse(start) < HEALTH_WINDOW_MS);
    let disk: HostHealth['disk'];
    try {
      disk = await this.diskReader.read(this.manifest.root);
    } catch (error) {
      // A warning, not an error: the record says it, and the monitor hears of it as one event, not two.
      this.log.warn('could not read the free space of the project\'s disk', { error: errorText(error) });
      disk = { error: scrub(errorText(error)) };
    }
    const health: HostHealth = {
      schema: 1,
      host: this.host,
      at: now.toISOString(),
      startedAt: this.startedAt,
      version: RUNTIME_VERSION,
      ...(this.paused ? { paused: this.paused.reason ?? `paused by ${this.paused.by}` } : this.held !== undefined ? { paused: `the main checkout is on ${this.held}, not the base ${this.manifest.base ?? ''}`, offBase: this.held } : {}),
      disk,
      errors: this.errorTally.lastHour(now.getTime()),
      starts: this.recentStarts.filter((start) => now.getTime() - Date.parse(start) < HEALTH_WINDOW_MS),
      ...(this.healthWriteFailedAt && now.getTime() - Date.parse(this.healthWriteFailedAt) < HEALTH_WINDOW_MS ? { writeFailedAt: this.healthWriteFailedAt } : {}),
    };
    await this.backend.docs.replace(HOST_HEALTH_COLLECTION, this.host, health, { ttlMs: HEALTH_TTL_MS });
  }

  /**
   * What the root learns when a job ends: a failure goes to the monitor, a question and the monitor's
   * own outcome to the person. Each is once-only by its key, so writing it again is harmless.
   */
  private async afterEnd(job: JobRecord, status: string, message: string | undefined): Promise<void> {
    if (!this.manifest.rootSessions) return;
    const own = job.workflow === ROOT_WORKFLOW;
    if (status === 'failed' && !own) {
      // The host that recorded the failure looks at it: the one the run ran on, or the daemon that found
      // a lapsed run of a host gone quiet.
      const raised = await raiseEvent(this.jobs, this.manifest, { name: 'failed', id: `failed:${job.id}:${job.attempt}`, subject: job.subject, detail: { job: jobSummary(job, status, message) }, host: this.host });
      // Without a monitor to look at it first, the failure goes to the person directly.
      if (!raised) await postInbox(this.backend.docs, `f:${job.id}:${job.attempt}`, `${jobTitle(job)} failed: ${message ?? 'see the job'} (operator job ${job.id} shows its history)`);
    }
    if (status === 'needs-input') await postInbox(this.backend.docs, `q:${job.id}:${job.attempt}`, waitNotice(jobTitle(job), message ?? 'see the job'));
    else if (own && status !== 'noop') {
      const text = `monitor ${status}${job.subject ? ` on ${job.subject}` : ''}${job.host ? ` (${job.host})` : ''}: ${message ?? 'see the job'}`;
      await postInbox(this.backend.docs, `m:${job.id}:${job.attempt}`, text);
      // A worker's monitor may report the primary itself gone quiet: the inbox waits for the primary,
      // so this host's terminal says it meanwhile.
      if (!isRootHost(this.manifest, this.host)) await this.herdr.notify(`operator: monitor on ${this.host}`, text).catch(() => undefined);
    }
  }

  private async readExtraSlots(): Promise<void> {
    this.extraSlots = await listExtraSlots(this.backend.docs);
    const byPool = new Map<string, WorkspaceMember[]>();
    for (const slot of this.extraSlots) byPool.set(slot.pool, [...(byPool.get(slot.pool) ?? []), extraMember(this.manifest, slot)]);
    this.pools.setExtras(byPool);
  }

  /**
   * Takes an on-demand slot of this host into use before its first run, unless its directory - as this
   * host resolves it - is already a member's or an adopted slot's. This daemon prepares its host's
   * slots one at a time, so two slots added at once can never both get one directory. A refused slot
   * never made its directory, so only its record goes, and the job meant for it fails: no other slot
   * is its to take. Undefined when the member may run; a string when it should wait a moment.
   */
  private async adoptExtraSlot(pool: string, member: WorkspaceMember, job: JobRecord): Promise<string | { fail: string } | undefined> {
    const extra = this.extraSlots.find((slot) => slot.pool === pool && slot.name === member.name);
    if (!extra || extra.adoptedAt) return undefined;
    const declared = [...this.manifest.pools.values()].flatMap((other) => other.kind === 'workspaces'
      ? other.members.filter((candidate) => candidate.cwd === member.cwd && isLocal(candidate, this.host)).map((candidate) => `${other.name}/${candidate.name}`)
      : []);
    const adopted = this.extraSlots.filter((slot) => slot !== extra && slot.adoptedAt && this.slotHere(slot) && extraDir(this.manifest, slot) === member.cwd).map((slot) => `${slot.pool}/${slot.name}`);
    const holder = [...declared, ...adopted][0];
    const key = extraSlotKey(pool, member.name);
    if (holder) {
      await this.backend.docs.delete(EXTRA_SLOTS_COLLECTION, key);
      await this.readExtraSlots();
      this.log.error('refused an on-demand slot: its directory is another slot\'s', { pool, member: member.name, cwd: member.cwd, holder });
      const reason = `on-demand slot ${member.name} was refused: its directory ${member.cwd} is ${holder}'s; add another slot for this task`;
      // Every other job waiting for it fails too: no slot is left that could serve them.
      for (const other of await this.jobs.list('queued')) {
        if (other.id !== job.id && other.member === member.name && this.manifest.workflows.get(other.workflow)?.operations.get(other.operation)?.pool === pool) await this.finishWithoutRun(other, 'failed', reason);
      }
      return { fail: reason };
    }
    const adoptedAt = new Date().toISOString();
    if (!(await updateExtraSlot(this.backend.docs, pool, member.name, (current) => ({ ...current, adoptedAt })))) return { fail: `on-demand slot ${member.name} was removed before its task started` };
    extra.adoptedAt = adoptedAt;
    return undefined;
  }

  /** The host an on-demand slot lives on: its own, or the primary's when it names none. */
  private slotHere(slot: ExtraSlot): boolean {
    if (slot.host !== undefined) return slot.host === this.host;
    return this.hostScope === undefined || this.manifest.primary === this.host;
  }

  /**
   * A managed worktree is created before its first run and reset when its task changes, so each task
   * starts from the current base with no other task's files. Answers why the run waits, if it must.
   */
  private async prepareSlot(pool: string, member: WorkspaceMember, job: JobRecord): Promise<string | { fail: string } | undefined> {
    const adoption = await this.adoptExtraSlot(pool, member, job);
    if (adoption) return adoption;
    const base = this.manifest.base;
    try {
      if ((await ensureWorktree(this.manifest.root, member.cwd, base)) === 'created') this.log.info('created the slot\'s worktree', { pool, member: member.name, cwd: member.cwd, ...(base ? { base } : {}) });
    } catch (error) {
      if (baseUnavailable(error)) {
        this.log.error('could not create the slot\'s worktree: its base is not available', { pool, member: member.name, base: base ?? '', error: errorText(error) });
        return { fail: errorText(error) };
      }
      this.log.error('could not create the slot\'s worktree', { pool, member: member.name, cwd: member.cwd, error: errorText(error) });
      return `workspace ${member.name} could not be created: ${errorText(error)}`;
    }
    const key = extraSlotKey(pool, member.name);
    const last = (await this.backend.docs.get<{ subject: string }>(SLOT_SUBJECTS_COLLECTION, key).catch(() => undefined))?.value;
    if (last && last.subject === job.subject) return undefined;
    if (last) {
      let outcome: { reset: boolean; reason?: string };
      try {
        outcome = await resetWorktree(this.manifest.root, member.cwd, member.worktree?.clean ?? [], base);
      } catch (error) {
        if (baseUnavailable(error)) {
          this.log.error('could not reset the slot for its next task: its base is not available', { pool, member: member.name, base: base ?? '', error: errorText(error) });
          return { fail: errorText(error) };
        }
        outcome = { reset: false, reason: errorText(error) };
      }
      if (outcome.reset) this.log.info('reset the slot for its next task', { pool, member: member.name, from: last.subject, to: job.subject });
      else this.log.warn('the slot keeps its previous task\'s state: resetting it would lose work', { pool, member: member.name, from: last.subject, to: job.subject, reason: outcome.reason });
    }
    await this.backend.docs.replace(SLOT_SUBJECTS_COLLECTION, key, { subject: job.subject, job: job.id, host: this.host, at: new Date().toISOString() }).catch((error: unknown) => {
      this.log.warn('could not record the slot\'s task; its next task may find it unreset', { pool, member: member.name, error: errorText(error) });
    });
    return undefined;
  }

  /**
   * Removes this host's on-demand slots whose task is over - no job queued or running there, no open
   * question on it, no tab of it left - and records what this host's runs are doing for the other hosts.
   */
  private async slotPass(now: Date): Promise<void> {
    await this.recordActivity(now).catch((error: unknown) => this.log.debug('recording this host\'s activity failed', { error: errorText(error) }));
    const mine = this.extraSlots.filter((slot) => this.slotHere(slot) && (slot.dispose || now.getTime() - Date.parse(slot.createdAt) >= EXTRA_GRACE_MS));
    if (mine.length === 0) return;
    const active = [...(await this.jobs.list('queued')), ...(await this.jobs.list('running'))];
    const waits = await this.waits.listOpen({});
    const subjectTabs = (await this.backend.docs.list<SubjectTab>(SUBJECT_TABS_COLLECTION)).map((item) => item.value);
    const tabJobs = await Promise.all((await this.backend.docs.list<TabRecord>(TABS_COLLECTION)).map((item) => this.jobs.get(item.value.jobId)));
    const subjectHolds = (await this.backend.docs.list<SubjectHold>(SLOT_HOLDS_COLLECTION)).map((item) => item.value);
    for (const slot of mine) {
      const inUse = active.some((job) => job.member === slot.name)
        || waits.some((wait) => wait.member === slot.name || (slot.subject !== '' && wait.subject === slot.subject))
        || subjectTabs.some((tab) => tab.member === slot.name)
        || tabJobs.some((job) => job?.member === slot.name)
        // Only a `hold: subject` pool records these: its subject's work there is not over yet.
        || subjectHolds.some((held) => held.pool === slot.pool && held.member === slot.name);
      if (inUse) continue;
      if (!slot.adoptedAt) {
        // Never taken into use, so the directory it names was never its own: only its record goes.
        await this.backend.docs.delete(EXTRA_SLOTS_COLLECTION, extraSlotKey(slot.pool, slot.name));
        this.log.info('removed an on-demand slot that never ran', { pool: slot.pool, member: slot.name, subject: slot.subject });
        continue;
      }
      const outcome = await removeWorktree(this.manifest.root, extraDir(this.manifest, slot), slot.clean).catch((error: unknown) => ({ removed: false, reason: errorText(error) }));
      const key = extraSlotKey(slot.pool, slot.name);
      if (outcome.removed) {
        await this.backend.docs.delete(EXTRA_SLOTS_COLLECTION, key);
        await this.backend.docs.delete(SLOT_SUBJECTS_COLLECTION, key).catch(() => false);
        await this.backend.docs.delete(SLOT_HOLDS_COLLECTION, slotHoldKey(slot.pool, slot.name)).catch(() => false);
        this.log.info('removed an on-demand slot: its task is over', { pool: slot.pool, member: slot.name, subject: slot.subject });
        continue;
      }
      if (slot.blocked === outcome.reason) continue;
      await updateExtraSlot(this.backend.docs, slot.pool, slot.name, (current) => ({ ...current, blocked: outcome.reason ?? 'it would lose work' }));
      this.log.warn('an on-demand slot stays: removing it would lose work', { pool: slot.pool, member: slot.name, reason: outcome.reason });
      if (this.manifest.rootSessions) await postInbox(this.backend.docs, stableId('s', key, outcome.reason ?? ''), `on-demand slot ${slot.name} (${slot.subject}) is done but stays: ${outcome.reason}; push or discard its work, then operator slot remove ${slot.name}`).catch(() => undefined);
    }
  }

  /** A short record of this host's running jobs - pane status and the session's last message - for \`operator activity --hosts\`. */
  private async recordActivity(now: Date): Promise<void> {
    const runs = [];
    for (const job of (await this.jobs.list('running')).filter((candidate) => this.mine(candidate.run?.host, candidate.run?.runDir))) {
      const paneId = job.run?.placement.paneId;
      const status = paneId ? await this.herdr.agentStatus(paneId).catch(() => undefined) : undefined;
      const cwd = (job.run?.slot ? this.pools.member(job.run.slot)?.cwd : undefined) ?? this.manifest.root;
      const transcript = job.claudeSessionId ? claudeSessionPath(cwd, job.claudeSessionId, process.env) : undefined;
      const last = transcript ? lastAssistantMessage(transcript)?.replace(/\s+/g, ' ').slice(0, 300) : undefined;
      runs.push({ job: job.id, workflow: job.workflow, operation: job.operation, subject: job.subject, ...(job.member ? { member: job.member } : {}), startedAt: job.run?.startedAt, ...(status ? { status } : {}), ...(last ? { last } : {}) });
    }
    await this.backend.docs.replace(HOST_ACTIVITY_COLLECTION, this.host, { host: this.host, at: now.toISOString(), runs }, { ttlMs: 10 * 60_000 });
  }

  /**
   * Stops a run of this host whose job no longer records it running here: another daemon found its
   * lease expired - this host lost the state backend for longer than a lease - and requeued it.
   */
  private async stopTakenOverRuns(running: JobRecord[]): Promise<void> {
    if (!this.localRunsScanned) await this.scanLocalRuns();
    for (const job of running) {
      if (job.run?.runDir && this.mine(job.run.host, job.run.runDir)) this.localRuns.set(job.run.runDir, { jobId: job.id, attempt: job.attempt });
    }
    for (const [runDir, local] of this.localRuns) {
      if (running.some((job) => job.id === local.jobId && job.attempt === local.attempt && job.run?.runDir === runDir)) continue;
      this.localRuns.delete(runDir);
      if (!running.some((job) => job.id === local.jobId)) this.runTokens.delete(local.jobId);
      // The run's workspace went with it. A hold left here would keep the member busy for every job
      // this host places there until the daemon restarts, while the lease behind it is long gone.
      if (!running.some((job) => job.id === local.jobId && job.run?.runDir && this.mine(job.run.host, job.run.runDir))) {
        for (const holds of this.pools.held.values()) {
          const hold = holds.get(local.jobId);
          if (hold) await this.pools.release(local.jobId, hold).catch((error: unknown) => this.log.warn('could not give back the workspace of a run another daemon took over', { job: local.jobId, error: errorText(error) }));
        }
      }
      if (await readExit(runDir)) continue;
      // A process id can be reused, so a process is signalled only while the kernel still reports the
      // boot and start time its run recorded; one recorded without them is left alone. The command
      // can outlive its wrapper, so each is stopped on its own.
      let stopped = false;
      const command = await readJsonFile<CommandInfo>(runPath(runDir, 'command'));
      if (command && (await sameProcess(command.pid, command.identity))) {
        signalCommand(command, 'SIGKILL');
        stopped = true;
      }
      const wrapper = await readJsonFile<WrapperInfo>(runPath(runDir, 'wrapper'));
      if (wrapper && (await sameProcess(wrapper.pid, wrapper.identity))) {
        try { process.kill(wrapper.pid, 'SIGTERM'); stopped = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      }
      if (stopped) this.log.warn('stopped a run another daemon took over', { job: local.jobId, attempt: local.attempt });
    }
  }

  /** After a restart: the unfinished runs still alive on this disk, so a taken-over one is stopped too. */
  private async scanLocalRuns(): Promise<void> {
    this.localRunsScanned = true;
    const root = join(this.manifest.runtime.stateDir, 'runs');
    for (const id of await readdir(root).catch(() => [] as string[])) {
      for (const name of await readdir(join(root, id)).catch(() => [] as string[])) {
        if (!/^a\d+$/.test(name)) continue;
        const runDir = join(root, id, name);
        const attempt = Number(name.slice(1));
        if (await readExit(runDir)) continue;
        const wrapper = await readJsonFile<WrapperInfo>(runPath(runDir, 'wrapper'));
        const command = await readJsonFile<CommandInfo>(runPath(runDir, 'command'));
        if (!(wrapper && processAlive(wrapper.pid)) && !(command && processAlive(command.pid))) continue;
        if (!this.localRuns.has(runDir)) this.localRuns.set(runDir, { jobId: id, attempt });
      }
    }
  }

  /** The running jobs this host's pause waits for: its own runs, or every run without hosts. */
  private async runningHere(): Promise<JobRecord[]> {
    return (await this.jobs.list('running')).filter((job) => this.hostScope === undefined || job.run?.host === this.host);
  }

  /**
   * Tells the person something only they can resolve: the terminal's own notification, and a notice in
   * the root inbox, which the communication session relays from whichever host raised it. The same key
   * is one notice; one the inbox refuses is queued and posted again on every poll until it takes it.
   * False only without root sessions, when the terminal did not take the notification: the caller
   * tries again on a later poll.
   */
  private async alert(key: string, title: string, body: string): Promise<boolean> {
    const notified = await this.herdr.notify(title, body).then(() => true, () => false);
    // Without root sessions the terminal's notification is the only channel, so it is what is retried.
    if (!this.manifest.rootSessions) return notified;
    const text = `${title.replace(/^operator: /, '')}: ${body}`;
    try {
      await postInbox(this.backend.docs, key, text);
      this.unsent.delete(key);
      return true;
    } catch (error) {
      // Queued: every later poll posts it until the inbox takes it, so the caller is done with it.
      this.unsent.set(key, text);
      this.log.warn('could not leave a notice for the root session; trying again on the next poll', { notice: key, error: errorText(error) });
      return true;
    }
  }

  /** Posts the notices an earlier poll could not; one the inbox still refuses waits for the next poll. */
  private async postUnsent(): Promise<void> {
    for (const [key, text] of [...this.unsent]) {
      try {
        await postInbox(this.backend.docs, key, text);
        this.unsent.delete(key);
        this.log.info('left a notice for the root session that an earlier poll could not', { notice: key });
      } catch {
        return;
      }
    }
  }

  /** Says once per pause that no job runs any more, in the log and to the owner. */
  private async reportQuiet(pause: PauseRecord, now: Date): Promise<void> {
    if (pause.quietAt || (await this.runningHere()).length > 0) return;
    await markQuiet(this.backend.docs, pause, now, this.hostScope);
    this.paused = { ...pause, quietAt: now.toISOString() };
    const queued = (await this.jobs.list('queued')).length;
    this.log.info('fully paused: no job running; the service or its host can stop now', { queued });
    await this.alert(stableId('p', this.host, pause.since), 'operator: fully paused', `no job running on ${this.host}, ${queued} queued; the service starts them again when it restarts or on operator resume`);
  }

  private async fireTimers(now: Date): Promise<void> {
    let queued: JobRecord[] | undefined;
    for (const firing of dueFirings(this.manifest, now)) {
      const memoKey = `${firing.workflow}:${firing.trigger.index}`;
      if (this.timerMemo.get(memoKey) === firing.triggerId) continue;
      if (firing.trigger.kind === 'every') queued ??= await this.jobs.list('queued');
      const waiting = queued?.find((job) => waitsForSameInterval(job, firing, now));
      if (waiting) {
        this.timerMemo.set(memoKey, firing.triggerId);
        this.log.debug('timer slot skipped: an earlier one still waits to start', { trigger: firing.triggerId, job: waiting.id });
        continue;
      }
      const { id, created } = await enqueue(this.jobs, {
        project: this.manifest.project,
        workflow: firing.workflow,
        operation: firing.trigger.run,
        subject: firing.trigger.subject,
        input: firing.trigger.input,
        trigger: { id: firing.triggerId, name: firing.trigger.kind === 'every' ? `every ${firing.trigger.intervalMs / 1000}s` : `cron ${firing.trigger.schedule.expression}`, kind: 'timer' },
      });
      this.timerMemo.set(memoKey, firing.triggerId);
      if (created) {
        this.log.info('timer fired', { workflow: firing.workflow, operation: firing.trigger.run, trigger: firing.triggerId, job: id });
        this.lastPoll = 0;
      } else {
        this.log.debug('timer slot already enqueued', { trigger: firing.triggerId, job: id });
      }
    }
  }

  private operation(job: JobRecord): OperationSpec | undefined {
    const workflow = this.manifest.workflows.get(job.workflow);
    return workflow?.enabled ? workflow.operations.get(job.operation) : undefined;
  }

  /** Whether a job this host does not know may be one of a manifest another host already loaded. */
  private mayBeNewer(job: JobRecord, now: Date): boolean {
    // A dry run has a store of its own and loads no changed manifest.
    if (this.hostScope === undefined || this.dryRun) return false;
    // The wait counts from when the job was queued, which every host and every restart read alike; a
    // daemon that has just met the job still gives its host a control interval to load a change. No job
    // waits past twice the grace, so restarts, pauses and holds cannot keep it queued for ever.
    const everyMs = this.manifest.control?.everyMs ?? 0;
    const grace = UNKNOWN_OPERATION_GRACE_MS + everyMs;
    const queuedFor = now.getTime() - queuedSince(job);
    if (queuedFor >= 2 * grace) return false;
    const since = this.unknownSince.get(job.id);
    if (since === undefined) {
      this.unknownSince.set(job.id, now.getTime());
      this.log.info('job left queued: this host\'s manifest does not have its operation; another host may have loaded a newer one', { job: job.id, workflow: job.workflow, operation: job.operation });
      return true;
    }
    return queuedFor < grace || now.getTime() - since < Math.max(everyMs, UNKNOWN_OPERATION_RESEEN_MS);
  }

  private async dispatch(queuedJob: JobRecord, now: Date): Promise<void> {
    let job = queuedJob;
    if (job.notBefore && Date.parse(job.notBefore) > now.getTime()) return;
    if ((this.deferred.get(job.id) ?? 0) > now.getTime()) return;
    let op = this.operation(job);
    if (!op) {
      if (this.mayBeNewer(job, now)) return;
      await this.finishWithoutRun(job, 'failed', `operation ${job.workflow}/${job.operation} is not configured or its workflow is disabled`);
      return;
    }
    // A job for another host's workspace is that host's to start; this one leaves it untouched.
    const placement = this.placementHere(job, op);
    if (placement === 'elsewhere') return;
    if (this.dryRun && op.kind !== 'script') {
      const prepared = await prepareRun(this.manifest, job, op, { cwd: this.manifest.root, dryRun: true, attended: op.kind === 'interactive' });
      this.log.info('dry run: would start agent', { job: job.id, operation: job.operation, subject: job.subject, kind: op.kind, placement: op.placement, pool: op.pool, argv: JSON.stringify(prepared.command.argv) });
      await this.finishWithoutRun(job, 'noop', 'dry run: agent not started');
      return;
    }

    if (op.engine !== 'command') {
      const retained = op.tabs === 'per-subject'
        ? (await this.backend.docs.get<SubjectTab>(SUBJECT_TABS_COLLECTION, subjectTabKey(job.workflow, job.subject, job.operation, job.member)))?.value
        : undefined;
      const affinity = op.tabs === 'per-subject' || op.thread === 'per-subject'
        ? (await this.backend.docs.get<{ provider: Provider }>(PROVIDER_AFFINITIES, this.affinityKey(job)))?.value.provider
        : undefined;
      // A Codex operation that may fall back to Claude keeps its conversation in its thread, which the
      // Claude run never touches: its affinity and an idle Codex tab do not pin the next task to Codex.
      const threadOnly = op.fallback === 'claude' && retained?.provider === 'codex' && !retained.sessionId
        && (await this.jobs.get(retained.jobId))?.status !== 'running';
      const conversation = threadOnly ? undefined : retained?.provider ?? (retained?.sessionId ? 'claude' : undefined);
      // A new record may continue a conversation: it is not a new logical task. A `fallback: claude`
      // operation is pinned only by a Codex task its subject tab still runs: its conversation lives in
      // the thread, the Claude run starts afresh, and either answers the same schema, so its own
      // provider, a retry or an earlier start never hold it to Codex.
      const pinned = op.fallback === 'claude' ? conversation
        : job.provider ?? conversation ?? affinity
          ?? (job.attempt > 1 || job.history.some((item) => item.event === 'started') ? op.engine : undefined);
      let provider: Provider = pinned ?? op.engine;
      let cooldown = await coolingProvider(this.backend.docs, provider, now.getTime(), this.hostScope);
      // Only an unpinned task may move to the operation's declared fallback provider.
      if (cooldown && !pinned && op.fallback && op.fallback !== provider) {
        const alternate = await coolingProvider(this.backend.docs, op.fallback, now.getTime(), this.hostScope);
        if (!alternate) { provider = op.fallback; cooldown = undefined; }
        else if (Date.parse(alternate.until) < Date.parse(cooldown.until)) cooldown = alternate;
      }
      // A pinned task waits for its own provider only while that wait is short: once its provider's reset
      // lies more than runtime.pinnedWait past the moment the operation's other engine is free, it moves
      // there without the conversation it was pinned to. A task any host may run moves only when its
      // provider is that far off on every host: another host's accounts may still continue it. A
      // `fallback: claude` task is pinned only by a Codex run its tab still runs, and is left alone.
      let wakeAt: number | undefined;
      const other = pinned && op.fallback && op.fallback !== 'claude'
        ? (pinned === op.engine ? op.fallback : pinned === op.fallback ? op.engine : undefined)
        : undefined;
      if (cooldown && pinned && other) {
        const alternate = await coolingProvider(this.backend.docs, other, now.getTime(), this.hostScope);
        const freeAt = alternate ? Date.parse(alternate.until) : now.getTime();
        const beyond = freeAt + this.manifest.runtime.pinnedWaitMs;
        if (Date.parse(cooldown.until) > beyond && (placement !== 'any' || await this.coolsEverywhere(pinned, beyond, now))) {
          if (alternate) wakeAt = freeAt;
          else {
            const from = pinned;
            // Its Codex thread is part of that conversation whichever way the task moves: a Codex run of a
            // per-subject operation resumes it (codexFallback gives a per-subject tab a per-subject thread).
            await this.backend.docs.delete('threads', this.threadKey(job));
            const moved = await this.jobs.update(job.id, (current) => {
              if (current.status !== 'queued' || current.attempt !== job.attempt) return undefined;
              // Recorded, so a start that waits for its workspace or tab is not moved again on every pass.
              current.provider = other;
              delete current.codexThreadId;
              delete current.claudeSessionId;
              addHistory(current, 'provider switched', `${from} usage limit until ${cooldown!.until}; starts afresh on ${other}`);
              return current;
            });
            if (!moved) return;
            job = moved;
            this.log.info('a started task leaves its provider for a long usage-limit wait and starts afresh on the other engine', { job: job.id, operation: job.operation, subject: job.subject, from, to: other, until: cooldown.until });
            provider = other;
            cooldown = undefined;
          }
        }
      }
      if (cooldown && placement === 'any') {
        // Another host's accounts may be free: this host only stops trying until its own reset.
        this.deferred.set(job.id, Math.min(wakeAt ?? Infinity, Date.parse(cooldown.until)));
        this.log.debug('job waits for this host\'s provider quota', { job: job.id, provider, until: cooldown.until });
        return;
      }
      if (cooldown) {
        await this.jobs.update(job.id, (current) => {
          if (current.status !== 'queued') return undefined;
          // A pinned task that may move once the other engine is free is decided again at that moment.
          current.notBefore = wakeAt !== undefined && wakeAt < Date.parse(cooldown.until) ? new Date(wakeAt).toISOString() : cooldown.until;
          current.waitingFor = `${pinned ?? 'available provider'} usage limit until ${cooldown.until}`;
          current.quotaWait = cooldown;
          if (pinned) current.provider = pinned;
          if (job.waitingFor !== current.waitingFor) addHistory(current, 'quota wait', current.waitingFor);
          return current;
        });
        if (job.quotaWait?.until !== cooldown.until) this.log.info('job waits for provider quota', { job: job.id, provider, until: cooldown.until });
        return;
      }
      op = onProvider(op, provider);
    }

    if (op.exclusive) {
      const busy = (await this.jobs.list('running')).some((other) => other.workflow === job.workflow && other.operation === job.operation && exclusiveScope(other) === exclusiveScope(job));
      if (busy) {
        this.deferred.set(job.id, now.getTime() + this.manifest.runtime.pollMs);
        this.log.debug('exclusive operation already running; waiting', { job: job.id, operation: job.operation });
        return;
      }
    }

    let hold: SlotHold | undefined;
    let cwd = this.manifest.root;
    let herdrWorkspace = this.manifest.herdr.workspace;
    let limitHold: SlotHold | undefined;
    const queue = async (waitingFor: string, retryAfterMs: number): Promise<void> => {
      this.deferred.set(job.id, now.getTime() + retryAfterMs);
      if (job.waitingFor !== waitingFor) {
        this.log.info('job queued', { job: job.id, operation: job.operation, subject: job.subject, reason: waitingFor });
        await this.jobs.update(job.id, (current) => {
          if (current.status !== 'queued' || current.waitingFor === waitingFor) return undefined;
          current.waitingFor = waitingFor;
          addHistory(current, 'waiting', waitingFor);
          return current;
        });
      }
    };
    // A run lease this daemon gave back a moment ago, e.g. for a run that waited for its tab, is free
    // once it lapsed: retry after that second rather than read it as held elsewhere and wait a lease long.
    const lapsing = this.endingLeases.remaining(`run.${job.id}`);
    if (lapsing > 0) { await queue('its run lease is being given back', lapsing); return; }
    if (op.pool) {
      // A job that names no member takes none that holds another subject's unfinished work.
      const pool = this.manifest.pools.get(op.pool);
      const pins = job.member === undefined && op.access !== 'read' && pool?.kind === 'workspaces' ? await this.pinsForPass() : undefined;
      // In a `hold: subject` pool, a subject that holds a member runs there, as if its job named it.
      const named = job.member ?? (pins && pool?.kind === 'workspaces' && pool.hold === 'subject' ? heldMember(pins, op.pool, job.subject) : undefined);
      const decision = await this.pools.acquire(op.pool, job.id, { ...(named ? { member: named } : {}), read: op.access === 'read', subject: job.subject, ...(pins ? { pins } : {}) });
      if (!decision.granted && decision.elsewhere) { this.deferred.set(job.id, now.getTime() + decision.retryAfterMs); return; }
      if (!decision.granted) { await queue(decision.waitingFor, decision.retryAfterMs); return; }
      hold = decision.hold;
      const member = decision.member ?? this.pools.member(hold);
      if (member) { cwd = member.cwd; herdrWorkspace = member.herdr; }
      if (member?.worktree && op.access !== 'read' && !this.dryRun) {
        const waiting = await this.prepareSlot(op.pool, member, job);
        if (typeof waiting === 'object') { await this.pools.release(job.id, hold); await this.finishWithoutRun(job, 'failed', waiting.fail); return; }
        if (waiting) { await this.pools.release(job.id, hold); await queue(waiting, SLOT_RETRY_MS); return; }
      }
      // In a `hold: subject` pool the hold is written before the run starts: a run whose hold could not
      // be written does not start, so its member is never left unheld while the subject works in it.
      if (member && op.access !== 'read' && pool?.kind === 'workspaces' && pool.hold === 'subject' && !(await this.holdForSubject(job, op.pool, member.name))) {
        await this.pools.release(job.id, hold);
        await queue(`the hold of workspace ${member.name} of pool ${op.pool} could not be recorded; the job tries again`, this.manifest.runtime.pollMs);
        return;
      }
    }
    const leaseKey = `run.${job.id}`;
    let lease: Acquired;
    try {
      if (op.limit) {
        const decision = await this.pools.acquire(op.limit, job.id);
        if (!decision.granted) {
          if (hold) await this.pools.release(job.id, hold);
          await queue(decision.waitingFor, decision.retryAfterMs);
          return;
        }
        limitHold = decision.hold;
      }
      lease = await this.backend.locks.acquire(leaseKey, this.leaseTtl, `${this.host}:${job.attempt}`);
    } catch (error) {
      // The state backend failed before the run was recorded: give back what this dispatch holds,
      // or the workspace would read busy for this job until the daemon restarts, and try again later.
      for (const taken of [hold, limitHold]) {
        if (!taken) continue;
        await this.pools.release(job.id, taken).catch((releaseError: unknown) => {
          this.log.warn('releasing part of a run failed; it expires by itself', { job: job.id, error: errorText(releaseError) });
        });
      }
      this.deferred.set(job.id, now.getTime() + BACKEND_RETRY_MS);
      throw error;
    }
    if (!lease.acquired) {
      if (hold) await this.pools.release(job.id, hold);
      if (limitHold) await this.pools.release(job.id, limitHold);
      this.deferred.set(job.id, now.getTime() + this.leaseTtl);
      this.log.warn('run lease is held elsewhere; not starting the job twice', { job: job.id });
      return;
    }
    let exclusiveHold: SlotHold | undefined;
    if (op.exclusive && this.hostScope !== undefined) {
      // Every host reads the same queue, so one shared slot keeps the operation to one run at a time.
      const scope = exclusiveScope(job) ? `.${exclusiveScope(job)}` : '';
      const key = `exclusive.${job.workflow}.${job.operation}${scope}`;
      const giveBack = (): Promise<void> => this.releaseRun(job.id, { attempt: job.attempt, host: this.host, runDir: '', startedAt: '', placement: { kind: 'headless' }, lease: { key: leaseKey, token: lease.token }, ...(hold ? { slot: hold } : {}), ...(limitHold ? { limitSlot: limitHold } : {}) });
      const grant = await this.backend.slots.acquire(key, 1, Math.min(DAY_MS, op.timeoutMs + this.leaseTtl), { global: false }).catch(async (error: unknown) => {
        await giveBack();
        throw error;
      });
      if (!grant.granted) {
        await giveBack();
        this.deferred.set(job.id, now.getTime() + Math.max(this.manifest.runtime.pollMs, grant.retryAfterMs));
        return;
      }
      exclusiveHold = { pool: `exclusive:${job.workflow}/${job.operation}${scope}`, kind: 'limit', key, token: grant.token, global: false };
      this.pools.adopt(job.id, exclusiveHold);
    }
    const pending: JobRun = { ...(op.engine !== 'command' ? { provider: op.engine } : {}), ...(op.contractResult ? { codexContract: true } : {}), attempt: job.attempt, host: this.host, runDir: '', startedAt: now.toISOString(), placement: { kind: 'headless' }, lease: { key: leaseKey, token: lease.token }, ...(hold ? { slot: hold } : {}), ...(limitHold ? { limitSlot: limitHold } : {}), ...(exclusiveHold ? { exclusiveSlot: exclusiveHold } : {}) };
    try {
      const busy = await this.startRun(job, op, pending, cwd, herdrWorkspace);
      if (busy) {
        await this.releaseRun(job.id, pending);
        await queue(busy, this.manifest.runtime.pollMs);
      }
    } catch (error) {
      // Nothing was recorded on the job yet, so nobody else would ever give these back.
      await this.releaseRun(job.id, pending);
      throw error;
    }
  }

  /**
   * The first run of a subject in a member of a `hold: subject` pool starts the subject's hold there.
   * Answers false when the hold could not be written: in doubt the run does not start.
   */
  private async holdForSubject(job: JobRecord, pool: string, member: string): Promise<boolean> {
    try {
      const { hold, created } = await recordHold(this.backend.docs, { pool, member, subject: job.subject, since: new Date().toISOString(), by: this.host, job: job.id });
      if (created) this.log.info('the slot is held for its subject until the subject ends or the slot is released', { pool, member, subject: job.subject, job: job.id });
      // A run placed by a request that named the member leaves another subject's hold as it is.
      else if (hold.subject !== job.subject) this.log.info('the slot keeps the hold of another subject; this run does not take it over', { pool, member, subject: job.subject, held: hold.subject, job: job.id });
      // The pins of this pass were read before the hold: a later job of the subject in this pass goes
      // to this member, waiting for it while it is busy, instead of taking another free one.
      if (hold.subject === job.subject && this.passPins) {
        const pins = await this.passPins.catch(() => undefined);
        if (pins) addHoldPin(pins, hold);
      }
    } catch (error) {
      this.log.warn('could not record the slot hold of a run; the run does not start and its job tries again', { pool, member, subject: job.subject, job: job.id, error: errorText(error) });
      return false;
    }
    return true;
  }

  /** The slot pins of this pass, read once; what adopting members without a record found is recorded. */
  private pinsForPass(): Promise<SlotPins> {
    this.passPins ??= this.readPins();
    return this.passPins;
  }

  private async readPins(): Promise<SlotPins> {
    const { pins, adoption } = await readSlotPins(this.manifest, this.backend.docs, this.passQueued);
    if (adoption.holds.length > 0 || adoption.free.length > 0) {
      const written = await recordAdoption(this.backend.docs, adoption);
      for (const hold of written.holds) this.log.info('rebuilt a slot hold from the last run in it', { pool: hold.pool, member: hold.member, subject: hold.subject, job: hold.job });
      for (const slot of written.free) this.log.info('a slot no unfinished subject holds is free', { pool: slot.pool, member: slot.member });
    }
    return pins;
  }

  /**
   * A subject's end, in `hold: subject` pools: its queued and deferred jobs in the workflow that existed
   * before this result never start, since its slot goes to other work. The result's own requests stay.
   */
  private async cancelEndedJobs(job: JobRecord, subjects: string[], keep: string[]): Promise<void> {
    for (const queued of await this.jobs.list('queued')) {
      if (queued.workflow !== job.workflow || !subjects.includes(queued.subject) || keep.includes(queued.id) || queued.id === job.id) continue;
      if (!inHoldPool(this.manifest, queued.workflow, queued.operation)) continue;
      const reason = `its subject ended (job ${job.id})`;
      const cancelled = await this.jobs.update(queued.id, (current) => {
        if (current.status !== 'queued') return undefined;
        current.status = 'cancelled';
        delete current.waitingFor;
        addHistory(current, 'cancelled', reason);
        return current;
      });
      if (!cancelled) continue;
      this.deferred.delete(queued.id);
      this.log.info('cancelled a queued job of an ended subject', { job: queued.id, operation: queued.operation, subject: queued.subject, by: job.id });
    }
  }

  /** What a result that did not fail does to slot holds: `slotSubject` moves this run's hold, `endSubjects` ends holds. */
  private async applySlotResult(job: JobRecord, run: JobRun, result: OperationResult, nextIds: string[]): Promise<void> {
    const pool = run.slot?.pool ? this.manifest.pools.get(run.slot.pool) : undefined;
    const member = run.slot?.member;
    if (result.slotSubject && result.slotSubject !== job.subject && member && !run.slot?.read && pool?.kind === 'workspaces' && pool.hold === 'subject') {
      try {
        if (await transferHold(this.backend.docs, pool.name, member, job.subject, result.slotSubject, job.id, this.host)) this.log.info('the slot moved to the subject the run named', { pool: pool.name, member, from: job.subject, to: result.slotSubject, job: job.id });
        else this.log.info('the slot is held by another subject; the run\'s slotSubject leaves it as it is', { pool: pool.name, member, to: result.slotSubject, job: job.id });
      } catch (error) { this.log.warn('could not move the slot to the subject the run named; it stays with its subject', { pool: pool.name, member, job: job.id, error: errorText(error) }); }
    }
    if (!result.endSubjects || !hasHoldPool(this.manifest)) return;
    try {
      for (const ended of await endSubjectHolds(this.backend.docs, result.endSubjects)) this.log.info('ended the slot hold of an ended subject; the slot is free for other work', { pool: ended.pool, member: ended.member, subject: ended.subject, job: job.id });
    } catch (error) { this.log.warn('ending the slot holds of ended subjects failed; a later result naming them retries', { job: job.id, error: errorText(error) }); }
    try { await this.cancelEndedJobs(job, result.endSubjects, nextIds); } catch (error) { this.log.warn('cancelling the queued jobs of ended subjects failed; a later result naming them retries', { job: job.id, error: errorText(error) }); }
  }

  /**
   * Where a job may start once the manifest names hosts: `here` when it is bound to one of this
   * host's workspaces, `elsewhere` when to another host's, `any` when any host may take it.
   */
  private placementHere(job: JobRecord, op: OperationSpec): 'here' | 'elsewhere' | 'any' {
    if (this.hostScope === undefined) return 'here';
    // A host's own monitor handles that host's event there and nowhere else.
    if (job.workflow === ROOT_WORKFLOW && job.host !== undefined) return job.host === this.host ? 'here' : 'elsewhere';
    const pool = op.pool ? this.manifest.pools.get(op.pool) : undefined;
    // A primary takes every job no workspace pool binds: discovery, the root's monitor and the like.
    if (pool?.kind !== 'workspaces') return this.manifest.primary ? (this.manifest.primary === this.host ? 'here' : 'elsewhere') : 'any';
    const named = op.pool ? this.pools.findMember(op.pool, job.member) : undefined;
    if (named) return isLocal(named, this.host) ? (named.host === undefined ? 'any' : 'here') : 'elsewhere';
    return pool.members.some((member) => isLocal(member, this.host)) ? 'any' : 'elsewhere';
  }

  /** Starts the run, or answers why it waits: its per-subject tab is in use. */
  private async startRun(job: JobRecord, op: OperationSpec, pending: JobRun, cwd: string, herdrWorkspace: string): Promise<string | undefined> {
    const threadId = job.codexThreadId ?? (op.thread === 'per-subject' ? (await this.backend.docs.get<{ threadId: string }>('threads', this.threadKey(job)))?.value.threadId : undefined);
    const placement = pending.placement;
    const member = pending.slot?.member;
    let kept: SubjectTab | undefined;
    let reuse: { tab?: SubjectTab; retain: boolean; busy?: string; sessionId?: string } | undefined;
    let retain = false;
    if (op.placement === 'herdr') {
      try {
        reuse = op.tabs === 'per-subject' ? await this.reusableTab(job, member) : { retain: false };
        if (reuse.busy) return reuse.busy;
        kept = reuse.tab;
        retain = reuse.retain;
        const tab = kept ?? await openHerdrTab(this.herdr, herdrWorkspace, cwd, jobTitle(job), { projectId: this.projectId, workflow: job.workflow, subject: job.subject });
        if ('degraded' in tab) placement.degraded = tab.degraded;
        else {
          Object.assign(placement, { kind: 'herdr', workspace: tab.workspaceId, tabId: tab.tabId, paneId: tab.paneId });
          // The title is display-only; a refusal must not cost the run its tab.
          await this.herdr.setTitle(tab.paneId, jobTitle(job)).catch((error: unknown) => {
            this.log.warn('herdr refused the pane title; the run keeps its tab', { job: job.id, pane: tab.paneId, error: errorText(error) });
          });
        }
      } catch (error) {
        placement.degraded = `herdr refused the tab: ${errorText(error)}`;
      }
    }
    // The command depends on the placement: an interactive run without its terminal runs as an agent.
    const attended = op.kind === 'interactive' && placement.kind === 'herdr';
    if (op.kind === 'interactive' && !attended) placement.degraded = `${placement.degraded ?? 'no terminal'}; runs as an agent`;
    // A per-subject tab is recorded before anything else can fail, so a failed start cannot leak it.
    // A retained claude tab continues its session; the first run in it starts one under a known id.
    // A session recovered from a replaced tab continues wherever the run lands, a tab-less run included.
    const continued = job.claudeSessionId ?? reuse?.sessionId;
    // A structured-output stand-in answers once: a retry starts fresh rather than resume a half-finished answer.
    let session: { id: string; resume: boolean } | undefined = op.engine === 'claude' && !op.structuredOutput ? { id: continued ?? randomUUID(), resume: Boolean(continued) } : undefined;
    if (retain && placement.kind === 'herdr' && placement.tabId && placement.paneId && placement.workspace) {
      // The wrapper decides whether the session can be resumed: it runs where the session does.
      if (op.engine === 'claude' && kept?.sessionId) session = { id: kept.sessionId, resume: true };
      const now = new Date().toISOString();
      const record: SubjectTab = { ...(op.engine !== 'command' ? { provider: op.engine } : {}), workflow: job.workflow, subject: job.subject, operation: job.operation, ...(member ? { member } : {}), host: this.host, workspaceId: placement.workspace, tabId: placement.tabId, paneId: placement.paneId, ...(session ? { sessionId: session.id } : {}), jobId: job.id, runDir: runDirFor(this.manifest, job), since: kept?.since ?? now, updatedAt: now, refreshedAt: now };
      try {
        await this.backend.docs.replace(SUBJECT_TABS_COLLECTION, subjectTabKey(job.workflow, job.subject, job.operation, member), record, { ttlMs: SUBJECT_TAB_TTL_MS });
        placement.retained = true;
      } catch (error) {
        session = undefined;
        this.log.error('the per-subject tab could not be recorded; this run closes it like a per-job tab', { job: job.id, tab: placement.tabId, error: errorText(error) });
      }
    }
    const retained = placement.retained === true;
    // The holds as this pass read them, so a project's discovery can answer which subjects ended.
    const slotHolds = hasHoldPool(this.manifest) ? inputHolds(await this.pinsForPass()) : undefined;
    // A person's notes about the subject, handed in the run's input and marked once the run started.
    const notes = this.dryRun ? [] : await this.notes.forRun(job).catch((error: unknown) => {
      this.log.warn('could not read the notes of the run\'s subject; it starts without them and a later run takes them', { job: job.id, error: errorText(error) });
      return [] as NoteRecord[];
    });
    const prepared = await prepareRun(this.manifest, job, op, { cwd, dryRun: this.dryRun, attended, ...(slotHolds ? { slotHolds } : {}), ...(notes.length > 0 ? { notes: notes.map((note) => ({ id: note.id, text: note.text ?? '', createdAt: note.createdAt })) } : {}), ...(threadId ? { threadId } : {}), ...(member ? { member } : {}), ...(session ? { session } : {}), ...(retained ? { retain: true } : {}), host: this.host });
    pending.runDir = prepared.runDir;
    const run = pending;
    await this.ensureLeader();
    const started = await this.jobs.update(job.id, (current) => {
      if (current.status !== 'queued' || current.attempt !== job.attempt) return undefined;
      current.status = 'running';
      current.run = run;
      if (run.slot?.member) current.member = run.slot.member;
      if (op.engine !== 'command') current.provider = op.engine;
      if (op.contractResult) current.codexContract = true;
      if (session) current.claudeSessionId = session.id;
      delete current.quotaWait;
      delete current.waitingFor;
      delete current.notBefore;
      addHistory(current, 'started', `${placement.kind}${placement.paneId ? ` ${placement.paneId}` : ''}${placement.degraded ? ` (degraded: ${placement.degraded})` : ''} attempt ${job.attempt}`);
      return current;
    });
    if (!started) {
      await this.releaseRun(job.id, run);
      this.log.info('job changed before it started; not started', { job: job.id });
      return undefined;
    }
    // Logged when a task moves to its fallback provider; a pinned retry on that provider is not a move.
    if (job.provider !== op.engine && (op.contractResult || op.structuredOutput)) this.log.info('job runs on its fallback provider while the configured one is in a usage-limit cooldown', { job: job.id, operation: job.operation, subject: job.subject, provider: op.engine });
    this.localRuns.set(prepared.runDir, { jobId: job.id, attempt: job.attempt });
    if (run.lease) this.runTokens.set(job.id, run.lease.token);
    if (op.engine !== 'command' && (op.tabs === 'per-subject' || op.thread === 'per-subject')) await this.backend.docs.replace(PROVIDER_AFFINITIES, this.affinityKey(job), { provider: op.engine, workflow: job.workflow, subject: job.subject, operation: job.operation }, { ttlMs: SUBJECT_TAB_TTL_MS });
    try {
      if (placement.kind === 'herdr' && placement.paneId) await startInHerdr(this.herdr, placement.paneId, prepared.runDir);
      else await startHeadless(prepared.runDir);
    } catch (error) {
      await this.interrupt(started, `could not start the wrapper: ${errorText(error)}`);
      return undefined;
    }
    this.launches += 1;
    this.deferred.delete(job.id);
    await this.markNotesHanded(job, notes);
    this.renewedAt.set(job.id, Date.now());
    this.log.info('job started', { job: job.id, workflow: job.workflow, operation: job.operation, subject: job.subject, attempt: job.attempt, placement: placement.kind, pane: placement.paneId, member: run.slot?.member, degraded: placement.degraded });
    return undefined;
  }

  private affinityKey(job: JobRecord): string {
    return stableId('pa', job.workflow, job.operation, job.subject, job.member ?? '');
  }

  private threadKey(job: JobRecord): string {
    return stableId('t', job.workflow, job.operation, job.subject);
  }

  /**
   * The kept tab a per-subject run reuses, or why the run waits for it. `retain` is false when the
   * run gets a tab of its own that closes after it, because herdr is not there.
   */
  private async reusableTab(job: JobRecord, member: string | undefined): Promise<{ tab?: SubjectTab; retain: boolean; busy?: string; sessionId?: string }> {
    if (!(await this.herdr.available())) return { retain: false };
    const key = subjectTabKey(job.workflow, job.subject, job.operation, member);
    const kept = (await this.backend.docs.get<SubjectTab>(SUBJECT_TABS_COLLECTION, key))?.value;
    if (!kept) return { retain: true };
    // Another host's tab stays that host's: this run gets a tab of its own that closes after it.
    if (!this.mine(kept.host, kept.runDir)) return { retain: false };
    // One conversation per key: a run still working in the tab is waited for, never forked.
    if (kept.jobId !== job.id && (await this.jobs.get(kept.jobId))?.status === 'running') return { retain: true, busy: `per-subject tab ${kept.tabId} is busy with ${kept.jobId}` };
    // Someone still works in the kept session - the owner after its result, most likely - so the
    // next step waits rather than ending that work.
    const use = await this.tabUse(kept.tabId, kept.paneId, job.id);
    if (use === 'in-use' && (await this.holdsInterruptedSession(job, kept))) return this.replaceTab(job, key, kept, "holds the session of this job's interrupted run");
    if (use === 'in-use' && (await this.holdsRestoredSession(job, kept))) return this.replaceTab(job, key, kept, 'holds a session herdr resumed from before the host restarted, stopped at a dialog');
    if (use === 'gone') {
      await this.backend.docs.delete(SUBJECT_TABS_COLLECTION, key);
      this.log.info('the per-subject tab is gone; opening a new one with a new session', { job: job.id, tab: kept.tabId });
      return { retain: true };
    }
    if (use === 'in-use' || use === 'confirming') return { retain: true, busy: `per-subject tab ${kept.tabId} is in use` };
    if (!(await this.endSession(kept.runDir))) return { retain: true, busy: `per-subject tab ${kept.tabId} still runs a session this host cannot end` };
    // The next wrapper is typed into the pane, so the pane must be back at its shell first.
    const settled = await this.paneSettled(kept.paneId);
    // An agent session no run of ours started holds the pane, typically one herdr restored after a
    // restart: typed there, the wrapper would reach it as a prompt.
    if (settled === 'stray') return this.replaceTab(job, key, kept, 'holds an agent session no run started');
    if (settled === 'busy') return { retain: true, busy: `per-subject tab ${kept.tabId} is not back at its shell` };
    this.log.info('reusing the per-subject tab', { job: job.id, tab: kept.tabId, pane: kept.paneId, session: kept.sessionId });
    return { tab: kept, retain: true };
  }

  /**
   * Whether the busy pane of a kept tab runs the session of this job's own interrupted run: herdr resumes
   * it after a restart, often stopped at a prompt or a dialog, and names it by id. Its wrapper is gone, so
   * the retry continues it in a new tab rather than waiting for it to go idle. Any other session there -
   * or a herdr that does not answer both questions - may be someone's work and keeps the retry waiting.
   */
  private async holdsInterruptedSession(job: JobRecord, kept: SubjectTab): Promise<boolean> {
    const session = job.claudeSessionId ?? kept.sessionId;
    if (kept.jobId !== job.id || !session) return false;
    const lastRun = job.history.findLast((entry) => entry.event === 'started' || entry.event === 'interrupted');
    if (lastRun?.event !== 'interrupted') return false;
    const status = await this.herdr.agentStatus(kept.paneId).catch(() => undefined);
    if (status !== 'working' && status !== 'blocked') return false;
    return (await this.herdr.agentSession(kept.paneId).catch(() => undefined)) === session;
  }

  /**
   * Whether the blocked pane of a kept tab runs the session of an earlier, finished run of the subject
   * from before the host restarted: its wrapper was recorded under an earlier boot, so herdr resumed
   * the session bare, where it typically stops at a dialog (Claude asks how to resume a long session)
   * that nobody answers, and the next run would wait for it forever. It continues the session in a new
   * tab once the pane has been in use for as long as the in-use warning allows (`runtime.idleNudge`):
   * a person who resumed it and stands at a prompt is not cut off at once, though closing the tab
   * ends that turn - the conversation itself continues in the new tab. A wrapper of this boot, one
   * recorded without its identity or on another host, or an earlier run whose record is gone, keeps the
   * next run waiting.
   */
  private async holdsRestoredSession(job: JobRecord, kept: SubjectTab): Promise<boolean> {
    if (kept.jobId === job.id || !kept.sessionId) return false;
    const episode = this.inUse.get(kept.tabId);
    const limit = this.manifest.runtime.idleNudgeMs > 0 ? this.manifest.runtime.idleNudgeMs : IN_USE_WARN_MS;
    if (!episode || Date.now() - episode.since < limit) return false;
    const earlier = await this.jobs.get(kept.jobId);
    if (!earlier || earlier.status === 'running' || earlier.status === 'queued') return false;
    const wrapper = await readJsonFile<WrapperInfo>(runPath(kept.runDir, 'wrapper'));
    if (!wrapper?.identity || !this.mine(wrapper.host, kept.runDir)) return false;
    const boot = processIdentity(process.pid)?.boot;
    if (!boot || boot === wrapper.identity.boot) return false;
    if ((await this.herdr.agentStatus(kept.paneId).catch(() => undefined)) !== 'blocked') return false;
    return (await this.herdr.agentSession(kept.paneId).catch(() => undefined)) === kept.sessionId;
  }

  /** Closes a kept tab no run can use, so the run opens a new one that continues the subject's session. */
  private async replaceTab(job: JobRecord, key: string, kept: SubjectTab, why: string): Promise<{ retain: boolean; busy?: string; sessionId?: string }> {
    try {
      if ((await this.herdr.closeTab(kept.tabId)) === 'closed') this.log.warn(`the per-subject tab ${why}; closed it, and a new tab continues the session`, { job: job.id, tab: kept.tabId, pane: kept.paneId, session: kept.sessionId });
    } catch (error) {
      return { retain: true, busy: `per-subject tab ${kept.tabId} ${why}, and herdr did not close it: ${errorText(error)}` };
    }
    this.inUse.delete(kept.tabId);
    await this.backend.docs.delete(SUBJECT_TABS_COLLECTION, key);
    return { retain: true, ...(kept.sessionId ? { sessionId: kept.sessionId } : {}) };
  }

  /**
   * Ends what a finished run left running in its tab - a retained session - so the tab takes the next
   * run or closes. False when a session may still run that this daemon cannot end: one on another host.
   */
  private async endSession(runDir: string): Promise<boolean> {
    const wrapper = await readJsonFile<WrapperInfo>(runPath(runDir, 'wrapper'));
    if (!wrapper) return true;
    if (!this.mine(wrapper.host, runDir)) return false;
    if (!processAlive(wrapper.pid)) return true;
    // The wrapper forwards the signal to its session and exits when the session does.
    try { process.kill(wrapper.pid, 'SIGTERM'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    const deadline = Date.now() + END_SESSION_WAIT_MS;
    while (processAlive(wrapper.pid) && Date.now() < deadline) await sleep(200);
    if (!processAlive(wrapper.pid)) return true;
    const command = await readJsonFile<CommandInfo>(runPath(runDir, 'command'));
    if (command && processAlive(command.pid)) signalCommand(command, 'SIGKILL');
    try { process.kill(wrapper.pid, 'SIGKILL'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    this.log.warn('a retained session did not end when asked; killed it', { runDir, pid: wrapper.pid });
    return true;
  }

  /**
   * Waits briefly for a pane whose session this daemon just ended to be back at its shell. `stray`
   * when an agent still sits at its prompt there: no wrapper of ours runs it, so nothing this daemon
   * ends will free the pane. A herdr that does not say who holds the pane falls back to the agent
   * status, where `unknown` is a shell: nobody started an agent in the moment since the session ended.
   */
  private async paneSettled(paneId: string): Promise<'shell' | 'busy' | 'stray'> {
    const deadline = Date.now() + PANE_SETTLE_MS;
    for (;;) {
      const shell = await this.herdr.atShell(paneId).catch(() => undefined);
      if (shell === true) return 'shell';
      const status = await this.herdr.agentStatus(paneId).catch(() => undefined);
      if (shell === undefined && (status === 'idle' || status === 'done' || status === 'unknown')) return 'shell';
      if (Date.now() >= deadline) return shell === false && (status === 'idle' || status === 'done') ? 'stray' : 'busy';
      await sleep(200);
    }
  }

  /** A question on a subject whose work is over will never be answered: its wait ends with it. */
  private async endSubjectWaits(job: JobRecord, subjects: string[]): Promise<void> {
    for (const wait of await this.waits.listOpen({ workflow: job.workflow })) {
      if (!subjects.includes(wait.subject)) continue;
      try {
        if (await this.waits.close(wait.id, 'ended', job.id)) this.log.info('the wait of an ended subject closed unanswered', { wait: wait.id, job: wait.jobId, on: wait.on, subject: wait.subject });
      } catch (error) {
        this.log.warn('could not end the wait of an ended subject; a later result naming the subject retries', { wait: wait.id, subject: wait.subject, error: errorText(error) });
      }
    }
  }

  /**
   * Hands a kept tab to the close retries and drops it from the registry. It enters the retries
   * first, so a failure between the two leaves it in one of them; the retries close it once nobody
   * works in it.
   */
  private async retireSubjectTab(key: string, value: SubjectTab): Promise<void> {
    await this.closeKeptTabLater(value);
    await this.backend.docs.delete(SUBJECT_TABS_COLLECTION, key);
  }

  /** Enters a kept tab in the close retries, which close it once nobody works in it. */
  private async closeKeptTabLater(value: SubjectTab): Promise<void> {
    const now = new Date().toISOString();
    await this.backend.docs.replace(TABS_COLLECTION, value.tabId, { tabId: value.tabId, jobId: value.jobId, since: now, refreshedAt: now, paneId: value.paneId, runDir: value.runDir, guard: true, host: value.host } satisfies TabRecord, { ttlMs: TAB_RECORD_TTL_MS });
    this.tabsPending = true;
    this.nextTabRetry = 0;
  }

  /**
   * A run that asks its question on another subject - one started on a schedule asking about the
   * item it found - is answered under that subject. Its kept tab, with the session and the
   * Codex thread in it, moves there, so the answer continues the session that asked rather than
   * opening a new one. A tab that subject kept from earlier work goes to the close retries; one a run
   * still works in stays, and the answer waits for that run there, one conversation per key.
   * Until the asking record is gone nothing is closed, and a failure before then puts back what the
   * move changed, so the answer opens a new tab as it would without the move.
   */
  private async moveSubjectTab(job: JobRecord, member: string | undefined, subject: string): Promise<void> {
    const from = subjectTabKey(job.workflow, job.subject, job.operation, member);
    const kept = (await this.backend.docs.get<SubjectTab>(SUBJECT_TABS_COLLECTION, from))?.value;
    const to = subjectTabKey(job.workflow, subject, job.operation, member);
    const found = (await this.backend.docs.get<SubjectTab>(SUBJECT_TABS_COLLECTION, to))?.value;
    if (!kept && found?.jobId === job.id) {
      // The same result handled again after the move: collecting it wrote the asking thread back.
      await this.backend.docs.delete('threads', this.threadKey(job));
      return;
    }
    if (!kept || kept.jobId !== job.id) return;
    const earlier = found && found.tabId !== kept.tabId ? found : undefined;
    if (earlier && (await this.jobs.get(earlier.jobId))?.status === 'running') {
      this.log.info('the question was asked on a subject whose tab a run still works in; the answer continues there', { job: job.id, subject, tab: earlier.tabId, run: earlier.jobId });
      return;
    }
    const threadFrom = this.threadKey(job);
    const threadTo = this.threadKey({ ...job, subject });
    const thread = (await this.backend.docs.get<{ threadId: string; updatedAt: string }>('threads', threadFrom))?.value;
    const threadBefore = thread ? (await this.backend.docs.get<{ threadId: string; updatedAt: string }>('threads', threadTo))?.value : undefined;
    try {
      if (thread) await this.backend.docs.replace('threads', threadTo, thread, { ttlMs: 30 * 86_400_000 });
      await this.backend.docs.replace(SUBJECT_TABS_COLLECTION, to, { ...kept, subject, updatedAt: new Date().toISOString() }, { ttlMs: SUBJECT_TAB_TTL_MS });
      await this.backend.docs.delete(SUBJECT_TABS_COLLECTION, from);
    } catch (error) {
      // Two records naming one tab would let the asking subject's next run take the answer's session.
      await (found ? this.backend.docs.replace(SUBJECT_TABS_COLLECTION, to, found, { ttlMs: SUBJECT_TAB_TTL_MS }) : this.backend.docs.delete(SUBJECT_TABS_COLLECTION, to)).catch(() => undefined);
      if (thread) await (threadBefore ? this.backend.docs.replace('threads', threadTo, threadBefore, { ttlMs: 30 * 86_400_000 }) : this.backend.docs.delete('threads', threadTo)).catch(() => undefined);
      throw error;
    }
    if (earlier) await this.closeKeptTabLater(earlier).catch((error: unknown) => this.log.warn('could not hand the subject\'s earlier tab to the close retries; it stays open', { job: job.id, subject, tab: earlier.tabId, error: errorText(error) }));
    if (thread) await this.backend.docs.delete('threads', threadFrom).catch((error: unknown) => this.log.warn('could not forget the asking subject\'s Codex thread after moving it', { job: job.id, error: errorText(error) }));
    this.log.info('the question was asked on another subject; its tab and session move there for the answer', { job: job.id, from: job.subject, to: subject, tab: kept.tabId, ...(earlier ? { closing: earlier.tabId } : {}) });
    // Display only: a terminal still labelled with the subject it came from costs the move nothing.
    await this.herdr.setTags?.(kept.paneId, { subject })?.catch((error: unknown) => this.log.warn('could not label the moved tab with its new subject', { job: job.id, tab: kept.tabId, error: errorText(error) }));
  }

  /**
   * Closes the per-subject tabs of subjects a result named as ended and forgets their sessions and
   * Codex threads. A tab a run or a person still works in moves to the close retries, which close it
   * once that work is over.
   */
  private async endSubjects(job: JobRecord, subjects: string[]): Promise<void> {
    for (const { key, value } of await this.backend.docs.list<SubjectTab>(SUBJECT_TABS_COLLECTION)) {
      if (value.workflow !== job.workflow || !subjects.includes(value.subject)) continue;
      try {
        await this.retireSubjectTab(key, value);
        this.log.info('the tab of an ended subject closes once nobody works in it', { subject: value.subject, operation: value.operation, tab: value.tabId });
      } catch (error) {
        this.log.warn('could not end a subject\'s tab; a later result naming the subject retries', { subject: value.subject, tab: value.tabId, error: errorText(error) });
      }
    }
    for (const { key, value } of await this.backend.docs.list<{ workflow: string; subject: string }>(PROVIDER_AFFINITIES)) {
      if (value.workflow === job.workflow && subjects.includes(value.subject)) await this.backend.docs.delete(PROVIDER_AFFINITIES, key);
    }
    const workflow = this.manifest.workflows.get(job.workflow);
    for (const op of workflow?.operations.values() ?? []) {
      if ((op.fallback === 'codex' ? codexFallback(op) : op).thread !== 'per-subject') continue;
      for (const subject of subjects) {
        await this.backend.docs.delete('threads', stableId('t', job.workflow, op.name, subject)).catch((error: unknown) => {
          this.log.warn('could not forget an ended subject\'s Codex thread', { subject, operation: op.name, error: errorText(error) });
        });
      }
    }
  }

  private async observe(job: JobRecord, now: Date): Promise<void> {
    const run = job.run;
    if (!run) { await this.interrupt(job, 'running without a run record'); return; }
    if (!this.mine(run.host, run.runDir)) {
      if (run.lease && (await this.backend.locks.exists(run.lease.key))) { this.missingLeases.delete(job.id); return; }
      // A host taking its run lease again after the lease's lifetime leaves the key briefly absent:
      // the run reads as expired only once the key stayed missing longer than that.
      const missingSince = this.missingLeases.get(job.id);
      if (run.lease && (missingSince === undefined || now.getTime() - missingSince < LEASE_GAP_GRACE_MS)) {
        if (missingSince === undefined) this.missingLeases.set(job.id, now.getTime());
        return;
      }
      this.missingLeases.delete(job.id);
      // Taking the lease first fences the run: its host cannot take it again and keep running the
      // attempt this daemon requeues; a host that took it back meanwhile keeps its run.
      const fence = run.lease ? await this.backend.locks.acquire(run.lease.key, this.leaseTtl, `${this.host}:fence`) : undefined;
      if (fence && !fence.acquired) return;
      try {
        await this.interrupt(job, `run lease from host ${run.host} expired`);
      } finally {
        if (fence?.acquired && run.lease && (await endOwnedLock(this.backend.locks, run.lease.key, fence.token)) === 'ended') this.endingLeases.ended(run.lease.key);
      }
      return;
    }
    const exit = await readExit(run.runDir);
    if (exit) { await this.finish(job, run, exit); return; }
    const wrapper = await readJsonFile<WrapperInfo>(runPath(run.runDir, 'wrapper'));
    const heartbeatAge = await ageMs(runPath(run.runDir, 'heartbeat'));
    const starting = now.getTime() - Date.parse(run.startedAt) < START_GRACE_MS;
    const beating = heartbeatAge === undefined ? starting : heartbeatAge < HEARTBEAT_STALE_MS;
    if (wrapper && processAlive(wrapper.pid) && beating) {
      await this.leaveLongLiveWait(job, run, now);
      const waiting = await this.observeQuota(job, run, now);
      const observed = { ...job };
      if (waiting) observed.quotaWait = waiting; else delete observed.quotaWait;
      await this.keepAlive(observed, run);
      return;
    }
    if (!wrapper && starting) return;
    const lateExit = await readExit(run.runDir);
    if (lateExit) { await this.finish(job, run, lateExit); return; }
    await this.interrupt(job, wrapper ? `wrapper process ${wrapper.pid} is gone` : 'the wrapper never started');
  }

  private async keepAlive(job: JobRecord, run: JobRun): Promise<void> {
    if (run.limitSlot && !this.pools.held.get(run.limitSlot.pool)?.has(job.id)) this.pools.adopt(job.id, run.limitSlot);
    if (run.exclusiveSlot && !this.pools.held.get(run.exclusiveSlot.pool)?.has(job.id)) this.pools.adopt(job.id, run.exclusiveSlot);
    if (run.slot && !this.pools.held.get(run.slot.pool)?.has(job.id)) {
      this.pools.adopt(job.id, run.slot);
      this.log.info('resumed observing a running job', { job: job.id, operation: job.operation, subject: job.subject, pane: run.placement.paneId });
    }
    // Its pane is read every poll, so a question or a dialog reaches the person without waiting for the renewal.
    if (run.placement.paneId && !job.quotaWait) await this.watchPane(job, run.placement.paneId, run.runDir);
    if (Date.now() - (this.renewedAt.get(job.id) ?? 0) < this.leaseTtl / 3) return;
    this.renewedAt.set(job.id, Date.now());
    const changes: Partial<JobRun> = {};
    if (run.lease) {
      const key = run.lease.key;
      const held = this.runTokens.get(job.id) ?? run.lease.token;
      const outcome = await this.backend.locks.renew(key, held, this.leaseTtl);
      if (outcome === 'lifetime-exceeded') {
        // Past its lifetime: end it by token and take it again as soon as it lapsed, marked as being
        // given back meanwhile, so the gap never reads as an expired run.
        if ((await endOwnedLock(this.backend.locks, key, held)) === 'ended') this.endingLeases.ended(key);
        const token = await retakeLock(this.backend.locks, key, this.leaseTtl, `${this.host}:${job.attempt}`, undefined, () => this.stopped);
        if (token !== undefined) { changes.lease = { key, token }; this.runTokens.set(job.id, token); }
        else this.log.warn('run lease past its lifetime could not be taken again', { job: job.id });
      } else if (outcome !== 'renewed') {
        const lease = await this.backend.locks.acquire(key, this.leaseTtl, `${this.host}:${job.attempt}`);
        if (lease.acquired) { changes.lease = { key, token: lease.token }; this.runTokens.set(job.id, lease.token); }
        // Held by another daemon taking the run over: once it requeues the job, the pass over this
        // host's runs stops this one.
        else this.log.warn('run lease is held by another daemon', { job: job.id });
      }
    }
    if (run.slot) {
      const renewed = await this.pools.renew(job.id, run.slot);
      if (renewed.token !== run.slot.token) changes.slot = renewed;
    }
    if (Object.keys(changes).length > 0) {
      const updated = await this.jobs.update(job.id, (current) => (current.status === 'running' && current.run ? { ...current, run: { ...current.run, ...changes } } : undefined));
      const lease = changes.lease;
      if (lease && updated?.run?.lease?.token !== lease.token) {
        // The job ended meanwhile, so nothing renews the new lease: give it back rather than leave it to its TTL.
        await endOwnedLock(this.backend.locks, lease.key, lease.token);
        this.log.info('gave back a run lease taken again for a job that ended meanwhile', { job: job.id });
      }
    }
  }

  /**
   * A blocked pane is the owner's to answer. An interactive session that ended its turn without a
   * result reads the same from outside whether it waits on its own background work or stopped
   * short, so after `idleNudge` it is asked to write its result or say what it waits for; a second
   * silence nudges again, and a third tells the owner. Waiting is fine; stopping short is not. A
   * session whose turn ended on an error is told to the owner as blocked, and nudged as an idle one:
   * it waits for a typed message, which a dialog does not take.
   */
  private async watchPane(job: JobRecord, paneId: string, runDir: string): Promise<void> {
    const status = await this.herdr.agentStatus(paneId, { error: true }).catch(() => undefined);
    await this.watchBlocked(job, paneId, status === 'error' ? 'blocked' : status);
    const limit = this.manifest.runtime.idleNudgeMs;
    if (limit <= 0 || this.operation(job)?.kind !== 'interactive') return;
    // A session whose result is written is handing it over, not stopping short.
    if (await resultWritten(runPath(runDir, 'result'))) { this.idle.delete(job.id); return; }
    const state = this.idle.get(job.id) ?? { nudges: 0, warned: false };
    this.idle.set(job.id, state);
    if (status !== 'done' && status !== 'idle' && status !== 'error') { delete state.since; return; }
    // A result the contract rejects is told at once, once per distinct set of problems, whatever the
    // idle nudges already spent: the session believes it is done, and only its rewrite ends the run.
    // One it ignores falls back to the idle nudges and the owner's notification below.
    const problems = await resultProblems(runPath(runDir, 'result'), job.subject);
    if (problems && state.invalid !== problems.join('; ')) {
      const key = problems.join('; ');
      state.invalid = key;
      state.since = Date.now();
      if (state.nudges >= IDLE_NUDGES) state.nudges = IDLE_NUDGES - 1;
      state.warned = false;
      this.log.warn('an idle session wrote a result the contract rejects; asked it to rewrite it', { job: job.id, pane: paneId, problems: key });
      await this.herdr.runInPane(paneId, invalidResultNudgeText(problems)).catch((error: unknown) => {
        this.log.warn('could not nudge an idle session', { job: job.id, pane: paneId, error: errorText(error) });
      });
      return;
    }
    const now = Date.now();
    if (state.since === undefined) { state.since = now; return; }
    if (now - state.since < limit) return;
    const minutes = Math.round((now - state.since) / 60_000);
    if (state.nudges < IDLE_NUDGES) {
      state.nudges += 1;
      state.since = now;
      this.log.info('nudged an idle session that has no result yet', { job: job.id, pane: paneId, idleMinutes: minutes, nudge: state.nudges });
      await this.herdr.runInPane(paneId, idleNudgeText(minutes, this.manifest.runtime.sessionQuestions)).catch((error: unknown) => {
        this.log.warn('could not nudge an idle session', { job: job.id, pane: paneId, error: errorText(error) });
      });
      return;
    }
    if (state.warned) return;
    this.log.warn('an idle session still has no result after being nudged', { job: job.id, pane: paneId, nudges: state.nudges });
    // Told once the root inbox holds it; until then a later poll tries again.
    state.warned = await this.alert(stableId('i', job.id, String(job.attempt)), `operator: ${jobTitle(job)} is idle`, `its session in pane ${paneId} has no result after ${state.nudges} nudges; it stopped short or waits on something only a person can give`);
  }

  /**
   * A blocked agent waits on a person, and the runtime never answers it: each time it becomes blocked,
   * the person hears of it through the terminal and the root inbox, with what it asks when the terminal
   * says. A notice the inbox could not take is posted again on the next poll.
   */
  private async watchBlocked(job: JobRecord, paneId: string, status: string | undefined): Promise<void> {
    const state = this.blocked.get(job.id) ?? { episode: 0, open: false, told: false };
    this.blocked.set(job.id, state);
    // A read that failed says nothing: the episode stays as it was, so one prompt is one notice.
    if (status === undefined) return;
    if (status !== 'blocked') { state.open = false; return; }
    const fresh = !state.open;
    if (fresh) { state.open = true; state.episode += 1; state.told = false; }
    if (state.told) return;
    const detail = await this.herdr.agentDetail?.(paneId).catch(() => undefined);
    if (fresh) this.log.warn('agent pane is blocked; the runtime never answers it', { job: job.id, pane: paneId, detail });
    state.told = await this.alert(stableId('b', job.id, String(job.attempt), String(state.episode), detail ?? ''),
      `operator: ${jobTitle(job)} is blocked`,
      `${detail ? `it asks: ${detail}; ` : ''}its session waits in pane ${paneId}${job.member ? ` (${job.member})` : ''}; answer it there - the runtime never answers a prompt`);
  }

  /** Whether `provider` cools down past `beyond` on every other host this manifest names. */
  private async coolsEverywhere(provider: Provider, beyond: number, now: Date): Promise<boolean> {
    for (const host of declaredHosts(this.manifest)) {
      if (host === this.host) continue;
      const cooling = await coolingProvider(this.backend.docs, provider, now.getTime(), host);
      if (!cooling || Date.parse(cooling.until) <= beyond) return false;
    }
    return true;
  }

  /**
   * A live session waiting for a usage-limit reset further away than runtime.pinnedWait, while its
   * operation's other engine is free, is stopped. Its run then ends the usual way, with its quota
   * evidence: the task is requeued without spending a retry and its next start moves it to the other
   * engine (requeueQuota, dispatch), and only then are its workspace and tab given back. A session that
   * ignores the stop is killed after a grace period. What it left in the workspace stays for that run.
   */
  private async leaveLongLiveWait(job: JobRecord, run: JobRun, now: Date): Promise<void> {
    if (!job.quotaWait) return;
    const op = this.operation(job);
    const provider = job.provider ?? op?.engine;
    const other: Provider | undefined = op?.fallback && op.fallback !== 'claude' && op.engine !== 'command'
      ? (provider === op.engine ? op.fallback : provider === op.fallback ? op.engine : undefined)
      : undefined;
    if (!other || Date.parse(job.quotaWait.until) - now.getTime() <= this.manifest.runtime.pinnedWaitMs) return;
    if (await coolingProvider(this.backend.docs, other, now.getTime(), this.hostScope)) return;
    if (this.placementHere(job, op!) === 'any' && !(await this.coolsEverywhere(provider as Provider, now.getTime() + this.manifest.runtime.pinnedWaitMs, now))) return;
    if (await resultWritten(runPath(run.runDir, 'result'))) return;
    if (!(await readJsonFile<QuotaWait>(runPath(run.runDir, 'quota')))) return;
    const command = await readJsonFile<CommandInfo>(runPath(run.runDir, 'command'));
    if (!command || !processAlive(command.pid)) return;
    const since = this.leaving.get(job.id);
    if (since === undefined) {
      this.leaving.set(job.id, now.getTime());
      signalCommand(command, 'SIGTERM');
      this.log.info('stopping a live session that waits for a long usage-limit reset; its task moves to the other engine', { job: job.id, operation: job.operation, subject: job.subject, from: provider, to: other, until: job.quotaWait.until });
    } else if (now.getTime() - since >= LEAVE_GRACE_MS) {
      signalCommand(command, 'SIGKILL');
    }
  }

  /** Keeps a quota-limited live session in place; only a safe, idle pane receives continuation. */
  private async observeQuota(job: JobRecord, run: JobRun, now: Date): Promise<QuotaWait | undefined> {
    if (await resultWritten(runPath(run.runDir, 'result'))) return undefined;
    const evidence = await readJsonFile<QuotaWait>(runPath(run.runDir, 'quota'));
    if (!evidence) return undefined;
    const resumePath = runPath(run.runDir, 'quotaResume');
    let resume = await readJsonFile<QuotaResume>(resumePath);
    if (resume?.id === evidence.id && resume.state === 'sent') return undefined;
    const quota = await rememberQuota(this.backend.docs, evidence, this.hostScope);
    // The run owns its evidence id even when another run already cached this provider window.
    const wait = { ...quota, id: evidence.id };
    if (job.quotaWait?.id !== wait.id || job.quotaWait.until !== wait.until) {
      await this.jobs.update(job.id, (current) => {
        if (current.status !== 'running' || current.attempt !== job.attempt) return undefined;
        current.quotaWait = wait;
        addHistory(current, 'quota wait', `${wait.provider} until ${wait.until}; session retained`);
        return current;
      });
      this.log.info('session waits for provider quota', { job: job.id, provider: wait.provider, until: wait.until, pane: run.placement.paneId });
    }
    if (now.getTime() < Date.parse(wait.until)) return wait;
    if (!run.placement.paneId || this.operation(job)?.kind !== 'interactive') return undefined;
    const status = await this.herdr.agentStatus(run.placement.paneId).catch(() => undefined);
    if (status !== 'working' && status !== 'idle' && status !== 'done') {
      const reason = `quota reset passed; pane ${status ?? 'unreachable'} needs attention`;
      if (job.waitingFor !== reason) {
        await this.jobs.update(job.id, (current) => {
          if (current.status !== 'running' || current.attempt !== job.attempt) return undefined;
          current.waitingFor = reason;
          return current;
        });
        this.log.warn('quota reset passed but the pane cannot be continued safely', { job: job.id, pane: run.placement.paneId, status: status ?? 'unreachable' });
        await this.alert(stableId('q', job.id, String(job.attempt), reason), `operator: ${jobTitle(job)} needs attention`, `${reason}; the session remains open in its pane and no prompt was answered`);
      }
      return wait;
    }
    const markSent = async (): Promise<void> => {
      await writeJsonAtomic(resumePath, { id: evidence.id, state: 'sent', attempts: resume?.id === evidence.id ? resume.attempts : 0, nextAttemptAt: now.toISOString() } satisfies QuotaResume);
      await this.jobs.update(job.id, (current) => {
        if (current.status !== 'running' || current.attempt !== job.attempt) return undefined;
        delete current.quotaWait;
        delete current.waitingFor;
        addHistory(current, 'quota resumed', status === 'working' ? 'provider resumed itself' : 'continued the same session');
        return current;
      });
    };
    // Newer clients retry themselves. Never inject another turn into an active one.
    if (status === 'working') { await markSent(); return undefined; }
    if (resume?.id !== evidence.id) resume = undefined;
    if (resume && Date.parse(resume.nextAttemptAt) > now.getTime()) return wait;
    if ((resume?.attempts ?? 0) >= QUOTA_RESUME_ATTEMPTS) {
      if (!this.notified.has(job.id)) {
        this.notified.add(job.id);
        this.log.warn('quota continuation needs the owner after delivery retries', { job: job.id, pane: run.placement.paneId });
        await this.alert(stableId('c', job.id, String(job.attempt), evidence.id), `operator: ${jobTitle(job)} needs continuation`, `the quota reset passed, but continuing its session could not be confirmed; the session remains open in pane ${run.placement.paneId}`);
      }
      return wait;
    }
    // Record delivery intent before sending. A crash retries after a minute, first checking activity.
    resume = { id: evidence.id, state: 'pending', attempts: (resume?.attempts ?? 0) + 1, nextAttemptAt: new Date(now.getTime() + QUOTA_RESUME_RETRY_MS).toISOString() };
    await writeJsonAtomic(resumePath, resume);
    try {
      await this.herdr.runInPane(run.placement.paneId, 'operator: the usage-limit reset time has passed. Continue this same task from where you stopped; preserve completed work and write its operation result when finished.');
      await markSent();
      this.log.info('continued quota-limited session', { job: job.id, pane: run.placement.paneId });
      return undefined;
    } catch (error) {
      this.log.warn('quota continuation delivery failed; retrying later', { job: job.id, error: errorText(error), nextAttemptAt: resume.nextAttemptAt });
      return wait;
    }
  }

  private async requeueQuota(job: JobRecord, run: JobRun, evidence: QuotaWait): Promise<void> {
    const quota = await rememberQuota(this.backend.docs, evidence, this.hostScope);
    const op = this.operation(job);
    const anyHost = op !== undefined && this.placementHere({ ...job, ...(run.slot?.member ? { member: run.slot.member } : {}) }, op) === 'any';
    // A `fallback: claude` task is not pinned: its next start chooses the provider from the cooldowns.
    const switchable = op?.fallback === 'claude';
    // A wait longer than runtime.pinnedWait past the moment the operation's other engine is free is
    // decided at the next start, which moves the task there (dispatch).
    const other: Provider | undefined = op?.fallback && op.fallback !== 'claude' && op.engine !== 'command' ? (evidence.provider === op.engine ? op.fallback : op.engine) : undefined;
    const alternate = other ? await coolingProvider(this.backend.docs, other, Date.now(), this.hostScope) : undefined;
    const long = other !== undefined && Date.parse(quota.until) - (alternate ? Date.parse(alternate.until) : Date.now()) > this.manifest.runtime.pinnedWaitMs;
    await this.releaseRun(job.id, run);
    await this.jobs.update(job.id, (current) => {
      if (current.status !== 'running' || current.attempt !== job.attempt) return undefined;
      current.status = 'queued';
      if (!switchable) current.provider = evidence.provider;
      if (run.slot?.member) current.member = run.slot.member;
      current.retryCount = job.retryCount ?? job.attempt - 1;
      current.attempt += 1;
      // A job any host may run waits only for this host's reset; another host's accounts may be free.
      if (!anyHost && !switchable && !long) current.notBefore = quota.until;
      current.waitingFor = `${evidence.id.startsWith('unrunnable-') ? evidence.reason : `${evidence.provider} usage limit`} until ${quota.until}`;
      current.quotaWait = quota;
      delete current.run;
      addHistory(current, 'quota wait', `${evidence.provider} until ${quota.until}; ${switchable ? 'the next start chooses the provider' : long ? `${other} takes it afresh once free` : 'same provider resumes'}`);
      return current;
    });
    this.renewedAt.delete(job.id);
    this.notified.delete(job.id);
    this.blocked.delete(job.id);
    this.idle.delete(job.id);
    this.log.info('quota-limited task queued without spending a retry', { job: job.id, provider: evidence.provider, until: quota.until });
  }

  private async finish(job: JobRecord, run: JobRun, exit: ExitInfo): Promise<void> {
    // Effects below are published only for the attempt the job still records as running.
    await this.ensureLeader();
    const current = await this.jobs.get(job.id);
    if (current?.status !== 'running' || current.attempt !== job.attempt || current.run?.runDir !== run.runDir) {
      this.log.warn('a finished run is no longer the job\'s current attempt; its result is not applied', { job: job.id, attempt: job.attempt });
      return;
    }
    const configured = this.operation(job);
    // The run is collected as the operation it executed: a fallback variant when it ran on the other provider.
    const op = configured && (run.codexContract || job.codexContract) ? codexFallback(configured)
      : configured && (run.provider ?? job.provider) === 'claude' ? onProvider(configured, 'claude') : configured;
    let result: OperationResult;
    let resultPath: string | undefined;
    if (!op) {
      result = { contract: 1, status: 'failed', evidence: [], next: [], failure: { reason: 'operation no longer configured', retryable: false } };
    } else {
      const collected = await collectRun(job, op, run.runDir, exit);
      result = collected.result;
      resultPath = collected.resultPath;
      const threadId = collected.threadId;
      if (threadId) {
        await this.jobs.update(job.id, (current) => { if (current.status !== 'running' || current.attempt !== job.attempt) return undefined; current.codexThreadId = threadId; return current; });
        if (op.thread === 'per-subject') await this.backend.docs.replace('threads', this.threadKey(job), { threadId, updatedAt: new Date().toISOString() }, { ttlMs: 30 * 86_400_000 });
      }
      // A validated task result wins. Quota handling applies only when the engine failed to supply it.
      if (result.status === 'failed' && !collected.contractProvided && (run.provider ?? op.engine) !== 'command') {
        const provider = run.provider ?? op.engine as Provider;
        const recorded = await readJsonFile<QuotaWait>(runPath(run.runDir, 'quota'));
        const resumed = recorded ? await readJsonFile<QuotaResume>(runPath(run.runDir, 'quotaResume')) : undefined;
        const evidence = recorded
          ? resumed?.id === recorded.id && resumed.state === 'sent' ? undefined : recorded
          : quotaFromLines((await readEventTail(runPath(run.runDir, 'output'))).text, provider, Date.now(), op.env['TZ'] ?? process.env['TZ'])
            ?? unrunnableProvider(provider, exit.signal);
        if (evidence) { await this.requeueQuota(job, run, evidence); return; }
      }
    }
    // Notes and events are judged apart from the rest of the result: one that is refused never fails the run.
    const { notes: carriedNotes, events: carriedEvents } = result;
    const workflow = this.manifest.workflows.get(job.workflow);
    const unknown = [...result.next.map((n) => n.operation), ...(result.wait ? [result.wait.resume] : [])].filter((name) => !workflow?.operations.has(name));
    if (unknown.length > 0) {
      result = { contract: 1, status: 'failed', evidence: result.evidence, next: [], failure: { reason: `result requests unknown operation(s): ${unknown.join(', ')}`, retryable: false } };
    }

    const nextIds: string[] = [];
    // Follow-on work of a subject stays where it ran: an operation in the same workspace pool keeps
    // this run's member unless the request names another.
    const stay = (operation: string): string | undefined => {
      if (!run.slot?.member || !workflow) return undefined;
      return workflow.operations.get(operation)?.pool === run.slot.pool ? run.slot.member : undefined;
    };
    // A question opened on a subject while this run was looking cannot be in what it saw: a request
    // for the operation the answer resumes repeats work the question has just stopped, so it waits
    // for the answer instead. A subject this result ends keeps its requests: its wait ends with it.
    const ended = new Set(result.endSubjects ?? []);
    const askedSince = new Set((await this.waits.listOpen({ workflow: job.workflow }))
      .filter((wait) => wait.jobId !== job.id && wait.createdAt >= run.startedAt && !ended.has(wait.subject))
      .map((wait) => `${wait.resume}\n${wait.subject}`));
    for (const [index, request] of result.next.entries()) {
      if (askedSince.has(`${request.operation}\n${request.subject}`)) {
        this.log.info('a request for a subject asked about during the run is left to the answer', { job: job.id, operation: request.operation, subject: request.subject });
        continue;
      }
      const member = request.member ?? stay(request.operation);
      const queued = await enqueue(this.jobs, {
        project: this.manifest.project,
        workflow: job.workflow,
        operation: request.operation,
        subject: request.subject,
        input: request.input,
        // A keyed request is the same job whichever result asks for it, so a repeating discovery
        // asks once per key; an unkeyed one belongs to the result that sent it.
        trigger: { id: request.key ? `key:${request.key}` : `next:${job.id}:${job.attempt}:${index}`, name: job.operation, kind: 'next' },
        ...(request.notBefore ? { notBefore: request.notBefore } : {}),
        ...(member ? { member } : {}),
      });
      nextIds.push(queued.id);
    }
    if (result.wait) {
      const member = result.wait.member ?? stay(result.wait.resume);
      await this.waits.open(this.manifest.project, job.workflow, job.id, job.attempt, { ...result.wait, ...(member ? { member } : {}) }, job.workflow === ROOT_WORKFLOW ? job.host : undefined);
      // The answer resumes this operation in this workspace under the question's subject: the
      // session that asked moves there with it. Without the move the answer starts a new session.
      if (run.placement.retained && result.wait.subject !== job.subject && result.wait.resume === job.operation && member === run.slot?.member) {
        try { await this.moveSubjectTab(job, member, result.wait.subject); } catch (error) { this.log.warn('could not move the tab to the subject of its question; the answer opens a new one', { job: job.id, subject: result.wait.subject, error: errorText(error) }); }
      }
    }
    const droppedNotes = await this.applyResultNotes(job, carriedNotes, result);
    const droppedEvents = this.dryRun ? [] : await this.events.apply(job, carriedEvents);

    // Applied before the job ends, then taken out of the run's result file, so the list is kept once in
    // the state and never in every run directory. A crash after the strip collects the stripped file,
    // which publishes nothing; one before it applies the same list again, which changes no card.
    const published = await this.publishTasks(job, result.status === 'failed', result.tasks);
    if (published && resultPath) {
      await stripPublishedTasks(resultPath, published).catch((error: unknown) => this.log.warn('could not take the applied task list out of the run\'s result file', { job: job.id, error: errorText(error) }));
    }

    const retryCount = job.retryCount ?? job.attempt - 1;
    const retry = result.status === 'failed' && result.failure?.retryable === true && op !== undefined && retryCount < op.retries;
    // Like the requests and the wait above, written before the job ends: a crash or a failed write
    // here leaves the job running, and the next poll finishes it again with the same once-only keys.
    if (!retry) await this.afterEnd(job, result.status, result.message ?? result.failure?.reason);
    if (!retry) await this.settleNotes(job);
    await this.releaseRun(job.id, run, result.status === 'noop' ? 0 : op?.keepTabMs ?? 0);
    if (result.endSubjects) {
      try { await this.endSubjects(job, result.endSubjects); } catch (error) { this.log.warn('closing the tabs of ended subjects failed; a later result naming them retries', { job: job.id, error: errorText(error) }); }
      try { await this.endSubjectWaits(job, result.endSubjects); } catch (error) { this.log.warn('ending the waits of ended subjects failed; a later result naming them retries', { job: job.id, error: errorText(error) }); }
      await this.dropEndedNotes(job, result);
    }
    // A failed run changes no hold: in doubt its slot stays with its subject.
    if (result.status !== 'failed') await this.applySlotResult(job, run, result, nextIds);
    const finishedAt = new Date().toISOString();
    await this.jobs.update(job.id, (current) => {
      if (current.status !== 'running' || current.attempt !== job.attempt) return undefined;
      if (run.slot?.member) current.member = run.slot.member;
      delete current.quotaWait;
      delete current.waitingFor;
      current.outcome = {
        finishedAt,
        status: result.status,
        evidence: result.evidence,
        next: nextIds,
        exitCode: exit.exitCode,
        ...(result.message ? { message: result.message } : {}),
        ...(result.failure ? { failure: result.failure } : {}),
        ...(result.status !== 'failed' && result.endSubjects ? { endSubjects: result.endSubjects } : {}),
        ...(result.status !== 'failed' && result.slotSubject ? { slotSubject: result.slotSubject } : {}),
      };
      if (droppedNotes.length > 0) addHistory(current, 'notes dropped', droppedDetail(droppedNotes));
      if (droppedEvents.length > 0) addHistory(current, 'events dropped', droppedEventsDetail(droppedEvents));
      if (retry && op) {
        current.status = 'queued';
        current.attempt += 1;
        current.retryCount = retryCount + 1;
        current.notBefore = new Date(Date.now() + op.retryDelayMs).toISOString();
        delete current.run;
        addHistory(current, 'retry scheduled', result.failure?.reason);
      } else {
        current.status = result.status;
        addHistory(current, result.status, result.failure?.reason ?? result.message);
      }
      return current;
    });
    this.renewedAt.delete(job.id);
    this.notified.delete(job.id);
    this.blocked.delete(job.id);
    this.idle.delete(job.id);
    const seconds = Math.round((Date.parse(finishedAt) - Date.parse(run.startedAt)) / 1000);
    const fields = { job: job.id, operation: job.operation, subject: job.subject, status: result.status, seconds, next: nextIds.length, message: result.message, reason: result.failure?.reason, wait: result.wait ? `${result.wait.on}${result.wait.key ? `:${result.wait.key}` : ''}` : undefined };
    if (result.status === 'failed') this.log.warn(retry ? 'job failed; retry scheduled' : 'job failed', fields);
    else this.log.info('job finished', fields);
    // A scheduled retry is not an end the owner has to act on; its last attempt is.
    if (op && !retry && op.notify.includes(result.status)) await this.notifyOwner(job, result);
  }

  /**
   * Keeps the task list a result publishes (tasks.ts, docs/tasks.md): a failed run of the source
   * records `run-failed`, a refused list leaves the kept one. Neither a refused list nor a failed write
   * ever changes how the rest of the result is applied.
   */
  private async publishTasks(job: JobRecord, failed: boolean, tasks: OperationResult['tasks']): Promise<TasksApplied | undefined> {
    try {
      const applied = await applyTasks(this.backend.docs, { workflow: job.workflow, operation: job.operation }, { failed, tasks });
      if (applied.outcome === 'stored') this.log.info('stored the task list the run published', { job: job.id, operation: job.operation, tasks: applied.tasks, complete: applied.complete });
      else if (applied.outcome === 'refused') this.log.warn('refused the task list the run published; the kept list stays', { job: job.id, operation: job.operation, code: applied.code, detail: applied.detail });
      if (applied.outcome !== 'unchanged' && applied.sweepError) this.log.warn('could not delete task list versions nothing names any more; the next publication tries again', { job: job.id, error: applied.sweepError });
      return applied;
    } catch (error) {
      this.log.warn('could not keep the task list the run published; the kept list stays', { job: job.id, operation: job.operation, error: errorText(error) });
      return undefined;
    }
  }

  /**
   * Stores the notes a result returned (notes.ts, docs/notes.md) and answers why each one it refused
   * was dropped, for the job's history. Nothing here changes how the rest of the result applies.
   */
  private async applyResultNotes(job: JobRecord, carried: unknown, result: OperationResult): Promise<string[]> {
    if (carried === undefined) return [];
    const { notes, dropped } = parseNotes(carried, this.manifest.workflows);
    if (dropped.length > 0) this.log.warn('dropped notes the run returned that break the rules for notes; the rest of its result applies', { job: job.id, operation: job.operation, dropped: dropped.length, detail: droppedDetail(dropped) });
    if (notes.length === 0) return dropped;
    try {
      const applied = await this.notes.apply(notes, { by: job.id, starts: { workflow: job.workflow, subjects: result.next.map((request) => request.subject) } });
      for (const { note, outcome } of applied) {
        if (outcome === 'stored' && note.state === 'pending') this.log.info('stored a note for its subject\'s run', { note: note.id, workflow: note.workflow, subject: note.subject, job: job.id });
      }
    } catch (error) {
      this.log.warn('could not store the notes the run returned; a later result carrying them stores them', { job: job.id, error: errorText(error) });
    }
    return dropped;
  }

  /**
   * A subject a result ended takes no more notes: its pending ones are dropped and its tombstones
   * expire a retention later, unless the same result starts it again.
   */
  private async dropEndedNotes(job: JobRecord, result: OperationResult): Promise<void> {
    const restarted = new Set(result.next.map((request) => request.subject));
    for (const subject of result.endSubjects ?? []) {
      if (restarted.has(subject)) continue;
      try {
        await this.notes.endSubject(job.workflow, subject);
      } catch (error) {
        this.log.warn('could not drop the notes of an ended subject; a later poll drops them when they expire', { job: job.id, subject, error: errorText(error) });
      }
    }
  }

  /** A job that ends for good keeps no note's text: the notes handed in its input become tombstones. */
  private async settleNotes(job: JobRecord): Promise<void> {
    await this.notes.settleJob(job).catch((error: unknown) => this.log.warn('could not take the text out of the notes an ended job read; a later return of their ids does', { job: job.id, error: errorText(error) }));
  }

  /** Marks the notes a run's input carried as delivered to it, once the run started. */
  private async markNotesHanded(job: JobRecord, notes: NoteRecord[]): Promise<void> {
    const how = job.trigger.kind === 'note' ? 'started' : 'input';
    for (const note of notes) {
      if (note.state !== 'pending') continue;
      try {
        if (await this.notes.deliver(note, how, job.id)) {
          this.log.info(how === 'started' ? 'a note is in the input of the run it started' : 'handed a note in the input of its subject\'s run', { note: note.id, workflow: note.workflow, subject: note.subject, job: job.id });
        }
      } catch (error) {
        this.log.warn('could not mark a note handed to its run; it stays pending', { note: note.id, job: job.id, error: errorText(error) });
      }
    }
  }

  /**
   * Each poll, per subject in the order the notes arrived: a pending note older than seven days is
   * dropped; one whose subject has a live interactive run in a terminal is typed into it; otherwise it
   * waits for the subject's next run, which a workflow's `notes.start` starts when the subject waits on
   * an open wait with no run. Dropped notes raise their notice.
   */
  private async notesPass(now: Date): Promise<void> {
    const groups = new Map<string, NoteRecord[]>();
    for (const note of await this.notes.pending()) {
      if (now.getTime() - Date.parse(note.createdAt) > NOTE_PENDING_MS) {
        await this.notes.drop(note, 'pending for more than 7 days: no run of its subject took it');
        continue;
      }
      const key = note.workflow + '\n' + note.subject;
      groups.set(key, [...(groups.get(key) ?? []), note]);
    }
    if (groups.size > 0) {
      const running = await this.jobs.list('running');
      for (const notes of groups.values()) {
        const first = notes[0];
        if (!first) continue;
        const live = running.filter((job) => job.workflow === first.workflow && job.subject === first.subject && this.operation(job)?.kind === 'interactive' && job.run?.placement.kind === 'herdr' && job.run.placement.paneId !== undefined);
        if (live.length > 0) {
          // The host whose terminal holds the session types into it.
          const here = live.find((job) => this.mine(job.run?.host, job.run?.runDir));
          if (here) await this.typeNotes(here, notes);
          continue;
        }
        if (!this.paused && this.held === undefined) await this.startForNotes(first.workflow, first.subject, notes, running);
      }
    }
    await this.announceDroppedNotes();
  }

  /**
   * Types each note as one line into a live interactive session whose pane reads working, idle or
   * done; Claude Code takes input while it works and reads it at its next step. Blocked, unknown or no
   * answer waits for a later poll, and a session that wrote its result leaves them to the next run.
   */
  private async typeNotes(job: JobRecord, notes: NoteRecord[]): Promise<void> {
    const run = job.run;
    const paneId = run?.placement.paneId;
    if (!run || !paneId) return;
    if (await resultWritten(runPath(run.runDir, 'result'))) return;
    const status = await this.herdr.agentStatus(paneId).catch(() => undefined);
    if (status !== 'working' && status !== 'idle' && status !== 'done') {
      this.log.debug('notes wait for their session\'s pane to read working or idle', { job: job.id, pane: paneId, status, notes: notes.length });
      return;
    }
    // At most ten a poll, oldest first: the rest wait for the next poll.
    for (const note of notes.slice(0, NOTE_LIMITS.typed)) {
      if (note.text === undefined) continue;
      // Marked before it is typed, so a crash in between never types it twice.
      if (!(await this.notes.deliver(note, 'typed', job.id))) continue;
      try {
        await this.herdr.runInPane(paneId, noteLine({ id: note.id, text: note.text }));
      } catch (error) {
        await this.notes.undeliver(note, 'typed', job.id).catch(() => undefined);
        // The terminal's error carries the typed line, so only its code is logged: the text never is.
        this.log.warn('could not type a note into its subject\'s session; a later poll tries again', { note: note.id, job: job.id, pane: paneId, error: error instanceof OperatorError ? error.code : 'TERMINAL_FAILED' });
        return;
      }
      this.log.info('typed a note into the live session of its subject', { note: note.id, workflow: note.workflow, subject: note.subject, job: job.id, pane: paneId });
    }
  }

  /**
   * With `workflows.<name>.notes.start`, a subject that waits on an open wait with no queued or running
   * job gets that operation started once for its pending notes, keyed by the oldest of them, in the
   * member the wait names or the one that holds the subject. It resolves no wait and answers nothing.
   */
  private async startForNotes(workflow: string, subject: string, notes: NoteRecord[], running: JobRecord[]): Promise<void> {
    const spec = this.manifest.workflows.get(workflow);
    const start = spec?.enabled ? spec.notes?.start : undefined;
    const op = start ? spec?.operations.get(start) : undefined;
    const first = notes[0];
    if (!start || !op || !first) return;
    if (running.some((job) => job.workflow === workflow && job.subject === subject)) return;
    const waits = (await this.waits.listOpen({ workflow, subject })).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (waits.length === 0) return;
    if ((await this.jobs.list('queued')).some((job) => job.workflow === workflow && job.subject === subject)) return;
    const member = waits.find((wait) => wait.member !== undefined)?.member ?? await this.memberHolding(op.pool, subject);
    const queued = await enqueue(this.jobs, {
      project: this.manifest.project,
      workflow,
      operation: start,
      subject,
      input: {},
      trigger: { id: `note:${keyOf(first)}`, name: 'note', kind: 'note' },
      ...(member ? { member } : {}),
    });
    if (!queued.created) return;
    this.lastPoll = 0;
    this.log.info('a note on a subject that waits started the operation its workflow names for notes', { note: first.id, workflow, subject, operation: start, job: queued.id, member, notes: notes.length });
  }

  /** The member of a workspaces pool that something of the subject holds: a wait, a queued job, a kept tab or a subject hold. */
  private async memberHolding(pool: string | undefined, subject: string): Promise<string | undefined> {
    if (!pool || this.manifest.pools.get(pool)?.kind !== 'workspaces') return undefined;
    const { pins } = await readSlotPins(this.manifest, this.backend.docs);
    return [...(pins.get(pool)?.entries() ?? [])].find(([, list]) => list.some((pin) => pin.subject === subject))?.[0];
  }

  /** Each dropped note raises one notice for the person and one WARN line; its text is in neither. */
  private async announceDroppedNotes(): Promise<void> {
    for (const note of await this.notes.due()) {
      if (!(await this.notes.claimNotice(note))) continue;
      const told = await this.alert(stableId('nd', keyOf(note)), `operator: note ${note.id} dropped`, `the note ${note.id} for ${note.workflow}/${note.subject || '-'} was dropped (${note.reason ?? 'dropped'}); no run reads it`);
      if (!told) { await this.notes.claimNotice(note, true); continue; }
      this.log.warn('dropped a note; no run reads it', { note: note.id, workflow: note.workflow, subject: note.subject, reason: note.reason });
    }
  }

  /** Tells the owner a run ended in a status its operation names under `notify`; delivery is best effort. */
  private async notifyOwner(job: JobRecord, result: OperationResult): Promise<void> {
    const body = result.message ?? result.failure?.reason ?? result.status;
    try {
      await this.herdr.notify(`operator: ${jobTitle(job)} ${result.status}`, body);
      this.log.info('owner notified', { job: job.id, operation: job.operation, subject: job.subject, status: result.status });
    } catch (error) {
      this.log.warn('the owner notification was not delivered', { job: job.id, status: result.status, error: errorText(error) });
    }
  }

  private async interrupt(job: JobRecord, reason: string): Promise<void> {
    if (job.run?.runDir && this.mine(job.run.host, job.run.runDir)) {
      // The wrapper is gone; whatever its command left running must not overlap the next attempt.
      const command = await readJsonFile<CommandInfo>(runPath(job.run.runDir, 'command'));
      if (command && processAlive(command.pid)) {
        signalCommand(command, 'SIGKILL');
        this.log.warn('stopped the leftover command of an interrupted run', { job: job.id, pid: command.pid });
      }
    }
    const interruptions = job.history.filter((entry) => entry.event === 'interrupted').length + 1;
    const giveUp = interruptions >= MAX_INTERRUPTIONS;
    if (giveUp) await this.afterEnd(job, 'failed', `interrupted ${interruptions} times; last: ${reason}`);
    if (giveUp) await this.publishTasks(job, true, undefined);
    if (giveUp) await this.settleNotes(job);
    if (job.run) await this.releaseRun(job.id, job.run);
    await this.jobs.update(job.id, (current) => {
      if (current.status !== 'running' || current.attempt !== job.attempt) return undefined;
      addHistory(current, 'interrupted', reason);
      if (current.run?.slot?.member) current.member = current.run.slot.member;
      delete current.run;
      if (giveUp) {
        current.status = 'failed';
        current.outcome = { finishedAt: new Date().toISOString(), status: 'failed', evidence: [], next: [], failure: { reason: `interrupted ${interruptions} times; last: ${reason}`, retryable: false } };
      } else {
        current.status = 'queued';
        current.attempt += 1;
      }
      return current;
    });
    this.log.warn(giveUp ? 'job interrupted too often; failed' : 'job interrupted; it will run again', { job: job.id, operation: job.operation, subject: job.subject, reason, attempt: job.attempt });
  }

  private async finishWithoutRun(job: JobRecord, status: 'failed' | 'noop', message: string): Promise<void> {
    if (status === 'failed') await this.afterEnd(job, status, message);
    await this.jobs.update(job.id, (current) => {
      if (current.status !== 'queued') return undefined;
      current.status = status;
      current.outcome = { finishedAt: new Date().toISOString(), status, evidence: [], next: [], ...(status === 'failed' ? { failure: { reason: message, retryable: false } } : { message }) };
      addHistory(current, status, message);
      return current;
    });
    if (status === 'failed') this.log.warn('job failed before starting', { job: job.id, reason: message });
  }

  /** Gives back what a run held: its pool slot, its run lease and its herdr tab. */
  /** `keepTabMs` leaves a finished run's tab open that long for a person; everything else is released now. */
  private async releaseRun(jobId: string, run: JobRun, keepTabMs = 0): Promise<void> {
    // Whatever ended the run, a stop it was sent for a long usage-limit wait is over.
    this.leaving.delete(jobId);
    const steps: Promise<unknown>[] = [];
    if (run.slot) steps.push(this.pools.release(jobId, run.slot));
    if (run.limitSlot) steps.push(this.pools.release(jobId, run.limitSlot));
    if (run.exclusiveSlot) steps.push(this.pools.release(jobId, run.exclusiveSlot));
    const lease = run.lease;
    if (lease) steps.push(releaseOwnedLease(this.backend, lease.key, lease.token).then((ended) => { if (ended) this.endingLeases.ended(lease.key); }));
    // A freed slot may be what a deferred job was waiting for.
    this.deferred.clear();
    for (const outcome of await Promise.allSettled(steps)) {
      if (outcome.status === 'rejected') this.log.warn('releasing part of a run failed; it expires by itself', { job: jobId, error: errorText(outcome.reason) });
    }
    // A per-subject tab stays for the next run of its operation until its subject ends.
    if (!run.placement.tabId || run.placement.retained) return;
    const pane = { ...(run.placement.paneId ? { paneId: run.placement.paneId } : {}), ...(run.runDir ? { runDir: run.runDir } : {}) };
    // A kept tab holds a session a person may be working in, so its close waits for an idle pane; a
    // tab whose run is over holds nothing but a shell.
    // Another host's tab is closed by that host: it is recorded for that host's next pass.
    if (!this.mine(run.host, run.runDir)) await this.closeTabLater(jobId, run.placement.tabId, undefined, pane, run.host);
    else if (keepTabMs > 0) await this.closeTabLater(jobId, run.placement.tabId, new Date(Date.now() + keepTabMs), { ...pane, guard: true });
    else await this.closeTab(jobId, run.placement.tabId, pane);
  }

  /** Closes a finished run's tab now, ending any session left in it, or records it for a later poll when herdr does not answer. */
  private async closeTab(jobId: string, tabId: string, pane: TabPane = {}): Promise<void> {
    try {
      if (pane.runDir) await this.endSession(pane.runDir);
      await this.herdr.closeTab(tabId);
      this.inUse.delete(tabId);
      if (pane.paneId) this.unknownPanes.delete(pane.paneId);
      return;
    } catch (error) {
      this.log.warn('closing the run\'s herdr tab failed; a later poll retries it', { job: jobId, tab: tabId, error: errorText(error) });
    }
    await this.closeTabLater(jobId, tabId, undefined, pane);
  }

  /**
   * What herdr says of a pane: free (idle, done, or a shell with no agent), gone, in use, or not yet
   * known. herdr answers a missing pane with `{"error":{"code":"pane_not_found"}}` on `pane get` (and
   * `tab_not_found` on `tab close`), checked against herdr itself. It reports `unknown` both for a
   * shell and for an agent it has not detected yet - one a person just started - so `unknown` counts
   * as free only on two consecutive answers in different polls.
   */
  private async paneUse(paneId: string): Promise<{ use: 'free' | 'in-use' | 'gone' | 'confirming'; status: string }> {
    let status: string | undefined;
    try {
      status = await this.herdr.agentStatus(paneId);
    } catch (error) {
      this.unknownPanes.delete(paneId);
      if (error instanceof HerdrRefusal && (error.reason === 'pane_not_found' || error.reason === 'tab_not_found')) return { use: 'gone', status: error.reason };
      // herdr did not answer: nobody can say the pane is free, so nothing in it is ended yet.
      return { use: 'in-use', status: `unanswered (${errorText(error)})` };
    }
    if (status === 'unknown') {
      // An answer nobody asked again for a few polls is stale: a person may have started an agent since.
      const seen = this.unknownPanes.get(paneId);
      const current = seen && this.polls - seen.last <= UNKNOWN_STALE_POLLS ? seen : undefined;
      if (current && current.first < this.polls) return { use: 'free', status };
      this.unknownPanes.set(paneId, { first: current?.first ?? this.polls, last: this.polls });
      return { use: 'confirming', status };
    }
    this.unknownPanes.delete(paneId);
    if (status === 'idle' || status === 'done') return { use: 'free', status };
    return { use: 'in-use', status: status ?? 'unreported' };
  }

  /**
   * Whether a tab may be closed or reused now. Only a pane herdr reports free or gone permits ending
   * what runs in it; working, blocked or an unanswered herdr is in use. An episode of use is logged
   * once, and past `runtime.idleNudge` (30m when that is off) it is a warning and one owner
   * notification; it ends when the pane is free again.
   */
  private async tabUse(tabId: string, paneId: string | undefined, jobId: string): Promise<'free' | 'in-use' | 'gone' | 'confirming'> {
    // A tab recorded without its pane, by an older daemon, is closed as it always was.
    if (!paneId) return 'free';
    const { use, status } = await this.paneUse(paneId);
    if (use === 'confirming') return use;
    if (use !== 'in-use') { this.inUse.delete(tabId); return use; }
    const now = Date.now();
    const episode = this.inUse.get(tabId);
    if (!episode) {
      this.inUse.set(tabId, { since: now, warned: false, notified: false });
      this.log.info('a herdr tab is in use; it is not closed or reused until its pane is idle', { job: jobId, tab: tabId, pane: paneId, status });
      return 'in-use';
    }
    const limit = this.manifest.runtime.idleNudgeMs > 0 ? this.manifest.runtime.idleNudgeMs : IN_USE_WARN_MS;
    if (now - episode.since < limit) return 'in-use';
    const minutes = Math.round((now - episode.since) / 60_000);
    if (!episode.warned) {
      episode.warned = true;
      this.log.warn('a herdr tab has been in use a long time; its close or next step still waits', { job: jobId, tab: tabId, pane: paneId, status, minutes });
    }
    // The owner hears of it once per episode; a notification herdr could not deliver is sent again later.
    if (!episode.notified) {
      const detail = status === 'blocked' ? await this.herdr.agentDetail?.(paneId).catch(() => undefined) : undefined;
      episode.notified = await this.alert(stableId('u', tabId, String(episode.since)), `operator: tab ${tabId} is still in use`,
        `the session of job ${jobId} in pane ${paneId} has been ${status}${detail ? ` (${detail})` : ''} for ${minutes} min; the next run of that tab, or its close, waits until it is idle`);
    }
    return 'in-use';
  }

  /** Records a tab a later poll closes: one kept open on purpose until `closeAt`, or one that could not close yet. */
  private async closeTabLater(jobId: string, tabId: string, closeAt?: Date, pane: TabPane = {}, host: string = this.host): Promise<void> {
    try {
      const now = new Date().toISOString();
      await this.backend.docs.replace(TABS_COLLECTION, tabId, { tabId, jobId, since: now, refreshedAt: now, ...pane, host, ...(closeAt ? { closeAt: closeAt.toISOString() } : {}) } satisfies TabRecord, { ttlMs: TAB_RECORD_TTL_MS });
      if (closeAt) this.log.info('the run\'s herdr tab stays open for a person', { job: jobId, tab: tabId, until: closeAt.toISOString() });
      this.tabsPending = true;
    } catch (error) {
      // Releasing never fails the run it belongs to; this tab then waits for a person.
      this.log.error('the open herdr tab could not be recorded for a retry; close it by hand', { job: jobId, tab: tabId, error: errorText(error) });
    }
  }

  /**
   * Renews a kept record's lifetime, at most once per refresh period, while it still has a tab to
   * close. It re-reads the record and writes only if nothing changed it since, so a record another
   * step replaced or deleted meanwhile is neither overwritten nor brought back.
   */
  private async refreshRecord(collection: string, key: string, listed: TabRecord | SubjectTab, now: Date, ttlMs: number): Promise<void> {
    if (now.getTime() - lastRenewal(listed) < RECORD_REFRESH_MS) return;
    try {
      const current = await this.backend.docs.get<TabRecord | SubjectTab>(collection, key);
      if (!current) return;
      const value = current.value;
      if (now.getTime() - lastRenewal(value) < RECORD_REFRESH_MS) return;
      const outcome = await this.backend.docs.replace(collection, key, { ...value, refreshedAt: now.toISOString() }, { etag: current.etag, ttlMs });
      if (outcome === 'conflict') this.log.debug('a kept tab record changed while being renewed; left as it is', { collection, key });
    } catch (error) {
      this.log.warn('could not renew a kept tab record; it may expire', { collection, key, error: errorText(error) });
    }
  }

  /** Keeps per-subject tab records alive while their tabs stay open, however long a subject lasts. */
  private async refreshSubjectTabs(now: Date): Promise<void> {
    for (const { key, value } of await this.backend.docs.list<SubjectTab>(SUBJECT_TABS_COLLECTION)) {
      await this.refreshRecord(SUBJECT_TABS_COLLECTION, key, value, now, SUBJECT_TAB_TTL_MS);
    }
  }

  /**
   * Runs the close retries and schedules the next pass: a minute away, or the next poll when a pass
   * completed with a pane still being confirmed. A pass that fails is retried a minute later too,
   * not on every poll.
   */
  private async retryTabs(now: Date): Promise<void> {
    let confirming = false;
    try {
      confirming = await this.closePendingTabs(now);
    } finally {
      this.nextTabRetry = now.getTime() + (confirming ? this.manifest.runtime.pollMs : TAB_RETRY_MS);
    }
  }

  /** One pass over the tabs waiting to close; answers whether a pane is still being confirmed. */
  private async closePendingTabs(now: Date): Promise<boolean> {
    const pending = await this.backend.docs.list<TabRecord>(TABS_COLLECTION);
    let left = 0;
    let confirming = false;
    for (const { key, value } of pending) {
      // A tab in another host's herdr is closed by that host's daemon.
      if (!this.mine(value.host, value.runDir)) continue;
      if (value.closeAt && Date.parse(value.closeAt) > now.getTime()) { left += 1; continue; }
      if (value.guard) {
        const held = (await this.jobs.get(value.jobId))?.status === 'running';
        const use = held ? 'in-use' : await this.tabUse(value.tabId, value.paneId, value.jobId);
        // A pane being confirmed answers again on the next poll, not a minute later.
        if (use === 'confirming') confirming = true;
        if (use === 'in-use' || use === 'confirming') {
          left += 1;
          // A close that keeps waiting must not let its record expire into a tab nobody closes.
          await this.refreshRecord(TABS_COLLECTION, key, value, now, TAB_RECORD_TTL_MS);
          continue;
        }
        if (use === 'gone') {
          if (value.paneId) this.unknownPanes.delete(value.paneId);
          await this.backend.docs.delete(TABS_COLLECTION, key);
          this.log.info('a herdr tab waiting to close is already gone', { job: value.jobId, tab: value.tabId });
          continue;
        }
      }
      try {
        // A record without its run directory - written by an older daemon - closes the tab, which
        // ends whatever runs in it.
        if (value.runDir) await this.endSession(value.runDir);
        const outcome = await this.herdr.closeTab(value.tabId);
        this.inUse.delete(value.tabId);
        // A pane id herdr hands out again must not start as half-confirmed.
        if (value.paneId) this.unknownPanes.delete(value.paneId);
        await this.backend.docs.delete(TABS_COLLECTION, key);
        this.tabsWarned.delete(value.tabId);
        if (value.closeAt) this.log.info('closed a run\'s herdr tab kept open for a person', { job: value.jobId, tab: value.tabId, outcome });
        else if (value.guard) this.log.info('closed the tab of an ended subject', { job: value.jobId, tab: value.tabId, outcome });
        else this.log.info('closed a herdr tab an earlier run left open', { job: value.jobId, tab: value.tabId, outcome });
      } catch (error) {
        left += 1;
        const fields = { job: value.jobId, tab: value.tabId, error: errorText(error) };
        if (this.tabsWarned.has(value.tabId)) this.log.debug('a herdr tab is still not closed', fields);
        else {
          this.tabsWarned.add(value.tabId);
          this.log.warn('a herdr tab is still not closed; retrying every minute', fields);
        }
      }
    }
    this.tabsPending = left > 0;
    return confirming;
  }

  private async sweepWaits(now: Date): Promise<void> {
    for (const wait of await this.waits.listOpen()) {
      if (wait.expiresAt && Date.parse(wait.expiresAt) <= now.getTime() && (await this.waits.close(wait.id, 'expired'))) {
        this.log.info('wait expired unanswered', { wait: wait.id, job: wait.jobId, on: wait.on, subject: wait.subject });
      }
    }
  }
}

/** Gives a run lease back by its token (endOwnedLock), so a successor's lease survives. */
export async function releaseOwnedLease(backend: StateBackend, key: string, token: string): Promise<boolean> {
  return (await endOwnedLock(backend.locks, key, token)) === 'ended';
}

/** A slot whose manifest `base` cannot be fetched from origin: the job fails rather than start from anything else. */
function baseUnavailable(error: unknown): boolean {
  return error instanceof OperatorError && error.code === 'BASE_UNAVAILABLE';
}
