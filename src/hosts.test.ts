import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { Daemon, UNKNOWN_OPERATION_GRACE_MS } from './daemon.ts';
import { enqueue } from './jobs.ts';
import { processIdentity, readJsonFile, runPath, sameProcess, type WrapperInfo } from './runfiles.ts';
import { parseManifest } from './manifest.ts';
import { clearPause, requestPause } from './pause.ts';
import { coolingProvider, rememberQuota } from './provider-quota.ts';
import { absentHerdr, jobsBy, pollUntil, createTestProject, type TestProject } from './test-support/project.ts';

const projects: TestProject[] = [];
after(async () => { for (const p of projects) await p.cleanup(); });

// Two hosts share one state: vm1 runs h1 and h2, vm2 runs r1.
const HOSTED = {
  pools: '  host-slot:\n    workspaces:\n      h: { count: 2, host: vm1, cwd: . }\n      r: { count: 1, host: vm2, cwd: . }\n  per: { limit: 1, perHost: true }\n',
  extraOperations: '      hosted: { kind: agent, engine: command, command: node scripts/fake-agent.mjs, pool: host-slot, timeout: 30m }\n      counted: { kind: agent, engine: command, command: node scripts/fake-agent.mjs, pool: per, timeout: 30m }',
};

async function hosted(): Promise<TestProject> {
  const p = await createTestProject(HOSTED);
  projects.push(p);
  return p;
}

function hostedJob(p: TestProject, subject: string, member?: string) {
  return enqueue(p.daemon().jobs, { project: 'demo', workflow: 'demo', operation: 'hosted', subject, input: { seconds: 1 }, trigger: { id: subject, name: 'test', kind: 'manual' }, ...(member ? { member } : {}) });
}

test('a counted group names its members and fills {name}; each member keeps its host', () => {
  const { manifest } = parseManifest(`
contract: 1
project: p
state: { provider: ainoflow }
pools:
  slots:
    workspaces:
      d: { count: 2, host: vm1, cwd: '../repo-{name}', herdr: 'repo-{name}' }
      a1: { host: vm2 }
  codex: { limit: 2, perHost: true }
workflows:
  w:
    triggers: [{ on: poke, run: s }]
    operations:
      s: { kind: script, command: node s.mjs }
`, '/work/control/operator.yaml');
  assert.deepEqual(manifest.pools.get('slots'), { kind: 'workspaces', name: 'slots', members: [
    { name: 'd1', cwd: '/work/repo-d1', herdr: 'repo-d1', host: 'vm1' },
    { name: 'd2', cwd: '/work/repo-d2', herdr: 'repo-d2', host: 'vm1' },
    { name: 'a1', cwd: '/work/control', herdr: 'a1', host: 'vm2' },
  ] });
  assert.equal((manifest.pools.get('codex') as { perHost: boolean }).perHost, true);
});

test('a member named twice, or a limit both shared and per host, is refused', () => {
  assert.throws(() => parseManifest('contract: 1\nproject: p\nstate: { provider: ainoflow }\npools:\n  s: { workspaces: { d: { count: 2 }, d1: {} } }\n  c: { limit: 1, shared: true, perHost: true }\nworkflows:\n  w:\n    triggers: [{ on: poke, run: s }]\n    operations:\n      s: { kind: script, command: node s.mjs }\n', '/r/operator.yaml'),
    (error: Error) => /workspace d1 is declared twice/.test(error.message) && /set at most one of shared or perHost/.test(error.message));
});

test('each host runs its own daemon and starts only the jobs of its own workspaces', async () => {
  const p = await hosted();
  const vm1 = p.daemon({ host: 'vm1' });
  const vm2 = p.daemon({ host: 'vm2' });
  assert.equal(await vm1.acquireLeader(), true);
  assert.equal(await vm2.acquireLeader(), true, 'a second host is not a standby');
  await hostedJob(p, 'remote', 'r1');
  await vm1.poll();
  const left = (await jobsBy(vm1, 'hosted', 'remote'))[0];
  assert.equal(left?.status, 'queued', 'vm1 leaves a job for vm2\'s workspace');
  assert.equal(left?.waitingFor, undefined, 'and writes nothing on it');
  await vm2.poll();
  const taken = (await jobsBy(vm2, 'hosted', 'remote'))[0];
  assert.equal(taken?.status, 'running');
  assert.equal(taken?.run?.host, 'vm2');
  await hostedJob(p, 'any');
  await vm1.poll();
  const any = (await jobsBy(vm1, 'hosted', 'any'))[0];
  assert.equal(any?.run?.host, 'vm1');
  assert.equal(any?.member, 'h1');
  await pollUntil(vm2, async () => (await jobsBy(vm2, 'hosted', 'remote'))[0]?.status === 'done');
  await pollUntil(vm1, async () => (await jobsBy(vm1, 'hosted', 'any'))[0]?.status === 'done');
});

