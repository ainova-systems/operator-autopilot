import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HOST_ORDERS_COLLECTION, listOrders, placeOrder, type HostOrder } from './orders.ts';
import { clearPause, requestPause } from './pause.ts';
import { createTestProject, type TestProject } from './test-support/project.ts';

const projects: TestProject[] = [];
after(async () => { for (const p of projects) await p.cleanup(); });

/** Orders pass between hosts, so the project names one: the daemon under test runs as it. */
const ONE_HOST = '  host-slot:\n    workspaces:\n      h: { count: 1, host: vm1, cwd: . }\n';

async function project(topLevel?: string): Promise<TestProject> {
  const created = await createTestProject({ pools: ONE_HOST, ...(topLevel ? { topLevel } : {}) });
  projects.push(created);
  return created;
}

/** One tick, then waits for the orders it took up. */
async function settle(daemon: ReturnType<TestProject['daemon']>): Promise<void> {
  await daemon.tick();
  await daemon.ordersIdle();
  await daemon.controlIdle();
}

const MARKING = "control: { update: \"printf x > updated.txt\", every: 1h }";

test('an update order runs the control update at once, a pause notwithstanding, and records what it did', async () => {
  const p = await project(MARKING);
  const daemon = p.daemon({ host: 'vm1' });
  assert.equal(await daemon.acquireLeader(), true);
  // Paused, the timed update does not run: what runs is the order.
  await requestPause(p.backend.docs, 'test', 'maintenance', new Date(), 'vm1');
  const order = await placeOrder(p.backend.docs, daemon.host, 'update', 'tester@laptop');
  await settle(daemon);
  const [done] = await listOrders(p.backend.docs, daemon.host);
  assert.equal(done?.id, order.id);
  assert.equal(done?.status, 'done');
  assert.equal(done?.result, 'updated; the manifest is unchanged');
  assert.ok(existsSync(join(p.root, 'updated.txt')));
  assert.ok(p.lines.some((line) => /carrying out an order .*action=update .*by=tester@laptop/.test(line)), 'who asked is logged');
  await settle(daemon);
  assert.equal((await listOrders(p.backend.docs)).length, 1, 'an order is carried out once');
});

test('a restart order stops the daemon so its service manager starts it again', async () => {
  const p = await project();
  const daemon = p.daemon({ host: 'vm1' });
  assert.equal(await daemon.acquireLeader(), true);
  await placeOrder(p.backend.docs, daemon.host, 'restart', 'tester@laptop');
  await settle(daemon);
  assert.equal(daemon.restartRequested, true);
  assert.equal((await listOrders(p.backend.docs))[0]?.status, 'done');
  assert.match((await listOrders(p.backend.docs))[0]?.result ?? '', /stopped for its service manager/);
});

test('a restart order is refused while the manifest on disk is one the daemon could not start on', async () => {
  const p = await project();
  const daemon = p.daemon({ host: 'vm1' });
  assert.equal(await daemon.acquireLeader(), true);
  // The file changed under the running daemon to one whose env file is gone: a restart into it would loop.
  await writeFile(p.manifest.path, `${await readFile(p.manifest.path, 'utf8')}envFile: gone.env\nenvKeys: [OPERATOR_TEST_ORDER_KEY]\n`);
  await placeOrder(p.backend.docs, daemon.host, 'restart', 'tester@laptop');
  await settle(daemon);
  assert.equal(daemon.restartRequested, false);
  const [refused] = await listOrders(p.backend.docs);
  assert.equal(refused?.status, 'failed');
  assert.match(refused?.result ?? '', /^refused: the daemon could not start on the manifest on disk \(cannot read env file .*gone\.env\)/);
});

test('a restart order on a manifest whose env file holds what it needs restarts the daemon', async () => {
  const p = await project();
  await writeFile(join(p.root, 'present.env'), 'OPERATOR_TEST_ORDER_PRESENT=1\n');
  await writeFile(p.manifest.path, `${await readFile(p.manifest.path, 'utf8')}envFile: present.env\nenvKeys: [OPERATOR_TEST_ORDER_PRESENT]\n`);
  const daemon = p.daemon({ host: 'vm1' });
  assert.equal(await daemon.acquireLeader(), true);
  await placeOrder(p.backend.docs, daemon.host, 'restart', 'tester@laptop');
  await settle(daemon);
  assert.equal(daemon.restartRequested, true);
  assert.equal((await listOrders(p.backend.docs))[0]?.status, 'done');
});

