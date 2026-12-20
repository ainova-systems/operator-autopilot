import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseManifest } from './manifest.ts';
import { addExtraSlot, allocateExtraSlot, extraDir, extraMember, listExtraSlots } from './slots.ts';
import { createFileBackend } from './state/file.ts';

const manifest = parseManifest(`
contract: 1
project: acme
state: { provider: file }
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
state: { provider: file }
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

test('two hosts adding a slot to one pool at once never both get one name', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'operator-slots-'));
  try {
    const hosted = parseManifest(`
contract: 1
project: acme
state: { provider: file }
pools:
  slot:
    workspaces:
      f1: { host: h1, cwd: ../f1 }
      f2: { host: h2, cwd: ../f2 }
      w: { count: 1, cwd: '../acme-{name}', worktree: true }
workflows:
  tasks: { operations: { discover: { kind: script, command: 'true' } } }
`, '/work/acme/operator.yaml').manifest;
    const docs = createFileBackend(dir, 'op-acme').docs;
    const named = await Promise.all([addExtraSlot(hosted, docs, 'slot', 'task-a', 'h1'), addExtraSlot(hosted, docs, 'slot', 'task-b', 'h2')]);
    assert.notEqual(named[0].name, named[1].name);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