test('a job of an operation this host does not have waits for it to load a newer manifest, and fails when it never does', async () => {
  const p = await hosted();
  const vm1 = p.daemon({ host: 'vm1' });
  await vm1.acquireLeader();
  const { id } = await enqueue(vm1.jobs, { project: 'demo', workflow: 'added', operation: 'collect', subject: '', input: {}, trigger: { id: 'added', name: 'every 1800s', kind: 'timer' } });
  const start = Date.parse((await vm1.jobs.get(id))!.createdAt);
  await vm1.poll(new Date(start));
  await vm1.poll(new Date(start + UNKNOWN_OPERATION_GRACE_MS - 1));
  assert.equal((await vm1.jobs.get(id))?.status, 'queued');
  await requestPause(p.backend.docs, 'test', 'hold vm1', new Date(), 'vm1');
  await vm1.poll(new Date(start + UNKNOWN_OPERATION_GRACE_MS));
  await clearPause(p.backend.docs, 'vm1');
  await vm1.poll(new Date(start + UNKNOWN_OPERATION_GRACE_MS + 1));
  assert.equal((await vm1.jobs.get(id))?.status, 'queued', 'a host back from a pause gets time to load the change');
  await vm1.poll(new Date(start + 2 * UNKNOWN_OPERATION_GRACE_MS + 1));
  const failed = await vm1.jobs.get(id);
  assert.equal(failed?.status, 'failed');
  assert.match(failed?.outcome?.failure?.reason ?? '', /added\/collect is not configured/);
});

test('a job one host does not know is started by the daemon whose manifest has it', async () => {
  const p = await hosted();
  const workflows = new Map(p.manifest.workflows);
  workflows.delete('demo');
  const older = new Daemon({ manifest: { ...p.manifest, workflows }, backend: p.backend, log: p.log, herdr: absentHerdr, host: 'vm1' });
  await older.acquireLeader();
  const { id } = await hostedJob(p, 'skew', 'h1');
  await older.poll();
  assert.equal((await older.jobs.get(id))?.status, 'queued');
  await p.backend.locks.release('leader.vm1');
  const updated = p.daemon({ host: 'vm1' });
  assert.equal(await updated.acquireLeader(), true);
  await pollUntil(updated, async () => (await updated.jobs.get(id))?.status === 'done');
});

test('restarts do not keep a job of an operation no host has queued for ever', async () => {
  const p = await hosted();
  const first = p.daemon({ host: 'vm1' });
  await first.acquireLeader();
  const { id } = await enqueue(first.jobs, { project: 'demo', workflow: 'added', operation: 'collect', subject: '', input: {}, trigger: { id: 'added', name: 'test', kind: 'manual' } });
  const start = Date.parse((await first.jobs.get(id))!.createdAt);
  await first.poll(new Date(start));
  let daemon = first;
  for (let minutes = 4; minutes < 60; minutes += 4) {
    await p.backend.locks.release('leader.vm1');
    daemon = p.daemon({ host: 'vm1' });
    assert.equal(await daemon.acquireLeader(), true);
    await daemon.poll(new Date(start + minutes * 60_000));
    assert.equal((await daemon.jobs.get(id))?.status, 'queued', `still waiting after ${minutes} minutes`);
  }
  await p.backend.locks.release('leader.vm1');
  daemon = p.daemon({ host: 'vm1' });
  await daemon.acquireLeader();
  await daemon.poll(new Date(start + 2 * UNKNOWN_OPERATION_GRACE_MS));
  assert.equal((await daemon.jobs.get(id))?.status, 'failed', 'a restart every few minutes no longer keeps it queued');
});

test('the wait counts from the latest queueing, so a retry queued later waits again', async () => {
  const p = await hosted();
  const daemon = p.daemon({ host: 'vm1' });
  await daemon.acquireLeader();
  const { id } = await enqueue(daemon.jobs, { project: 'demo', workflow: 'added', operation: 'collect', subject: '', input: {}, trigger: { id: 'added', name: 'test', kind: 'manual' } });
  const created = Date.parse((await daemon.jobs.get(id))!.createdAt);
  const retried = created + 3 * UNKNOWN_OPERATION_GRACE_MS;
  await daemon.jobs.update(id, (job) => { job.history.push({ at: new Date(retried).toISOString(), event: 'retry scheduled' }); return job; });
  await daemon.poll(new Date(retried + 1));
  assert.equal((await daemon.jobs.get(id))?.status, 'queued', 'a job queued again for a retry gets the whole wait');
  await daemon.poll(new Date(retried + 2 * UNKNOWN_OPERATION_GRACE_MS));
  assert.equal((await daemon.jobs.get(id))?.status, 'failed');
});

