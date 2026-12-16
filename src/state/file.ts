import { randomBytes } from 'node:crypto';
import { mkdir as mkdirAny, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Acquired, Capabilities, DocStore, LockStore, SlotGrant, SlotStore, StateBackend, StoredDoc } from './types.ts';

interface DocFile<T> { value: T; etag: string; expiresAt: number | null }
interface LockFile { token: string; expiresAt: number; acquiredAt: number; completed: boolean }
interface SlotFile { leases: Record<string, number> }

const COMPLETED_RETENTION_MS = 30 * 86_400_000;
const LOCK_LIFETIME_MS = 86_400_000;
/** A mutex whose holder never wrote its mark - it died between the two steps - is taken over after this. */
const MUTEX_ORPHAN_MS = 10_000;
/**
 * A mutex is held for a few file operations; one held this long is taken over whoever holds it, so a
 * pid an unrelated process took since is never waited on for ever.
 */
const MUTEX_STALE_MS = 60_000;
/**
 * What this process writes into a mutex it holds. The pid alone cannot tell a holder from its
 * predecessor: a daemon restarted in a container is pid 1 again.
 */
const PROCESS_MARK = `${process.pid} ${randomBytes(6).toString('hex')}`;
/** A temporary file this old was left by a write that never finished. */
const TEMP_ORPHAN_MS = 3_600_000;

// Owner-only, like the files: the keys name subjects and the locks hold the tokens that renew them.
const mkdir = (path: string, options: { recursive?: boolean } = {}): Promise<string | undefined> => mkdirAny(path, { ...options, mode: 0o700 });

