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
/** A mutex whose holder never wrote its pid - it died between the two steps - is taken over after this. */
const MUTEX_ORPHAN_MS = 10_000;
/** How often a store removes what has expired; reads skip it meanwhile. */
const SWEEP_EVERY_MS = 10 * 60_000;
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
 * One host's state in a folder, with the same semantics as the Ainoflow driver: the default for a
 * project on one host, and the store of tests and dry runs. Processes on the host serialise through a
 * directory mutex, writes replace a file whole, and what has expired is removed every ten minutes.
 */
export function createFileBackend(dir: string, namespace: string): StateBackend {
  const base = join(dir, encode(namespace));
  const globalBase = join(dir, '_global');

  /** A directory mutex owned by a pid; it is taken over only when that process is gone. */
  async function exclusive<T>(work: () => Promise<T>, root: string = base): Promise<T> {
    const mutexPath = join(root, '.mutex');
    const owner = join(mutexPath, 'pid');
    await mkdir(root, { recursive: true });
    for (;;) {
      try {
        await mkdir(mutexPath);
        await writeFile(owner, String(process.pid));
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const holder = Number(await readFile(owner, 'utf8').catch(() => ''));
        const orphaned = !(Number.isInteger(holder) && holder > 0)
          && Date.now() - ((await stat(mutexPath).catch(() => undefined))?.mtimeMs ?? Date.now()) > MUTEX_ORPHAN_MS;
        if ((Number.isInteger(holder) && holder > 0 && !alive(holder)) || orphaned) await rm(mutexPath, { recursive: true, force: true });
        await sleep(5);
      }
    }
    try {
      return await work();
    } finally {
      await rm(mutexPath, { recursive: true, force: true });
    }
  }

  let lastSweep = 0;
  /** Removes expired documents, locks and slot leases and abandoned temporary files, re-reading each under the mutex. */
  async function sweep(now = Date.now()): Promise<void> {
    if (now - lastSweep < SWEEP_EVERY_MS) return;
    lastSweep = now;
    const files = async (folder: string): Promise<string[]> => {
      try { return (await readdir(folder)).map((name) => join(folder, name)); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    };
    const docFolders = await files(join(base, 'docs'));
    const paths = [...(await Promise.all(docFolders.map(files))).flat(), ...(await files(join(base, 'locks'))), ...(await files(join(base, 'slots')))];
    await exclusive(async () => {
      for (const path of paths) {
        if (path.endsWith('.tmp')) {
          const age = now - ((await stat(path).catch(() => undefined))?.mtimeMs ?? now);
          if (age > TEMP_ORPHAN_MS) await rm(path, { force: true });
          continue;
        }
        if (!path.endsWith('.json')) continue;
        const content = await readJson<Partial<DocFile<unknown> & LockFile & SlotFile>>(path);
        if (!content) continue;
        const expired = content.leases !== undefined
          ? Object.values(content.leases).every((expiresAt) => expiresAt <= now)
          : typeof content.expiresAt === 'number' && content.expiresAt <= now;
        if (expired) await rm(path, { force: true });
      }
    });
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
      const result = await exclusive(async (): Promise<'created' | 'exists'> => {
        const path = await docPath(collection, key);
        if (live(await readJson<DocFile<T>>(path))) return 'exists';
        await writeJson(path, { value, etag: newEtag(), expiresAt: ttlMs ? Date.now() + ttlMs : null });
        return 'created';
      });
      await sweep();
      return result;
    },
    async replace<T>(collection: string, key: string, value: T, options: { etag?: string; ttlMs?: number; missingIsConflict?: boolean } = {}): Promise<'written' | 'conflict'> {
      const result = await exclusive(async (): Promise<'written' | 'conflict'> => {
        const path = await docPath(collection, key);
        const current = live(await readJson<DocFile<T>>(path));
        if (options.etag !== undefined && current?.etag !== options.etag) return 'conflict';
        await writeJson(path, { value, etag: newEtag(), expiresAt: options.ttlMs ? Date.now() + options.ttlMs : null });
        return 'written';
      });
      await sweep();
      return result;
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
    capabilities: async (): Promise<Capabilities> => ({
      features: { storageIfMatch: true, storageWhereFilter: true, storageKeyPrefix: true, guardConcurrency: true },
      limits: { shieldLocksMonthly: 0, guardChecksMonthly: 0, storageDocumentCount: 0 },
    }),
  };
}