test('in a dry run a job of an operation the manifest does not have fails at once, even with named hosts', async () => {
  const p = await hosted();
  const daemon = p.daemon({ host: 'vm1', dryRun: true });
  await daemon.acquireLeader();
  const { id } = await enqueue(daemon.jobs, { project: 'demo', workflow: 'added', operation: 'collect', subject: '', input: {}, trigger: { id: 'added', name: 'test', kind: 'manual' } });
  await daemon.poll();
  assert.equal((await daemon.jobs.get(id))?.status, 'failed');
});

test('a job of a disabled workflow waits like one of an operation the host does not have', async () => {
  const p = await hosted();
  const workflows = new Map(p.manifest.workflows);
  workflows.set('demo', { ...workflows.get('demo')!, enabled: false });
  const daemon = new Daemon({ manifest: { ...p.manifest, workflows }, backend: p.backend, log: p.log, herdr: absentHerdr, host: 'vm1' });
  await daemon.acquireLeader();
  const { id } = await hostedJob(p, 'disabled', 'h1');
  const start = Date.parse((await daemon.jobs.get(id))!.createdAt);
  await daemon.poll(new Date(start));
  assert.equal((await daemon.jobs.get(id))?.status, 'queued');
  await daemon.poll(new Date(start + 2 * UNKNOWN_OPERATION_GRACE_MS));
  assert.equal((await daemon.jobs.get(id))?.status, 'failed');
});

test('the wait for a newer manifest is longer by the control interval', async () => {
  const p = await hosted();
  const everyMs = 10 * 60_000;
  const daemon = new Daemon({ manifest: { ...p.manifest, control: { update: 'true', everyMs, timeoutMs: 60_000 } }, backend: p.backend, log: p.log, herdr: absentHerdr, host: 'vm1' });
  await daemon.acquireLeader();
  const { id } = await enqueue(daemon.jobs, { project: 'demo', workflow: 'added', operation: 'collect', subject: '', input: {}, trigger: { id: 'added', name: 'test', kind: 'manual' } });
  const start = Date.parse((await daemon.jobs.get(id))!.createdAt);
  await daemon.poll(new Date(start));
  await daemon.poll(new Date(start + UNKNOWN_OPERATION_GRACE_MS + everyMs - 1));
  assert.equal((await daemon.jobs.get(id))?.status, 'queued');
  await daemon.poll(new Date(start + UNKNOWN_OPERATION_GRACE_MS + everyMs));
  assert.equal((await daemon.jobs.get(id))?.status, 'failed');
});

test('without named hosts a job of an operation the manifest does not have fails at once', async () => {
  const p = await createTestProject();
  projects.push(p);
  const daemon = p.daemon();
  await daemon.acquireLeader();
  const { id } = await enqueue(daemon.jobs, { project: 'demo', workflow: 'added', operation: 'collect', subject: '', input: {}, trigger: { id: 'added', name: 'test', kind: 'manual' } });
  await daemon.poll();
  assert.equal((await daemon.jobs.get(id))?.status, 'failed');
});

test('a pause holds only the host it was asked on', async () => {
  const p = await hosted();
  const vm1 = p.daemon({ host: 'vm1' });
  const vm2 = p.daemon({ host: 'vm2' });
  await vm1.acquireLeader();
  await vm2.acquireLeader();
  await requestPause(p.backend.docs, 'test', 'restart vm1', new Date(), 'vm1');
  await hostedJob(p, 'mine', 'h1');
  await hostedJob(p, 'theirs', 'r1');
  await vm1.poll();
  await vm2.poll();
  assert.equal((await jobsBy(vm1, 'hosted', 'mine'))[0]?.status, 'queued');
  assert.equal((await jobsBy(vm2, 'hosted', 'theirs'))[0]?.status, 'running');
  await pollUntil(vm2, async () => (await jobsBy(vm2, 'hosted', 'theirs'))[0]?.status === 'done');
});

