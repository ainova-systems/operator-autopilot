import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { JobStore, type JobRecord } from './jobs.ts';
import { readPause } from './pause.ts';
import { CLI_ENTRY } from './launch.ts';
import { coolingProvider, rememberQuota } from './provider-quota.ts';
import { createTestProject, pollUntil, type TestProject } from './test-support/project.ts';
import { runPath } from './runfiles.ts';

const run = promisify(execFile);
// The CLI under test must never reach the herdr of the session running the suite: a daemon placing a
// run there opens a real tab, and one killed mid-test leaves it open. An unreachable socket makes
// every herdr placement degrade to headless, exactly as on a host without herdr.
const env = { ...process.env, HERDR_SOCKET_PATH: join(tmpdir(), 'operator-cli-test-no-herdr.sock') };
const projects: TestProject[] = [];
const children: ChildProcess[] = [];
after(async () => {
  for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
  for (const p of projects) await p.cleanup();
});

async function cli(args: string[], extraEnv: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI_ENTRY, ...args], { env: { ...env, ...extraEnv } });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code: number; stdout: string; stderr: string };
    return { code: failed.code, stdout: failed.stdout, stderr: failed.stderr };
  }
}

test('help, version and usage errors answer with the right exit codes', async () => {
  assert.equal((await cli(['--help'])).code, 0);
  assert.match((await cli(['--version'])).stdout, /^\d+\.\d+\.\d+\n$/);
  assert.equal((await cli(['frobnicate'])).code, 2);
  assert.equal((await cli(['trigger', 'only-workflow'])).code, 2);
});

test('validate and trigger work against a project', async () => {
  const p = await createTestProject();
  projects.push(p);
  const manifest = join(p.root, 'operator.yaml');
  const validated = await cli(['validate', '--manifest', manifest, '--describe']);
  assert.equal(validated.code, 0, validated.stderr + validated.stdout);
  assert.match(validated.stdout, /ok: .* project demo, 1 workflow\(s\), 6 operation\(s\), 2 pool\(s\), state file ready/);
  assert.match(validated.stdout, /^no base: the main checkout is not a git checkout, and the manifest names no base$/m, 'describe says which base slots start from');
  await writeFile(manifest, `${await readFile(manifest, 'utf8')}\nbase: dev\n`);
  const configured = await cli(['validate', '--manifest', manifest, '--describe', '--offline', '--json']);
  assert.deepEqual(JSON.parse(configured.stdout).base, { name: 'dev', source: 'manifest' });
  const described = await cli(['validate', '--manifest', manifest, '--describe', '--offline']);
  assert.match(described.stdout, /^base dev, configured in the manifest: slots start from origin\/dev, freshly fetched$/m);
  assert.match(described.stdout, /^warning: base: the main checkout is on no branch git can read \(.*\), not the base dev/m);
  const first = await cli(['trigger', 'demo', 'poke', '--manifest', manifest, '--id', 'hook-1']);
  const second = await cli(['trigger', 'demo', 'poke', '--manifest', manifest, '--id', 'hook-1']);
  assert.match(first.stdout, /^queued job j/);
  assert.match(second.stdout, /^duplicate, dropped: job j/);
});

async function waitFor(store: JobStore, predicate: (jobs: JobRecord[]) => boolean, timeoutMs = 30_000): Promise<JobRecord[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const jobs = await store.list();
    if (predicate(jobs)) return jobs;
    await sleep(200);
  }
  throw new Error('condition not reached');
}