function encode(key: string): string {
  return encodeURIComponent(key).replaceAll('.', '%2E');
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// Owner-only: documents, locks and slots hold the tokens that renew or end what they hold.
async function writeJson(path: string, value: unknown): Promise<void> {
  const temp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
  await rename(temp, path);
}

/**
 * Whether the mutex at `mutexPath` was left by a holder that will never remove it. Pids are judged in
 * this process's pid namespace, so every process that uses one folder runs in the same one: a CLI
 * beside a daemon in a container runs in that container.
 */
async function stale(mutexPath: string): Promise<boolean> {
  const info = await stat(mutexPath).catch(() => undefined);
  if (!info) return false;
  const age = Date.now() - info.mtimeMs;
  if (age > MUTEX_STALE_MS) return true;
  const mark = (await readFile(join(mutexPath, 'pid'), 'utf8').catch(() => '')).trim();
  const pid = Number(mark.split(' ')[0]);
  if (!(Number.isInteger(pid) && pid > 0)) return age > MUTEX_ORPHAN_MS;
  if (pid === process.pid) return mark !== PROCESS_MARK;
  return !alive(pid);
}

/**
 * Removes a stale mutex. One process at a time decides, behind a gate of its own, and judges the
 * mutex again there: two processes that both found it stale would otherwise each remove it, the
 * second removing the mutex the first had just taken.
 */
async function takeOver(root: string, mutexPath: string): Promise<void> {
  const gate = join(root, '.mutex-takeover');
  try {
    await mkdir(gate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    // A takeover is two file operations; a gate this old was left by a process that died in one.
    const info = await stat(gate).catch(() => undefined);
    if (info && Date.now() - info.mtimeMs > MUTEX_STALE_MS) await rm(gate, { recursive: true, force: true });
    return;
  }
  try {
    if (await stale(mutexPath)) await rm(mutexPath, { recursive: true, force: true });
  } finally {
    await rm(gate, { recursive: true, force: true });
  }
}

/** Runs `work` holding the directory mutex of `root`, which every process on the host honours. */
export async function withMutex<T>(root: string, work: () => Promise<T>): Promise<T> {
  const mutexPath = join(root, '.mutex');
  await mkdir(root, { recursive: true });
  for (;;) {
    try {
      await mkdir(mutexPath);
      await writeFile(join(mutexPath, 'pid'), PROCESS_MARK, { mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (await stale(mutexPath)) await takeOver(root, mutexPath);
      await sleep(5);
    }
  }
  try {
    return await work();
  } finally {
    // Only while it is still this process's: a holder stalled past the takeover bound finds its successor's.
    const mark = await readFile(join(mutexPath, 'pid'), 'utf8').catch(() => undefined);
    if (mark === PROCESS_MARK) await rm(mutexPath, { recursive: true, force: true });
  }
}

/**
 * One host's state in a folder, with the same semantics as the Ainoflow driver: the default for a
 * project on one host, and the store of tests and dry runs. Processes on the host serialise through a
 * directory mutex, writes replace a file whole, and `maintain` removes what has expired.
 */
export function createFileBackend(dir: string, namespace: string): StateBackend {
  const base = join(dir, encode(namespace));
  const globalBase = join(dir, '_global');

  const exclusive = <T>(work: () => Promise<T>, root: string = base): Promise<T> => withMutex(root, work);

  /**
   * Removes expired documents, locks and slot files, and temporary files a write never finished. Each
   * is read first without the mutex, so the pass holds it only to re-read and remove what expired. A
   * file that cannot be read is passed over and named once the pass has seen every other.
   */
  async function maintain(): Promise<void> {
    const now = Date.now();
    const files = async (folder: string): Promise<string[]> => {
      try { return (await readdir(folder)).map((name) => join(folder, name)); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    };
    const expired = (content: Partial<DocFile<unknown> & LockFile & SlotFile> | undefined): boolean => content !== undefined && (content.leases !== undefined
      ? Object.values(content.leases).every((expiresAt) => expiresAt <= Date.now())
      : typeof content.expiresAt === 'number' && content.expiresAt <= Date.now());
    const roots: [string, string[]][] = [
      [base, [...(await Promise.all((await files(join(base, 'docs'))).map(files))).flat(), ...(await files(join(base, 'locks'))), ...(await files(join(base, 'slots')))]],
      [globalBase, await files(join(globalBase, 'slots'))],
    ];
    const unreadable: string[] = [];
    for (const [root, paths] of roots) {
      for (const path of paths) {
        try {
          if (path.endsWith('.tmp')) {
            const age = now - ((await stat(path).catch(() => undefined))?.mtimeMs ?? now);
            if (age > TEMP_ORPHAN_MS) await rm(path, { force: true });
          } else if (path.endsWith('.json') && expired(await readJson(path))) {
            await exclusive(async () => { if (expired(await readJson(path))) await rm(path, { force: true }); }, root);
          }
        } catch (error) {
          unreadable.push(`${path}: ${(error as Error).message}`);
        }
      }
    }
    if (unreadable.length > 0) throw new Error(`${unreadable.length} state file(s) could not be read or removed, first ${unreadable[0]}`);
  }

  const docPath = async (collection: string, key: string): Promise<string> => {
    const folder = join(base, 'docs', encode(collection));
    await mkdir(folder, { recursive: true });
    return join(folder, `${encode(key)}.json`);
  };
  const live = <T>(doc: DocFile<T> | undefined): DocFile<T> | undefined => (doc && (doc.expiresAt === null || doc.expiresAt > Date.now()) ? doc : undefined);
  const newEtag = (): string => randomBytes(8).toString('hex');

  const docs: DocStore = {
    async get<T>(collection: string, key: string): Promise<StoredDoc<T> | undefined> {
      const doc = live(await readJson<DocFile<T>>(await docPath(collection, key)));
      return doc ? { key, value: doc.value, etag: doc.etag } : undefined;
    },
    async create<T>(collection: string, key: string, value: T, ttlMs?: number): Promise<'created' | 'exists'> {
      return exclusive(async (): Promise<'created' | 'exists'> => {
        const path = await docPath(collection, key);
        if (live(await readJson<DocFile<T>>(path))) return 'exists';
        await writeJson(path, { value, etag: newEtag(), expiresAt: ttlMs ? Date.now() + ttlMs : null });
        return 'created';
      });
    },
    async replace<T>(collection: string, key: string, value: T, options: { etag?: string; ttlMs?: number; missingIsConflict?: boolean } = {}): Promise<'written' | 'conflict'> {
      return exclusive(async (): Promise<'written' | 'conflict'> => {
        const path = await docPath(collection, key);
        const current = live(await readJson<DocFile<T>>(path));
        if (options.etag !== undefined && current?.etag !== options.etag) return 'conflict';
        await writeJson(path, { value, etag: newEtag(), expiresAt: options.ttlMs ? Date.now() + options.ttlMs : null });
        return 'written';
      });
    },
    async list<T>(collection: string, filter: { prefix?: string; where?: Record<string, string> } = {}): Promise<{ key: string; value: T }[]> {
      const folder = join(base, 'docs', encode(collection));
      let names: string[];
      try { names = await readdir(folder); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
      const items: { key: string; value: T }[] = [];
      for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
        const key = decodeURIComponent(name.slice(0, -5));
        if (filter.prefix && !key.startsWith(filter.prefix)) continue;
        const doc = live(await readJson<DocFile<T>>(join(folder, name)));
        if (!doc) continue;
        const record = doc.value as Record<string, unknown>;
        if (Object.entries(filter.where ?? {}).every(([field, expected]) => String(record[field]) === expected)) items.push({ key, value: doc.value });
      }
      return items;
    },
    async delete(collection: string, key: string): Promise<boolean> {
      return exclusive(async () => {
        const path = await docPath(collection, key);
        if (!live(await readJson<DocFile<unknown>>(path))) return false;
        await rm(path, { force: true });
        return true;
      });
    },
  };

  const lockPath = async (key: string): Promise<string> => {
    const folder = join(base, 'locks');
    await mkdir(folder, { recursive: true });
    return join(folder, `${encode(key)}.json`);
  };
  const liveLock = (lock: LockFile | undefined): LockFile | undefined => (lock && lock.expiresAt > Date.now() ? lock : undefined);

  const locks: LockStore = {
    async acquire(key: string, ttlMs: number): Promise<Acquired> {
      return exclusive(async () => {
        const path = await lockPath(key);
        if (liveLock(await readJson<LockFile>(path))) return { acquired: false };
        const token = randomBytes(16).toString('hex');
        const now = Date.now();
        await writeJson(path, { token, acquiredAt: now, expiresAt: now + Math.min(ttlMs, LOCK_LIFETIME_MS), completed: false });
        return { acquired: true, token };
      });
    },
    async renew(key: string, token: string, ttlMs: number): Promise<'renewed' | 'lost' | 'lifetime-exceeded'> {
      return exclusive(async () => {
        const path = await lockPath(key);
        const lock = liveLock(await readJson<LockFile>(path));
        if (!lock || lock.token !== token || lock.completed) return 'lost';
        const deadline = lock.acquiredAt + LOCK_LIFETIME_MS;
        if (Date.now() >= deadline) return 'lifetime-exceeded';
        await writeJson(path, { ...lock, expiresAt: Math.min(Date.now() + ttlMs, deadline) });
        return 'renewed';
      });
    },
    async complete(key: string, token: string): Promise<void> {
      await exclusive(async () => {
        const path = await lockPath(key);
        const lock = liveLock(await readJson<LockFile>(path));
        if (lock?.token === token) await writeJson(path, { ...lock, completed: true, expiresAt: Date.now() + COMPLETED_RETENTION_MS });
      });
    },
    async exists(key: string): Promise<boolean> {
      return liveLock(await readJson<LockFile>(await lockPath(key))) !== undefined;
    },
    async release(key: string): Promise<void> {
      await exclusive(async () => rm(await lockPath(key), { force: true }));
    },
  };

  const slotPath = async (key: string, global: boolean): Promise<string> => {
    const folder = join(global ? globalBase : base, 'slots');
    await mkdir(folder, { recursive: true });
    return join(folder, `${encode(key)}.json`);
  };

  const slots: SlotStore = {
    async acquire(key: string, max: number, slotTtlMs: number, options: { global?: boolean } = {}): Promise<SlotGrant> {
      // Shared slots are shared across namespaces, so they serialise on the shared root.
      return exclusive(async () => {
        const path = await slotPath(key, options.global === true);
        const now = Date.now();
        const file = (await readJson<SlotFile>(path)) ?? { leases: {} };
        const leases = Object.fromEntries(Object.entries(file.leases).filter(([, expiresAt]) => expiresAt > now));
        if (Object.keys(leases).length >= max) {
          const earliest = Math.min(...Object.values(leases));
          return { granted: false, retryAfterMs: Math.max(1000, earliest - now) };
        }
        const token = randomBytes(16).toString('hex');
        leases[token] = now + slotTtlMs;
        await writeJson(path, { leases });
        return { granted: true, token };
      }, options.global ? globalBase : base);
    },
    async release(key: string, token: string, options: { global?: boolean } = {}): Promise<void> {
      await exclusive(async () => {
        const path = await slotPath(key, options.global === true);
        const file = await readJson<SlotFile>(path);
        if (!file) return;
        delete file.leases[token];
        await writeJson(path, file);
      }, options.global ? globalBase : base);
    },
  };

  return {
    kind: 'file',
    namespace,
    docs,
    locks,
    slots,
    maintain,
    capabilities: async (): Promise<Capabilities> => ({
      features: { storageIfMatch: true, storageWhereFilter: true, storageKeyPrefix: true, guardConcurrency: true },
      limits: { shieldLocksMonthly: 0, guardChecksMonthly: 0, storageDocumentCount: 0 },
    }),
  };
}
