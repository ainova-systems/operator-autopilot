import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseManifest } from './manifest.ts';
import { addExtraSlot, allocateExtraSlot, extraDir, extraMember, listExtraSlots, SLOT_DIRS_COLLECTION } from './slots.ts';
import { createFileBackend } from './state/file.ts';

const manifest = parseManifest(`
contract: 1
project: acme
pools:
  slot:
    workspaces:
      w: { count: 2, cwd: '../acme-{name}', herdr: acme, worktree: true, clean: [Temp] }
      fixed: { cwd: ../acme-fixed }
  plain: { workspaces: [d1] }
workflows:
  tasks: { operations: { discover: { kind: script, command: 'true' } } }
`, '/work/acme/operator.yaml').manifest;

test('an on-demand slot takes the next free name of the pool\'s managed group, and its template', () => {
  const now = new Date('2026-12-15T10:00:00Z');
  const first = allocateExtraSlot(manifest, [], 'slot', 'task-a', 'host-a', now);
  assert.deepEqual(first, { pool: 'slot', name: 'wx1', cwd: '../acme-wx1', herdr: 'acme', clean: ['Temp'], subject: 'task-a', createdAt: now.toISOString() });
  assert.equal(extraDir(manifest, first), '/work/acme-wx1', 'each host resolves it against its own checkout');
  assert.equal(allocateExtraSlot(manifest, [first], 'slot', 'task-b', 'host-a').name, 'wx2');
  assert.deepEqual(extraMember(manifest, first), { name: 'wx1', cwd: '/work/acme-wx1', herdr: 'acme', worktree: { clean: ['Temp'] } });
  assert.throws(() => allocateExtraSlot(manifest, [], 'plain', 'task-a', 'host-a'), /pool plain has no group of managed worktrees/);
  assert.throws(() => allocateExtraSlot(manifest, [], 'nowhere', 'task-a', 'host-a'), /pool nowhere is not a workspaces pool/);
});

test('slots added one after another never share a name', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'operator-slots-'));
  try {
    const docs = createFileBackend(dir, 'op-acme').docs;
    const added = await Promise.all([addExtraSlot(manifest, docs, 'slot', 'a', 'host-a'), addExtraSlot(manifest, docs, 'slot', 'b', 'host-a')]);
    assert.deepEqual(added.map((slot) => slot.name).sort(), ['wx1', 'wx2']);
    assert.deepEqual((await listExtraSlots(docs)).map((slot) => slot.subject).sort(), ['a', 'b']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an on-demand slot never gets a directory another slot already uses', () => {
  const crowded = parseManifest(`
contract: 1
project: acme
pools:
  slot:
    workspaces:
      w: { count: 1, cwd: '../acme-{name}', worktree: true }
      fixed: { cwd: ../acme-wx1, worktree: true }
workflows:
  tasks: { operations: { discover: { kind: script, command: 'true' } } }
`, '/work/acme/operator.yaml').manifest;
  const first = allocateExtraSlot(crowded, [], 'slot', 'task-a', 'host-a');
  assert.equal(first.name, 'wx2', 'wx1 would be the directory of member fixed');
  assert.equal(allocateExtraSlot(crowded, [first], 'slot', 'task-b', 'host-a').name, 'wx3');
});

test('two slots added at once in different pools are never given one directory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'operator-slots-'));
  try {
    // Pool a's next slot wx1x1 and pool b's next slot wx1 both template to ../slot-wx1x1.
    const tangled = parseManifest(`
contract: 1
project: acme
pools:
  a: { workspaces: { wx1: { count: 1, cwd: '../slot-{name}', worktree: true } } }
  b: { workspaces: { w: { count: 1, cwd: '../slot-{name}x1', worktree: true } } }
workflows:
  tasks: { operations: { discover: { kind: script, command: 'true' } } }
`, '/work/acme/operator.yaml').manifest;
    const docs = createFileBackend(dir, 'op-acme').docs;
    const added = await Promise.all([addExtraSlot(tangled, docs, 'a', 'task-a', 'host-a'), addExtraSlot(tangled, docs, 'b', 'task-b', 'host-a')]);
    const dirs = added.map((slot) => extraDir(tangled, slot));
    assert.notEqual(dirs[0], dirs[1]);
    assert.equal((await listExtraSlots(docs)).length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('two slots added at once never share a directory however it is spelled, nor a name in one pool', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'operator-slots-'));
  try {
    // One directory, /work/slot-wx1x1, spelled relative in pool a and absolute in pool b.
    const spelled = parseManifest(`
contract: 1
project: acme
pools:
  a: { workspaces: { wx1: { count: 1, cwd: '../slot-{name}', worktree: true } } }
  b: { workspaces: { w: { count: 1, cwd: '/work/slot-{name}x1', worktree: true } } }
workflows:
  tasks: { operations: { discover: { kind: script, command: 'true' } } }
`, '/work/acme/operator.yaml').manifest;
    const docs = createFileBackend(join(dir, 'one'), 'op-acme').docs;
    const both = await Promise.all([addExtraSlot(spelled, docs, 'a', 'task-a', 'host-a'), addExtraSlot(spelled, docs, 'b', 'task-b', 'host-a')]);
    assert.notEqual(extraDir(spelled, both[0]), extraDir(spelled, both[1]));
    // Two hosts adding to one hostless group at once: different directories, still different names.
    const hosted = parseManifest(`
contract: 1
project: acme
pools:
  slot:
    workspaces:
      f1: { host: h1, cwd: ../f1 }
      f2: { host: h2, cwd: ../f2 }
      w: { count: 1, cwd: '../acme-{name}', worktree: true }
workflows:
  tasks: { operations: { discover: { kind: script, command: 'true' } } }
`, '/work/acme/operator.yaml').manifest;
    const other = createFileBackend(join(dir, 'two'), 'op-acme').docs;
    const named = await Promise.all([addExtraSlot(hosted, other, 'slot', 'task-a', 'h1'), addExtraSlot(hosted, other, 'slot', 'task-b', 'h2')]);
    assert.notEqual(named[0].name, named[1].name);
    // A directory left taken by an add that stopped is skipped, not fought over.
    await other.create(SLOT_DIRS_COLLECTION, 'dleft', { pool: 'slot', name: 'wx9', host: 'h1', dir: '/work/acme-wx3', at: new Date().toISOString() });
    assert.equal((await addExtraSlot(hosted, other, 'slot', 'task-c', 'h1')).name, 'wx4');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