test('a provider cooldown is kept per host', async () => {
  const p = await hosted();
  const now = Date.now();
  const until = new Date(now + 3_600_000).toISOString();
  await rememberQuota(p.backend.docs, { id: 'q1', provider: 'claude', until, detectedAt: new Date(now).toISOString(), explicitReset: true, reason: 'test' }, 'vm1');
  assert.equal((await coolingProvider(p.backend.docs, 'claude', now, 'vm1'))?.until, until);
  assert.equal(await coolingProvider(p.backend.docs, 'claude', now, 'vm2'), undefined);
  assert.equal(await coolingProvider(p.backend.docs, 'claude', now), undefined);
});

test('an exclusive operation runs once across hosts polling at the same moment', async () => {
  const p = await hosted();
  const vm1 = p.daemon({ host: 'vm1' });
  const vm2 = p.daemon({ host: 'vm2' });
  await vm1.acquireLeader();
  await vm2.acquireLeader();
  for (const id of ['x', 'y']) await enqueue(vm1.jobs, { project: 'demo', workflow: 'demo', operation: 'discover', subject: '', input: {}, trigger: { id, name: 'test', kind: 'manual' } });
  await Promise.all([vm1.poll(), vm2.poll()]);
  const statuses = (await jobsBy(vm1, 'discover')).map((job) => job.status).sort();
  assert.deepEqual(statuses, ['queued', 'running']);
  await pollUntil(vm1, async () => (await jobsBy(vm1, 'discover')).every((job) => job.status !== 'running' && job.status !== 'queued'));
});

test('a perHost limit pool counts each host on its own', async () => {
  const p = await hosted();
  const vm1 = p.daemon({ host: 'vm1' });
  const vm2 = p.daemon({ host: 'vm2' });
  await vm1.acquireLeader();
  await vm2.acquireLeader();
  for (const subject of ['c1', 'c2', 'c3']) await enqueue(vm1.jobs, { project: 'demo', workflow: 'demo', operation: 'counted', subject, input: { seconds: 1 }, trigger: { id: subject, name: 'test', kind: 'manual' } });
  await vm1.poll();
  await vm2.poll();
  const jobs = await jobsBy(vm1, 'counted');
  assert.deepEqual(jobs.filter((job) => job.status === 'running').map((job) => job.run?.host).sort(), ['vm1', 'vm2']);
  assert.equal(jobs.filter((job) => job.status === 'queued').length, 1);
  await pollUntil(vm1, async () => { await vm2.poll(); return (await jobsBy(vm1, 'counted')).every((job) => job.status === 'done'); });
});

test('a hosted daemon waits while a daemon without hosts holds the project lease', async () => {
  const p = await hosted();
  const legacy = await p.backend.locks.acquire('leader', 60_000, 'old');
  assert.equal(await p.daemon({ host: 'vm1' }).acquireLeader(), false);
  await p.backend.locks.release('leader');
  assert.ok(legacy.acquired);
  assert.equal(await p.daemon({ host: 'vm1' }).acquireLeader(), true);
});

test('the wrapper records the host the daemon goes by', async () => {
  const p = await hosted();
  const vm2 = p.daemon({ host: 'vm2' });
  await vm2.acquireLeader();
  await hostedJob(p, 'named', 'r1');
  await vm2.poll();
  const job = (await jobsBy(vm2, 'hosted', 'named'))[0];
  await pollUntil(vm2, async () => (await readJsonFile<WrapperInfo>(runPath(job?.run?.runDir ?? '', 'wrapper'))) !== undefined);
  assert.equal((await readJsonFile<WrapperInfo>(runPath(job?.run?.runDir ?? '', 'wrapper')))?.host, 'vm2');
  await pollUntil(vm2, async () => (await jobsBy(vm2, 'hosted', 'named'))[0]?.status === 'done');
});

