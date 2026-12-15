import { execFile } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-C', cwd, ...args], { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

async function gitOk(cwd: string, args: string[]): Promise<boolean> {
  try { await git(cwd, args); return true; } catch { return false; }
}

/**
 * The revision a slot starts from: the branch the main checkout holds, as its remote has it when there
 * is one. The remote branch is fetched first, so a new or reset slot starts from the current state.
 */
export async function baseRevision(root: string): Promise<string> {
  let branch: string | undefined;
  try { branch = await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']); } catch { branch = undefined; }
  if (!branch) return git(root, ['rev-parse', 'HEAD']);
  if (await gitOk(root, ['remote', 'get-url', 'origin'])) {
    await gitOk(root, ['fetch', '--quiet', 'origin', branch]);
    if (await gitOk(root, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`])) return `origin/${branch}`;
  }
  return branch;
}

/**
 * Why leaving the worktree's current state would lose work, or undefined when nothing would be lost:
 * changes not committed, or commits no branch and no remote branch holds. Files under the `clean`
 * paths are scratch the slot discards anyway, so they are not work.
 */
export async function wouldLoseWork(cwd: string, clean: string[] = []): Promise<string | undefined> {
  if ((await git(cwd, ['status', '--porcelain', '--', '.', ...clean.map((path) => `:(exclude)${path}`)])) !== '') return 'it has uncommitted changes';
  const stray = await git(cwd, ['rev-list', '-n', '1', 'HEAD', '--not', '--branches', '--remotes']);
  return stray === '' ? undefined : 'it has commits no branch holds';
}

/**
 * Refuses a directory that is not a worktree of the main checkout's repository at its own top: the
 * main checkout itself, an ordinary directory (git would act on the repository around it), or another
 * repository. Every change to a slot passes this first.
 */
export async function assertSlotWorktree(root: string, cwd: string): Promise<void> {
  const real = realpathSync(cwd);
  if (real === realpathSync(root)) throw new Error(`${cwd} is the main checkout, not a slot`);
  let top: string;
  let common: string;
  let rootCommon: string;
  try {
    top = realpathSync(await git(cwd, ['rev-parse', '--show-toplevel']));
    common = realpathSync(resolve(cwd, await git(cwd, ['rev-parse', '--git-common-dir'])));
    rootCommon = realpathSync(resolve(root, await git(root, ['rev-parse', '--git-common-dir'])));
  } catch {
    throw new Error(`${cwd} is not a git worktree`);
  }
  if (top !== real) throw new Error(`${cwd} is a directory inside ${top}, not a worktree of its own`);
  if (common !== rootCommon) throw new Error(`${cwd} belongs to another repository`);
}

/**
 * Removes a `clean` path of the slot. The directory it sits in must resolve inside the slot, so a
 * symlink in the path never leads the removal out of it; a symlink at the path itself is removed as
 * a link, not followed.
 */
async function removeInside(cwd: string, path: string): Promise<void> {
  const target = join(cwd, path);
  let present = true;
  try { lstatSync(target); } catch { present = false; }
  if (!present) return;
  const top = realpathSync(cwd);
  const parent = realpathSync(dirname(target));
  const inside = relative(top, parent);
  if (inside.startsWith('..') || resolve(top, inside) !== parent || inside.split(sep).includes('.git')) throw new Error(`clean path ${path} leads out of the slot`);
  await rm(target, { recursive: true, force: true });
}

/** Creates the slot's locked worktree of the main checkout unless it exists; an existing one must be a worktree of it. */
export async function ensureWorktree(root: string, cwd: string): Promise<'exists' | 'created'> {
  if (existsSync(cwd)) { await assertSlotWorktree(root, cwd); return 'exists'; }
  await mkdir(dirname(cwd), { recursive: true });
  await git(root, ['worktree', 'add', '--quiet', '--lock', '--detach', cwd, await baseRevision(root)]);
  return 'created';
}

/**
 * Returns the slot to the base revision for its next task and removes its `clean` paths. Nothing is
 * touched when that would lose work: the answer says why, and the next task finds the slot as it was.
 */
export async function resetWorktree(root: string, cwd: string, clean: string[]): Promise<{ reset: boolean; reason?: string }> {
  if (!existsSync(cwd)) return { reset: false, reason: 'it does not exist' };
  await assertSlotWorktree(root, cwd);
  const loses = await wouldLoseWork(cwd, clean);
  if (loses) return { reset: false, reason: loses };
  for (const path of clean) await removeInside(cwd, path);
  await git(cwd, ['checkout', '--quiet', '--detach', await baseRevision(root)]);
  return { reset: true };
}

/** Removes the slot's worktree, unless that would lose work. Its branches stay in the repository. */
export async function removeWorktree(root: string, cwd: string, clean: string[] = []): Promise<{ removed: boolean; reason?: string }> {
  if (!existsSync(cwd)) {
    await gitOk(root, ['worktree', 'prune']);
    return { removed: true };
  }
  await assertSlotWorktree(root, cwd);
  const loses = await wouldLoseWork(cwd, clean);
  if (loses) return { removed: false, reason: loses };
  for (const path of clean) await removeInside(cwd, path);
  await gitOk(root, ['worktree', 'unlock', cwd]);
  await git(root, ['worktree', 'remove', cwd]);
  return { removed: true };
}
