import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureWorktree, removeWorktree, resetWorktree } from './worktrees.ts';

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