test('a run whose job another daemon took over is stopped on its own host', async () => {
  const p = await hosted();
  const vm2 = p.daemon({ host: 'vm2' });
  await vm2.acquireLeader();
  const { id } = await enqueue(vm2.jobs, { project: 'demo', workflow: 'demo', operation: 'hosted', subject: 'long', input: { seconds: 30 }, trigger: { id: 'long', name: 'test', kind: 'manual' }, member: 'r1' });
  await vm2.poll();
  const started = (await vm2.jobs.get(id))?.run?.runDir ?? '';
  await pollUntil(vm2, async () => (await readJsonFile<WrapperInfo>(runPath(started, 'wrapper'))) !== undefined);
  const wrapper = await readJsonFile<WrapperInfo>(runPath(started, 'wrapper'));
  // What a host that found the lease expired writes: the attempt requeued, its run gone.
  await vm2.jobs.update(id, (job) => { job.status = 'queued'; job.attempt += 1; delete job.run; job.notBefore = new Date(Date.now() + 3_600_000).toISOString(); return job; });
  await vm2.poll();
  await pollUntil(vm2, async () => { try { process.kill(wrapper?.pid ?? 0, 0); return false; } catch { return true; } });
  // Its workspace is free again on this host: the next job for the member starts instead of waiting.
  const next = await enqueue(vm2.jobs, { project: 'demo', workflow: 'demo', operation: 'hosted', subject: 'next', input: { seconds: 1 }, trigger: { id: 'next', name: 'test', kind: 'manual' }, member: 'r1' });
  await pollUntil(vm2, async () => (await vm2.jobs.get(next.id))?.status === 'done', 20_000);
});

test('a restarted daemon still stops a run taken over before its first observation', async () => {
  const p = await hosted();
  const first = p.daemon({ host: 'vm2' });
  await first.acquireLeader();
  const { id } = await enqueue(first.jobs, { project: 'demo', workflow: 'demo', operation: 'hosted', subject: 'early', input: { seconds: 30 }, trigger: { id: 'early', name: 'test', kind: 'manual' }, member: 'r1' });
  await first.poll();
  const runDir = (await first.jobs.get(id))?.run?.runDir ?? '';
  await pollUntil(first, async () => (await readJsonFile<WrapperInfo>(runPath(runDir, 'wrapper'))) !== undefined);
  const wrapper = await readJsonFile<WrapperInfo>(runPath(runDir, 'wrapper'));
  first.stop();
  await first.jobs.update(id, (job) => { job.status = 'queued'; job.attempt += 1; delete job.run; job.notBefore = new Date(Date.now() + 3_600_000).toISOString(); return job; });
  await p.backend.locks.release('leader.vm2');
  const second = p.daemon({ host: 'vm2' });
  assert.equal(await second.acquireLeader(), true);
  await second.poll();
  await pollUntil(second, async () => { try { process.kill(wrapper?.pid ?? 0, 0); return false; } catch { return true; } });
});

test('after a restart the superseded attempt is stopped and the current one keeps running', async () => {
  const p = await hosted();
  const first = p.daemon({ host: 'vm2' });
  await first.acquireLeader();
  const { id } = await enqueue(first.jobs, { project: 'demo', workflow: 'demo', operation: 'hosted', subject: 'twice', input: { seconds: 30 }, trigger: { id: 'twice', name: 'test', kind: 'manual' }, member: 'r1' });
  await first.poll();
  const oldDir = (await first.jobs.get(id))?.run?.runDir ?? '';
  await pollUntil(first, async () => (await readJsonFile<WrapperInfo>(runPath(oldDir, 'wrapper'))) !== undefined);
  const old = await readJsonFile<WrapperInfo>(runPath(oldDir, 'wrapper'));
  first.stop();
  await first.jobs.update(id, (job) => { job.status = 'queued'; job.attempt += 1; job.input = { seconds: 3 }; delete job.run; return job; });
  await p.backend.locks.release('leader.vm2');
  await p.backend.locks.release('member.host-slot.r1');
  const second = p.daemon({ host: 'vm2' });
  assert.equal(await second.acquireLeader(), true);
  await pollUntil(second, async () => (await second.jobs.get(id))?.status === 'running');
  const alive = (pid: number | undefined): boolean => { try { process.kill(pid ?? 0, 0); return true; } catch { return false; } };
  await pollUntil(second, async () => !alive(old?.pid));
  await pollUntil(second, async () => (await second.jobs.get(id))?.status === 'done');
  assert.equal((await second.jobs.get(id))?.attempt, 2);
});

test('a process counts as the recorded one only while boot and start ticks match', async () => {
  const self = processIdentity(process.pid);
  // Linux reads /proc and macOS asks sysctl and ps; elsewhere nothing is ever signalled from a record.
  if (process.platform === 'linux' || process.platform === 'darwin') assert.ok(self, 'this system can tell a process from a reused pid');
  if (!self) return;
  assert.equal(await sameProcess(process.pid, self), true);
  assert.equal(await sameProcess(process.pid, { ...self, ticks: self.ticks + 1 }), false, 'a reused pid starts at another tick');
  assert.equal(await sameProcess(process.pid, { ...self, boot: 'another-boot' }), false);
  assert.equal(await sameProcess(process.pid, undefined), false, 'a record without identity is left alone');
});