test('a claude agent placed in a tab is warned about by validate and at daemon start, and is no error', async () => {
  const p = await createTestProject({ extraOperations: "      watched:  { kind: agent, engine: claude, prompt: 'Do {subject}', placement: herdr }" });
  projects.push(p);
  const manifest = join(p.root, 'operator.yaml');
  const warning = /^warning: workflows\.demo\.operations\.watched: kind agent with engine claude in a herdr tab shows claude -p output nobody can talk to; use kind: interactive for work a person should steer$/m;
  const validated = await cli(['validate', '--manifest', manifest, '--offline']);
  assert.equal(validated.code, 0, validated.stderr + validated.stdout);
  assert.match(validated.stdout + validated.stderr, warning);
  const child = spawn(process.execPath, [CLI_ENTRY, 'run', '--dry-run', '--manifest', manifest], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let stderr = '';
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no warning at daemon start: ${stderr}`)), 20_000);
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); if (warning.test(stderr)) { clearTimeout(timer); resolve(); } });
  });
  child.kill('SIGTERM');
  await new Promise((resolve) => child.once('exit', resolve));
});

test('kill -9 of the daemon mid-job: the restart adopts the run and launches nothing twice', async () => {
  const p = await createTestProject();
  projects.push(p);
  const manifest = join(p.root, 'operator.yaml');
  const store = new JobStore(p.backend.docs, p.manifest.runtime.retentionMs);
  await p.drop('slow.work', '4');
  const output: string[] = [];
  const start = (): ChildProcess => {
    const child = spawn(process.execPath, [CLI_ENTRY, 'run', '--manifest', manifest], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on('data', (chunk: Buffer) => output.push(chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => output.push(chunk.toString()));
    children.push(child);
    return child;
  };

  const first = start();
  await waitFor(store, (jobs) => jobs.some((job) => job.operation === 'work' && job.status === 'running'));
  first.kill('SIGKILL');
  await new Promise((resolve) => first.once('exit', resolve));

  const second = start();
  const jobs = await waitFor(store, (all) => all.some((job) => job.operation === 'finish' && job.status === 'done'));
  second.kill('SIGTERM');
  await new Promise((resolve) => second.once('exit', resolve));

  assert.deepEqual((await p.launches()).map((line) => line.split(' ')[0]), ['slow']);
  assert.equal(jobs.find((job) => job.operation === 'work')?.attempt, 1);
  const log = output.join('');
  assert.match(log, /adopted the leader lease of a daemon that stopped without releasing it/);
  assert.match(log, /resumed observing a running job/);
  assert.match(log, /daemon stopped/);
});

test('scripts cannot change the collections the runtime keeps its own records in', async () => {
  const p = await createTestProject();
  projects.push(p);
  const manifest = join(p.root, 'operator.yaml');
  for (const collection of ['jobs', 'waits', 'threads', 'deliveries', 'tabs', 'control', 'subject-claims', 'work-queue']) {
    const refused = await cli(['state', 'delete', collection, 'x', '--manifest', manifest]);
    assert.equal(refused.code, 2, collection);
    assert.match(refused.stderr, /belongs to the runtime/);
  }
});

test('no command prints a lock, lease or slot token from a job or from state', async () => {
  const p = await createTestProject();
  projects.push(p);
  const manifest = join(p.root, 'operator.yaml');
  const job: JobRecord = {
    id: 'j-token', project: 'demo', workflow: 'demo', operation: 'finish', subject: 'item-1', input: {}, trigger: { id: 't', name: 'test', kind: 'manual' },
    status: 'running', attempt: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), history: [],
    run: { attempt: 1, host: 'h', runDir: '', startedAt: new Date().toISOString(), placement: { kind: 'headless' }, lease: { key: 'run.j-token', token: 'secret-lease' }, slot: { pool: 'p', kind: 'workspaces', key: 'k', token: 'secret-slot', global: false, member: 'm' } },
  } as JobRecord;
  await p.backend.docs.replace('jobs', job.id, job);
  const outputs = [
    await cli(['job', 'j-token', '--manifest', manifest]),
    await cli(['jobs', '--json', '--manifest', manifest]),
    await cli(['state', 'get', 'jobs', 'j-token', '--json', '--manifest', manifest]),
    await cli(['state', 'list', 'jobs', '--manifest', manifest]),
  ];
  for (const output of outputs) {
    assert.equal(output.code, 0, output.stderr);
    assert.match(output.stdout, /run\.j-token/);
    assert.doesNotMatch(output.stdout, /secret-|"token"/);
  }
});

test('no command prints the lock token a subject claim holds', async () => {
  const p = await createTestProject();
  projects.push(p);
  const manifest = join(p.root, 'operator.yaml');
  const taken = await cli(['claim', 'take', 'item-1', '--run', 'r1', '--json', '--manifest', manifest]);
  assert.equal(taken.code, 0, taken.stderr);
  const stored = await p.backend.docs.get<{ token: string }>('subject-claims', 'item-1');
  const token = stored?.value.token ?? '';
  assert.ok(token.length > 0, 'the stored claim carries its lock token');
  const outputs = [
    taken,
    await cli(['claim', 'show', 'item-1', '--json', '--manifest', manifest]),
    await cli(['claim', 'show', '--json', '--manifest', manifest]),
    await cli(['state', 'get', 'subject-claims', 'item-1', '--json', '--manifest', manifest]),
    await cli(['state', 'list', 'subject-claims', '--manifest', manifest]),
  ];
  for (const output of outputs) {
    assert.equal(output.code, 0, output.stderr);
    assert.match(output.stdout, /item-1/);
    assert.ok(!output.stdout.includes(token), output.stdout);
    assert.doesNotMatch(output.stdout, /"token"/);
  }
});

test('claims and the work queue answer 0 when the write took effect and 3 when another run won', async () => {
  const p = await createTestProject();
  projects.push(p);
  const manifest = join(p.root, 'operator.yaml');
  const taken = await cli(['claim', 'take', 'item-7', '--run', 'run-a', '--ttl', '10m', '--manifest', manifest, '--json']);
  assert.equal(taken.code, 0, taken.stderr);
  assert.equal(JSON.parse(taken.stdout).claim.run, 'run-a');
  const held = await cli(['claim', 'take', 'item-7', '--run', 'run-b', '--manifest', manifest]);
  assert.equal(held.code, 3);
  assert.match(held.stdout, /^held: item-7 is held by run-a until /);
  assert.equal((await cli(['claim', 'take', 'item-7', '--manifest', manifest])).code, 2);
  // The lock token stays inside the runtime, whichever command reads the claims.
  const got = await cli(['state', 'get', 'subject-claims', 'item-7', '--manifest', manifest, '--json']);
  assert.equal(got.code, 0, got.stderr);
  assert.equal(JSON.parse(got.stdout).value.run, 'run-a');
  assert.doesNotMatch(got.stdout + (await cli(['state', 'list', 'subject-claims', '--manifest', manifest])).stdout, /token/);
  assert.match((await cli(['claim', 'show', 'item-7', '--manifest', manifest])).stdout, /^held: item-7 - record: run-a until /);
  assert.equal((await cli(['claim', 'release', 'item-7', '--run', 'run-a', '--manifest', manifest])).code, 0);
  assert.match((await cli(['claim', 'show', '--manifest', manifest])).stdout, /^no live claims/);

  const body = join(p.root, 'spec.md');
  await writeFile(body, 'The wait is lost after a restart.');
  const added = await cli(['queue', 'add', '--title', 'Fix a lost wait', '--body-file', body, '--priority', 'high', '--manifest', manifest, '--json']);
  assert.equal(added.code, 0, added.stderr);
  const id = JSON.parse(added.stdout).id as string;
  assert.equal(JSON.parse((await cli(['queue', 'list', '--status', 'ready', '--manifest', manifest, '--json'])).stdout)[0].body, 'The wait is lost after a restart.');
  const read = JSON.parse((await cli(['queue', 'get', id, '--manifest', manifest, '--json'])).stdout) as { etag: string };
  assert.equal((await cli(['queue', 'take', id, '--run', 'run-a', '--ref', 'change-3', '--manifest', manifest])).code, 0);
  assert.equal((await cli(['queue', 'take', id, '--run', 'run-b', '--manifest', manifest])).code, 3);
  const stale = await cli(['queue', 'update', id, '--status', 'done', '--if-match', read.etag, '--manifest', manifest]);
  assert.equal(stale.code, 3);
  assert.match(stale.stdout, /^conflict: /);
  assert.equal((await cli(['queue', 'update', id, '--status', 'done', '--manifest', manifest])).code, 2);
  assert.equal((await cli(['queue', 'add', '--title', 'x', '--body-file', body, '--priority', 'urgent', '--manifest', manifest])).code, 1);
});

test('claim and queue misuse is refused before anything is written', async () => {
  const p = await createTestProject();
  projects.push(p);
  const manifest = join(p.root, 'operator.yaml');
  const help = (await cli(['--help'])).stdout;
  // The global options read as one block; the claim and queue usage follows them.
  assert.ok(help.indexOf('--log-level') < help.indexOf('Claims and queue:') && help.indexOf('-v, --version') < help.indexOf('Claims and queue:'));
  assert.equal((await cli(['claim', 'take', 'a/b', '--run', 'run-a', '--manifest', manifest])).code, 2);
  assert.equal((await cli(['claim', 'take', 'item-1', '--run', 'run a', '--manifest', manifest])).code, 2);
  const tooLong = await cli(['claim', 'take', 'item-1', '--run', 'run-a', '--ttl', '400d', '--manifest', manifest]);
  assert.equal(tooLong.code, 1);
  assert.match(tooLong.stderr, /at most 24h/);
  const empty = join(p.root, 'empty.md');
  await writeFile(empty, '  \n');
  assert.equal((await cli(['queue', 'add', '--title', 'Fix it', '--body-file', empty, '--manifest', manifest])).code, 2);
  assert.equal((await cli(['queue', 'add', '--title', 'Fix it', '--body-file', '', '--manifest', manifest])).code, 2);
  assert.equal((await cli(['queue', 'add', '--title', ' ', '--body-file', empty, '--manifest', manifest])).code, 2);
  const spec = join(p.root, 'spec.md');
  await writeFile(spec, 'spec');
  const id = JSON.parse((await cli(['queue', 'add', '--title', 'Fix it', '--body-file', spec, '--manifest', manifest, '--json'])).stdout).id as string;
  const read = JSON.parse((await cli(['queue', 'get', id, '--manifest', manifest, '--json'])).stdout) as { etag: string };
  assert.equal((await cli(['queue', 'update', id, '--title', '', '--if-match', read.etag, '--manifest', manifest])).code, 2);
  assert.equal((await cli(['queue', 'take', id, '--run', 'run a', '--manifest', manifest])).code, 2);
  assert.equal(JSON.parse((await cli(['queue', 'get', id, '--manifest', manifest, '--json'])).stdout).status, 'ready');
});

test('pause waits until no job runs, says so, and resume ends it', async () => {
  const p = await createTestProject();
  projects.push(p);
  const manifest = join(p.root, 'operator.yaml');
  const paused = await cli(['pause', '--manifest', manifest, '--reason', 'host restart', '--wait', '--timeout', '30s']);
  assert.equal(paused.code, 0);
  assert.match(paused.stdout, /pausing: no new job starts; 0 running job\(s\) finish first/);
  assert.match(paused.stdout, /paused: no job running/);
  assert.match((await cli(['pause', '--manifest', manifest])).stdout, /already paused since .* by /);
  assert.match((await cli(['resume', '--manifest', manifest])).stdout, /resumed/);
  assert.match((await cli(['resume', '--manifest', manifest])).stdout, /not paused/);
});

test('a pause on a manifest that names hosts is refused for a host no workspace names and no daemon runs as', async () => {
  const p = await createTestProject({
    pools: '  host-slot:\n    workspaces:\n      h: { count: 1, host: vm1, cwd: . }\n',
    extraOperations: '      hosted: { kind: agent, engine: command, command: node scripts/fake-agent.mjs, pool: host-slot, timeout: 30m }',
  });
  projects.push(p);
  const manifest = join(p.root, 'operator.yaml');
  const elsewhere = await cli(['pause', '--manifest', manifest], { OPERATOR_HOST: 'laptop' });
  assert.equal(elsewhere.code, 2);
  assert.match(elsewhere.stderr, /no workspace names host laptop and no daemon runs as it \(hosts: vm1\); set OPERATOR_HOST to the daemon's host/);
  const resumed = await cli(['resume', '--manifest', manifest], { OPERATOR_HOST: 'laptop' });
  assert.equal(resumed.code, 2);
  assert.match(resumed.stderr, /no workspace names host laptop/);
  // A host whose daemon leads runs the shared work and unhosted members, so its pause is read.
  assert.equal(await p.daemon({ host: 'laptop' }).acquireLeader(), true);
  assert.match((await cli(['pause', '--manifest', manifest], { OPERATOR_HOST: 'laptop' })).stdout, /pausing/);
  assert.match((await cli(['resume', '--manifest', manifest], { OPERATOR_HOST: 'laptop' })).stdout, /resumed/);
  assert.match((await cli(['pause', '--manifest', manifest], { OPERATOR_HOST: 'vm1' })).stdout, /pausing/);
  assert.match((await cli(['resume', '--manifest', manifest], { OPERATOR_HOST: 'vm1' })).stdout, /resumed/);
});

test('cooldown clear ends this host\'s provider cooldown, once, and only for a host a daemon reads', async () => {
  const p = await createTestProject({
    pools: '  host-slot:\n    workspaces:\n      h: { count: 1, host: vm1, cwd: . }\n',
    extraOperations: '      hosted: { kind: agent, engine: command, command: node scripts/fake-agent.mjs, pool: host-slot, timeout: 30m }',
  });
  projects.push(p);
  const manifest = join(p.root, 'operator.yaml');
  const now = Date.now();
  const until = new Date(now + 4 * 24 * 3_600_000).toISOString();
  await rememberQuota(p.backend.docs, { id: 'w1', provider: 'codex', detectedAt: new Date(now).toISOString(), until, reason: 'codex usage limit', explicitReset: true }, 'vm1');
  assert.equal((await cli(['cooldown', 'clear', 'gemini', '--manifest', manifest], { OPERATOR_HOST: 'vm1' })).code, 2);
  assert.equal((await cli(['cooldown', 'clear', 'codex', 'extra', '--manifest', manifest], { OPERATOR_HOST: 'vm1' })).code, 2);
  assert.equal((await cli(['cooldown', 'clear', 'codex', '--manifest', manifest], { OPERATOR_HOST: 'laptop' })).code, 2);
  const cleared = await cli(['cooldown', 'clear', 'codex', '--manifest', manifest], { OPERATOR_HOST: 'vm1' });
  assert.equal(cleared.code, 0, cleared.stderr);
  assert.match(cleared.stdout, new RegExp(`cleared: codex was cooling down until ${until}; the daemon decides the jobs waiting for a quota again at its next poll`));
  assert.equal(await coolingProvider(p.backend.docs, 'codex', Date.now(), 'vm1'), undefined);
  assert.match((await cli(['cooldown', 'clear', 'codex', '--manifest', manifest], { OPERATOR_HOST: 'vm1' })).stdout, /^codex is not cooling down\n$/);
});

const ONE_HOST = '  host-slot:\n    workspaces:\n      h: { count: 1, host: vm1, cwd: . }\n';

test('pause, resume and cooldown clear reach another host with --host, through its record alone', async () => {
  const p = await createTestProject({ pools: ONE_HOST });
  projects.push(p);
  const manifest = join(p.root, 'operator.yaml');
  // File state keeps the test on one machine: the other host is one a daemon leads as.
  assert.equal(await p.daemon({ host: 'vm2' }).acquireLeader(), true);
  const paused = await cli(['pause', '--manifest', manifest, '--host', 'vm2', '--reason', 'disk cleanup'], { OPERATOR_HOST: 'vm1' });
  assert.equal(paused.code, 0, paused.stderr);
  assert.match(paused.stdout, /pausing/);
  assert.equal((await readPause(p.backend.docs, 'vm2'))?.reason, 'disk cleanup');
  assert.equal(await readPause(p.backend.docs, 'vm1'), undefined, 'the asking host is not paused');
  assert.match((await cli(['resume', '--manifest', manifest, '--host', 'vm2'], { OPERATOR_HOST: 'vm1' })).stdout, /resumed/);
  assert.equal(await readPause(p.backend.docs, 'vm2'), undefined);
  const until = new Date(Date.now() + 4 * 24 * 3_600_000).toISOString();
  await rememberQuota(p.backend.docs, { id: 'w2', provider: 'claude', detectedAt: new Date().toISOString(), until, reason: 'claude usage limit', explicitReset: true }, 'vm2');
  const cleared = await cli(['cooldown', 'clear', 'claude', '--manifest', manifest, '--host', 'vm2'], { OPERATOR_HOST: 'vm1' });
  assert.equal(cleared.code, 0, cleared.stderr);
  assert.equal(await coolingProvider(p.backend.docs, 'claude', Date.now(), 'vm2'), undefined);
  const unknown = await cli(['pause', '--manifest', manifest, '--host', 'vm9'], { OPERATOR_HOST: 'vm1' });
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /the manifest declares no host vm9 and no daemon runs as it \(hosts: vm1\)/);
  const single = await createTestProject();
  projects.push(single);
  const alone = await cli(['pause', '--manifest', join(single.root, 'operator.yaml'), '--host', 'vm2']);
  assert.equal(alone.code, 2);
  assert.match(alone.stderr, /this manifest names none/);
});

test('order leaves one fixed action for another host, refuses anything else, and orders lists what each did', async () => {
  const p = await createTestProject({ pools: ONE_HOST });
  projects.push(p);
  const manifest = join(p.root, 'operator.yaml');
  assert.equal(await p.daemon({ host: 'vm2' }).acquireLeader(), true);
  const placed = await cli(['order', 'vm2', 'update', '--manifest', manifest], { OPERATOR_HOST: 'vm1' });
  assert.equal(placed.code, 0, placed.stderr);
  assert.match(placed.stdout, /^order [0-9a-f-]+: update on vm2; its daemon reads its orders every 30 seconds/);
  for (const refused of [['order', 'vm2', 'rm', '-rf'], ['order', 'vm2', 'shell'], ['order', 'vm2']]) {
    assert.equal((await cli([...refused, '--manifest', manifest], { OPERATOR_HOST: 'vm1' })).code, 2, refused.join(' '));
  }
  const unknown = await cli(['order', 'vm9', 'restart', '--manifest', manifest], { OPERATOR_HOST: 'vm1' });
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /declares no host vm9/);
  const listed = await cli(['orders', '--manifest', manifest, '--json']);
  const orders = JSON.parse(listed.stdout) as { host: string; action: string; status: string; by: string }[];
  assert.deepEqual(orders.map((order) => `${order.host} ${order.action} ${order.status}`), ['vm2 update pending']);
  assert.match(orders[0]?.by ?? '', /@/);
  assert.match((await cli(['orders', '--manifest', manifest, '--host', 'vm1'])).stdout, /^no orders\n$/);
  const single = await createTestProject();
  projects.push(single);
  assert.equal((await cli(['order', 'vm2', 'update', '--manifest', join(single.root, 'operator.yaml')])).code, 2, 'one host takes no orders');
});

test('event --host names a host the manifest declares, the primary\'s event staying the primary\'s', async () => {
  const p = await createTestProject({ pools: ONE_HOST, topLevel: 'primary: vm1\nroot: { monitor: { stuckAfter: 1h } }' });
  projects.push(p);
  const manifest = join(p.root, 'operator.yaml');
  const store = new JobStore(p.backend.docs, p.manifest.runtime.retentionMs);
  const raised = await cli(['event', 'disk-check', '--manifest', manifest, '--host', 'vm1', '--id', 'x1']);
  assert.equal(raised.code, 0, raised.stderr);
  const job = await store.get(/monitor job (j[0-9a-f]+)/.exec(raised.stdout)?.[1] ?? '');
  assert.equal(job?.host, undefined);
  assert.equal(job?.input['runsOn'], 'vm1');
  const unknown = await cli(['event', 'disk-check', '--manifest', manifest, '--host', 'vm9', '--id', 'x2']);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /declares no host vm9/);
  const noPrimary = await createTestProject({ topLevel: 'root: { monitor: { stuckAfter: 1h } }' });
  projects.push(noPrimary);
  const refused = await cli(['event', 'disk-check', '--manifest', join(noPrimary.root, 'operator.yaml'), '--host', 'vm1']);
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /names no hosts with a primary/);
});

test('validate refuses file state on a manifest naming several hosts, offline too', async () => {
  const p = await createTestProject({ pools: '  far:\n    workspaces:\n      d1: { host: vm1 }\n      a1: { host: vm2 }', topLevel: 'primary: vm1' });
  projects.push(p);
  const manifest = join(p.root, 'operator.yaml');
  for (const extra of [[], ['--offline']]) {
    const validated = await cli(['validate', '--manifest', manifest, ...extra]);
    assert.notEqual(validated.code, 0, `validate ${extra.join(' ')} passed`);
    assert.match(validated.stdout + validated.stderr, /file state stays on one host, and this manifest names several \(vm1, vm2\)/);
  }
});

test('AC7: operator note takes the path a result note takes, and operator job shows its deliveries without the text', async () => {
  const p = await createTestProject();
  projects.push(p);
  const manifest = join(p.root, 'operator.yaml');
  const unknown = await cli(['note', 'demo', '--subject', 'item-1', '--id', 'c-1', '--text', 'Check the footer.', '--manifest', manifest]);
  assert.equal(unknown.code, 3, unknown.stderr);
  assert.match(unknown.stdout, /^new, dropped: note c-1 for demo\/item-1 \(unknown subject/);
  const queued = await cli(['enqueue', 'demo', 'work', '--subject', 'item-2', '--id', 'w-2', '--input', '{"seconds":1}', '--manifest', manifest]);
  const jobId = /job (j[0-9a-f]+)/.exec(queued.stdout)?.[1] ?? '';
  const textFile = join(p.root, 'note.txt');
  await writeFile(textFile, 'Check   the footer.\n');
  const first = await cli(['note', 'demo', '--subject', 'item-2', '--id', 'c-2', '--text-file', textFile, '--manifest', manifest]);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /^new: note c-2 for demo\/item-2 is pending/);
  const again = await cli(['note', 'demo', '--subject', 'item-2', '--id', 'c-2', '--text', 'Something else.', '--manifest', manifest, '--json']);
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout), { outcome: 'known', id: 'c-2', workflow: 'demo', subject: 'item-2', state: 'pending', reason: null, deliveries: [] });
  for (const args of [['--text', ''], ['--text', 'x'.repeat(2001)], ['--text', 'a', '--text-file', textFile], []]) {
    assert.equal((await cli(['note', 'demo', '--subject', 'item-2', '--id', 'c-3', ...args, '--manifest', manifest])).code, 2, args.join(' '));
  }
  assert.equal((await cli(['note', 'nope', '--subject', 'item-2', '--id', 'c-3', '--text', 'a', '--manifest', manifest])).code, 2);
  assert.equal((await cli(['state', 'delete', 'notes', 'any', '--manifest', manifest])).code, 2, 'the runtime owns the notes collection');
  // The daemon hands it to the subject's next run exactly as it hands a result's note.
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await pollUntil(daemon, async () => (await daemon.jobs.get(jobId))?.status === 'done');
  const input = JSON.parse(await readFile(runPath((await daemon.jobs.get(jobId))?.run?.runDir ?? '', 'input'), 'utf8')) as { notes?: { id: string; text: string }[] };
  assert.deepEqual(input.notes?.map((note) => [note.id, note.text]), [['c-2', 'Check   the footer.\n']]);
  const shown = await cli(['job', jobId, '--manifest', manifest]);
  assert.equal(shown.code, 0, shown.stderr);
  const notes = (JSON.parse(shown.stdout) as { notes: { id: string; how: string; at: string }[] }).notes;
  assert.deepEqual(notes.map((note) => [note.id, note.how, Object.keys(note)]), [['c-2', 'input', ['id', 'how', 'at']]]);
  assert.ok(!shown.stdout.includes('footer'), 'operator job never shows a note\'s text');
});