test('an order with an unknown action, or an update the manifest does not declare, is refused and recorded; another host\'s is left to it', async () => {
  const p = await project();
  const daemon = p.daemon({ host: 'vm1' });
  assert.equal(await daemon.acquireLeader(), true);
  const forged: HostOrder = { id: 'f1', host: daemon.host, action: 'rm -rf .' as never, by: 'someone', at: new Date().toISOString(), status: 'pending' };
  await p.backend.docs.create(HOST_ORDERS_COLLECTION, `${daemon.host}.f1`, forged);
  await placeOrder(p.backend.docs, daemon.host, 'update', 'tester@laptop');
  const elsewhere = await placeOrder(p.backend.docs, 'vm9', 'restart', 'tester@laptop');
  await settle(daemon);
  const byId = new Map((await listOrders(p.backend.docs)).map((order) => [order.id, order]));
  assert.equal(byId.get('f1')?.status, 'failed');
  assert.match(byId.get('f1')?.result ?? '', /^refused: "rm -rf \." is no action; only update, restart are carried out$/);
  const update = [...byId.values()].find((order) => order.action === 'update');
  assert.equal(update?.status, 'failed');
  assert.equal(update?.result, 'the manifest declares no control update');
  assert.equal(byId.get(elsewhere.id)?.status, 'pending');
  assert.equal(daemon.restartRequested, false);
  await assert.rejects(placeOrder(p.backend.docs, daemon.host, 'shell', 'tester@laptop'), /an order is one of update, restart/);
});

test('an update order waits for a timed update already running, never running beside it', async () => {
  const p = await project("control: { update: \"mkdir .updating || exit 9; sleep 1; rmdir .updating; printf x >> runs.txt\", every: 1h }");
  const daemon = p.daemon({ host: 'vm1' });
  assert.equal(await daemon.acquireLeader(), true);
  await placeOrder(p.backend.docs, daemon.host, 'update', 'tester@laptop');
  // The first tick starts the timed update and the order pass at once.
  await settle(daemon);
  const [order] = await listOrders(p.backend.docs, daemon.host);
  assert.equal(order?.status, 'done', order?.result);
  assert.equal(await readFile(join(p.root, 'runs.txt'), 'utf8'), 'xx');
});

test('an update order that brings a changed manifest restarts the daemon once the pause ends; one that brings an invalid manifest fails and keeps it', async () => {
  const changed = await project("control: { update: \"printf '# pulled\\\\n' >> operator.yaml\", every: 1h }");
  const first = changed.daemon({ host: 'vm1' });
  assert.equal(await first.acquireLeader(), true);
  await requestPause(changed.backend.docs, 'test', 'only the order runs', new Date(), 'vm1');
  await placeOrder(changed.backend.docs, 'vm1', 'update', 'tester@laptop');
  await settle(first);
  // A start ends a pause, so the restart waits for it rather than ending it unasked.
  assert.match((await listOrders(changed.backend.docs))[0]?.result ?? '', /^updated; the manifest changed; the daemon restarts to load it once the host is no longer paused/);
  assert.equal(first.restartRequested, false);
  await clearPause(changed.backend.docs, 'vm1');
  await settle(first);
  assert.equal(first.restartRequested, true);
  const invalid = await project("control: { update: \"printf 'bogus: [\\\\n' >> operator.yaml\", every: 1h }");
  const second = invalid.daemon({ host: 'vm1' });
  assert.equal(await second.acquireLeader(), true);
  await requestPause(invalid.backend.docs, 'test', 'only the order runs', new Date(), 'vm1');
  await placeOrder(invalid.backend.docs, 'vm1', 'update', 'tester@laptop');
  await settle(second);
  const [order] = await listOrders(invalid.backend.docs);
  assert.equal(order?.status, 'failed');
  assert.match(order?.result ?? '', /does not validate/);
  assert.equal(second.restartRequested, false);
});

test('a project on one host reads no orders', async () => {
  const p = await createTestProject({ topLevel: MARKING });
  projects.push(p);
  const daemon = p.daemon();
  assert.equal(await daemon.acquireLeader(), true);
  await placeOrder(p.backend.docs, daemon.host, 'restart', 'tester@laptop');
  await settle(daemon);
  assert.equal(daemon.restartRequested, false);
  assert.equal((await listOrders(p.backend.docs))[0]?.status, 'pending');
});
