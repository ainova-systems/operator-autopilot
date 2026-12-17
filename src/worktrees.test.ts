import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { baseRevision, ensureWorktree, offBranch, removeWorktree, resetWorktree } from './worktrees.ts';

const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim();

/** A remote, a main checkout of it on `main`, and the path a slot worktree goes to. */
function repository(t: { after: (fn: () => void) => void }): { remote: string; root: string; slot: string } {
  const dir = mkdtempSync(join(tmpdir(), 'operator-worktree-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const remote = join(dir, 'remote.git');
  const root = join(dir, 'project');
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch', 'main', remote]);
  execFileSync('git', ['clone', '--quiet', remote, root], { stdio: 'ignore' });
  writeFileSync(join(root, 'README.md'), 'one\n');
  writeFileSync(join(root, '.gitignore'), 'Temp/\n');
  git(root, 'add', 'README.md', '.gitignore');
  git(root, 'commit', '--quiet', '-m', 'first');
  git(root, 'push', '--quiet', 'origin', 'HEAD:main');
  return { remote, root, slot: join(dir, 'project-w1') };
}

test('a slot worktree is created detached at the remote base branch and locked', (t) => {
  const { root, slot } = repository(t);
  return (async () => {
    assert.equal(await ensureWorktree(root, slot), 'created');
    assert.equal(git(slot, 'rev-parse', 'HEAD'), git(root, 'rev-parse', 'origin/main'));
    assert.equal(git(slot, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
    assert.match(git(root, 'worktree', 'list', '--porcelain'), /locked/);
    assert.equal(await ensureWorktree(root, slot), 'exists');
  })();
});

test('a reset moves a clean slot to the newest base and removes its clean paths', (t) => {
  const { root, slot } = repository(t);
  return (async () => {
    await ensureWorktree(root, slot);
    writeFileSync(join(root, 'README.md'), 'two\n');
    git(root, 'commit', '--quiet', '-am', 'second');
    git(root, 'push', '--quiet', 'origin', 'HEAD:main');
    mkdirSync(join(slot, 'Temp'));
    writeFileSync(join(slot, 'Temp', 'scratch.txt'), 'x');
    assert.deepEqual(await resetWorktree(root, slot, ['Temp']), { reset: true });
    assert.equal(readFileSync(join(slot, 'README.md'), 'utf8'), 'two\n');
    assert.equal(existsSync(join(slot, 'Temp')), false);
  })();
});

test('a reset or a removal that would lose work leaves the slot as it is', (t) => {
  const { root, slot } = repository(t);
  return (async () => {
    await ensureWorktree(root, slot);
    writeFileSync(join(slot, 'README.md'), 'edited\n');
    assert.deepEqual(await resetWorktree(root, slot, []), { reset: false, reason: 'it has uncommitted changes' });
    git(slot, 'commit', '--quiet', '-am', 'detached work');
    assert.deepEqual(await resetWorktree(root, slot, []), { reset: false, reason: 'it has commits no branch holds' });
    assert.deepEqual(await removeWorktree(root, slot), { removed: false, reason: 'it has commits no branch holds' });
    assert.equal(readFileSync(join(slot, 'README.md'), 'utf8'), 'edited\n');
    // Work on a branch survives the worktree: the branch keeps it.
    git(slot, 'switch', '--quiet', '-c', 'feature/kept');
    assert.deepEqual(await removeWorktree(root, slot), { removed: true });
    assert.equal(existsSync(slot), false);
    assert.equal(git(root, 'log', '-1', '--format=%s', 'feature/kept'), 'detached work');
  })();
});

test('a slot with only ignored files left is removed', (t) => {
  const { root, slot } = repository(t);
  return (async () => {
    await ensureWorktree(root, slot);
    mkdirSync(join(slot, 'Temp'));
    writeFileSync(join(slot, 'Temp', 'build.log'), 'x');
    assert.deepEqual(await removeWorktree(root, slot), { removed: true });
    assert.equal(existsSync(slot), false);
    assert.doesNotMatch(git(root, 'worktree', 'list'), /project-w1/);
  })();
});

test('only a worktree of this repository at its own top is ever treated as a slot', (t) => {
  const { root, slot } = repository(t);
  return (async () => {
    // The main checkout, an ordinary directory inside it (git would act on the checkout), another repository.
    await assert.rejects(ensureWorktree(root, root), /is the main checkout/);
    const inside = join(root, 'plain');
    mkdirSync(inside);
    await assert.rejects(ensureWorktree(root, inside), /a directory inside .*, not a worktree of its own/);
    await assert.rejects(resetWorktree(root, inside, []), /not a worktree of its own/);
    await assert.rejects(removeWorktree(root, inside), /not a worktree of its own/);
    const other = join(slot, '..', 'other');
    execFileSync('git', ['init', '--quiet', other]);
    await assert.rejects(ensureWorktree(root, other), /belongs to another repository/);
    assert.equal(git(root, 'symbolic-ref', '--short', 'HEAD'), 'main', 'the main checkout keeps its branch');
    assert.equal(await ensureWorktree(root, slot), 'created');
    assert.equal(await ensureWorktree(root, slot), 'exists');
  })();
});

test('a clean path never leads the removal out of the slot through a symlink', (t) => {
  const { root, slot } = repository(t);
  return (async () => {
    // A committed `cache` link to a directory outside the checkout, and a clean path below it.
    const outside = join(slot, '..', 'outside');
    mkdirSync(join(outside, 'output'), { recursive: true });
    writeFileSync(join(outside, 'output', 'keep.txt'), 'keep');
    symlinkSync(outside, join(root, 'cache'));
    git(root, 'add', 'cache');
    git(root, 'commit', '--quiet', '-m', 'cache link');
    git(root, 'push', '--quiet', 'origin', 'HEAD:main');
    assert.equal(await ensureWorktree(root, slot), 'created');
    await assert.rejects(resetWorktree(root, slot, ['cache/output']), /clean path cache\/output leads out of the slot/);
    await assert.rejects(removeWorktree(root, slot, ['cache/output']), /leads out of the slot/);
    assert.equal(readFileSync(join(outside, 'output', 'keep.txt'), 'utf8'), 'keep');
    // A clean path that is itself a link is removed as a link.
    symlinkSync(outside, join(slot, 'scratch'));
    assert.deepEqual(await resetWorktree(root, slot, ['scratch']), { reset: true });
    assert.equal(existsSync(join(slot, 'scratch')), false);
    assert.equal(readFileSync(join(outside, 'output', 'keep.txt'), 'utf8'), 'keep');
  })();
});

/** Pushes a new commit to origin's `branch` from a clone of its own, so the main checkout has not seen it. */
function pushElsewhere(remote: string, branch: string, text: string): string {
  const other = mkdtempSync(join(tmpdir(), 'operator-worktree-other-'));
  try {
    execFileSync('git', ['clone', '--quiet', '--branch', branch, remote, join(other, 'c')], { stdio: 'ignore' });
    writeFileSync(join(other, 'c', 'README.md'), text);
    git(join(other, 'c'), 'commit', '--quiet', '-am', text.trim());
    git(join(other, 'c'), 'push', '--quiet', 'origin', `HEAD:${branch}`);
    return git(join(other, 'c'), 'rev-parse', 'HEAD');
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
}

test('with a base, a new and a reset slot start at freshly fetched origin/<base>, whatever the main checkout holds', (t) => {
  const { remote, root, slot } = repository(t);
  return (async () => {
    git(root, 'push', '--quiet', 'origin', 'HEAD:dev');
    // The main checkout is on another branch, and origin/dev moved after it last fetched.
    git(root, 'switch', '--quiet', '-c', 'feature-x');
    writeFileSync(join(root, 'README.md'), 'feature\n');
    git(root, 'commit', '--quiet', '-am', 'feature');
    const first = pushElsewhere(remote, 'dev', 'dev one\n');
    assert.equal(await ensureWorktree(root, slot, 'dev'), 'created');
    assert.equal(git(slot, 'rev-parse', 'HEAD'), first);
    const second = pushElsewhere(remote, 'dev', 'dev two\n');
    assert.deepEqual(await resetWorktree(root, slot, [], 'dev'), { reset: true });
    assert.equal(git(slot, 'rev-parse', 'HEAD'), second);
    assert.equal(readFileSync(join(slot, 'README.md'), 'utf8'), 'dev two\n');
    // The same holds on a detached HEAD.
    git(root, 'switch', '--quiet', '--detach', 'HEAD~1');
    assert.equal(await baseRevision(root, 'dev'), 'origin/dev');
  })();
});

test('with a base origin lacks, or a fetch that fails, no slot is prepared from another revision', (t) => {
  const { root, slot } = repository(t);
  return (async () => {
    await assert.rejects(ensureWorktree(root, slot, 'dev'), (error: Error & { code?: string }) => error.code === 'BASE_UNAVAILABLE' && /base dev is not available: origin has no such branch/.test(error.message));
    assert.equal(existsSync(slot), false, 'nothing was created');
    // A slot that exists keeps its commit and its clean paths when the base cannot be fetched.
    await ensureWorktree(root, slot);
    const before = git(slot, 'rev-parse', 'HEAD');
    mkdirSync(join(slot, 'Temp'));
    writeFileSync(join(slot, 'Temp', 'scratch.txt'), 'x');
    git(root, 'remote', 'set-url', 'origin', join(slot, '..', 'gone.git'));
    await assert.rejects(resetWorktree(root, slot, ['Temp'], 'main'), /base main is not available: fetching it from origin failed/);
    assert.equal(git(slot, 'rev-parse', 'HEAD'), before);
    assert.ok(existsSync(join(slot, 'Temp', 'scratch.txt')));
    git(root, 'remote', 'remove', 'origin');
    await assert.rejects(baseRevision(root, 'main'), /base main is not available: the main checkout has no remote named origin/);
  })();
});

test('without a base, a slot starts from the branch the main checkout holds, as before', (t) => {
  const { root, slot } = repository(t);
  return (async () => {
    git(root, 'switch', '--quiet', '-c', 'feature-x');
    writeFileSync(join(root, 'README.md'), 'feature\n');
    git(root, 'commit', '--quiet', '-am', 'feature');
    git(root, 'push', '--quiet', 'origin', 'HEAD:feature-x');
    assert.equal(await ensureWorktree(root, slot), 'created');
    assert.equal(git(slot, 'rev-parse', 'HEAD'), git(root, 'rev-parse', 'origin/feature-x'));
    git(root, 'switch', '--quiet', '--detach', 'main');
    assert.equal(await baseRevision(root), git(root, 'rev-parse', 'main'));
  })();
});

test('what the main checkout holds is read as a branch, a detached HEAD, or nothing when it is on the base', (t) => {
  const { root } = repository(t);
  return (async () => {
    assert.equal(await offBranch(root, 'main'), undefined);
    assert.equal(await offBranch(root, 'dev'), 'main');
    git(root, 'switch', '--quiet', '--detach', 'HEAD');
    assert.match(await offBranch(root, 'main') ?? '', /^a detached HEAD at [0-9a-f]+$/);
    assert.match(await offBranch(join(root, '..'), 'main') ?? '', /^no branch git can read \(/);
  })();
});
