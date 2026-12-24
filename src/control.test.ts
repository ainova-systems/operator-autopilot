import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ErrorTally } from './health.ts';
import { clearPause, requestPause } from './pause.ts';
import { processIdentity } from './runfiles.ts';
import { loadEnvFile } from './env.ts';
import { ControlUpdater, RESTART_SPACING_MS } from './control.ts';
import { createTestProject, type TestProject } from './test-support/project.ts';

const projects: TestProject[] = [];
after(async () => { for (const p of projects) await p.cleanup(); });

async function project(update: string, extra = ''): Promise<TestProject> {
  const created = await createTestProject({ topLevel: `control: { update: ${JSON.stringify(update)}, every: 1s${extra} }` });
  projects.push(created);
  return created;
}

function linesMatching(p: TestProject, pattern: RegExp): string[] {
  return p.lines.filter((line) => pattern.test(line));
}

/** One tick at `offsetMs` after now, then waits for the update it started. */
async function tickAndSettle(daemon: ReturnType<TestProject['daemon']>, offsetMs = 0): Promise<void> {
  await daemon.tick(new Date(Date.now() + offsetMs));
  await daemon.controlIdle();
}

test('a changed manifest that validates stops the daemon so its service manager restarts it', async () => {
  const p = await project("printf '# pulled\\n' >> operator.yaml");
  const daemon = p.daemon();
  const running = daemon.run();
  try {
    const stopped = await Promise.race([running.then(() => true), new Promise<false>((resolve) => { setTimeout(() => resolve(false), 15_000).unref(); })]);
    assert.equal(stopped, true, p.lines.join('\n'));
    assert.equal(daemon.restartRequested, true);
    assert.equal(linesMatching(p, /INFO {2}the manifest changed; the daemon restarts to load it/).length, 1);
    assert.ok(p.lines.some((line) => line.includes('daemon stopped')), 'the daemon released its lease and stopped');
    assert.match(await readFile(join(p.root, 'operator.yaml'), 'utf8'), /# pulled\n$/);
    // The restart is recorded before the daemon returns, so the next one is spaced from it.
    const record = JSON.parse(await readFile(join(p.manifest.runtime.stateDir, 'control-restart.json'), 'utf8')) as { at: string };
    assert.ok(Date.now() - Date.parse(record.at) < 60_000);
  } finally {
    daemon.stop();
    await running;
  }
});

test('an update that leaves the manifest as it was keeps the daemon running', async () => {
  const p = await project('echo ran >> control-runs');
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await tickAndSettle(daemon);
  await tickAndSettle(daemon, 2_000);
  assert.equal(daemon.restartRequested, false);
  assert.equal((await readFile(join(p.root, 'control-runs'), 'utf8')).trim().split('\n').length, 2);
  assert.deepEqual(linesMatching(p, /ERROR|WARN {2}the control/), []);
});

test('a changed manifest that does not validate is an error on every run while it stays, and a later valid one restarts the daemon', async () => {
  const p = await project("if [ -e break ]; then grep -q '^bogus:' operator.yaml || printf 'bogus: 1\\n' >> operator.yaml; fi");
  await writeFile(join(p.root, 'break'), '');
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await tickAndSettle(daemon);
  await tickAndSettle(daemon, 2_000);
  const errors = linesMatching(p, /ERROR the manifest changed but does not validate/);
  assert.equal(errors.length, 2, p.lines.join('\n'));
  assert.match(errors[0] ?? '', /manifest\.bogus: unknown field/);
  assert.equal(daemon.restartRequested, false);
  await rm(join(p.root, 'break'));
  const path = join(p.root, 'operator.yaml');
  await writeFile(path, (await readFile(path, 'utf8')).replace('bogus: 1\n', '# fixed\n'));
  await tickAndSettle(daemon, 4_000);
  assert.equal(daemon.restartRequested, true);
});

test('a failing update is an error on every run, never a crash, and its recovery is logged', async () => {
  const p = await project("if [ -e fail ]; then echo \"cannot fast-forward $(date +%s%N)\" >&2; exit 3; fi");
  await writeFile(join(p.root, 'fail'), '');
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await tickAndSettle(daemon);
  await tickAndSettle(daemon, 2_000);
  const errors = linesMatching(p, /ERROR the control update failed; the daemon keeps running on the manifest it loaded/);
  assert.equal(errors.length, 2, p.lines.join('\n'));
  assert.match(errors[0] ?? '', /error="?exit 3/);
  assert.match(errors[0] ?? '', /cannot fast-forward/);
  await rm(join(p.root, 'fail'));
  await tickAndSettle(daemon, 4_000);
  await tickAndSettle(daemon, 6_000);
  assert.equal(linesMatching(p, /INFO {2}the control update succeeds again/).length, 1);
  assert.equal(linesMatching(p, /ERROR the control update failed/).length, 2);
  const tally = (daemon as unknown as { errorTally: ErrorTally }).errorTally;
  assert.equal(tally.lastHour(Date.now()).lastHour, 2, 'each failed run counts in the host health record');
  assert.equal(daemon.restartRequested, false);
});

test('an update that runs past its timeout is ended and reported', async () => {
  const p = await project('sleep 30', ', timeout: 300ms');
  const daemon = p.daemon();
  await daemon.acquireLeader();
  const started = Date.now();
  await tickAndSettle(daemon);
  assert.ok(Date.now() - started < 10_000);
  assert.match(linesMatching(p, /ERROR the control update failed/)[0] ?? '', /ran past its timeout of 300ms/);
});

test('a credential in the output of a failed update is not logged', async () => {
  const p = await project('cat remote-error >&2; exit 128');
  await writeFile(join(p.root, 'remote-error'), 'fatal: unable to access https://user:s3cr3t-value@forge.example/repo.git\n');
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await tickAndSettle(daemon);
  const [line] = linesMatching(p, /ERROR the control update failed/);
  assert.match(line ?? '', /unable to access/);
  assert.doesNotMatch(line ?? '', /s3cr3t-value/);
});

test('one update runs at a time, none while paused, and none in a dry run', async () => {
  const p = await project('echo ran >> control-runs; sleep 1');
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await daemon.tick(new Date());
  await daemon.tick(new Date(Date.now() + 1_500));
  await daemon.controlIdle();
  assert.equal((await readFile(join(p.root, 'control-runs'), 'utf8')).trim().split('\n').length, 1);

  await requestPause(daemon.backend.docs, 'tester');
  await tickAndSettle(daemon, 5_000);
  assert.equal((await readFile(join(p.root, 'control-runs'), 'utf8')).trim().split('\n').length, 1);

  const dry = await project('echo ran >> control-runs');
  const dryDaemon = dry.daemon({ dryRun: true });
  await dryDaemon.acquireLeader();
  await tickAndSettle(dryDaemon);
  assert.equal(existsSync(join(dry.root, 'control-runs')), false);
});

const CHANGE = "grep -q '^# pulled' operator.yaml || printf '# pulled\\n' >> operator.yaml";

test('a changed manifest the daemon could not start on is an error, never a restart', async () => {
  const p = await project("grep -q '^envFile:' operator.yaml || printf 'envFile: missing.env\\nenvKeys: [OPERATOR_TEST_KEY_NEVER_SET]\\n' >> operator.yaml");
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await tickAndSettle(daemon);
  assert.equal(daemon.restartRequested, false);
  assert.match(linesMatching(p, /ERROR the manifest changed but the daemon could not start on it/)[0] ?? '', /cannot read env file .*missing\.env/);
  assert.deepEqual(linesMatching(p, /the daemon restarts to load it/), []);
});

test('a pause asked for while the update runs holds the restart until the pause ends', async () => {
  const p = await project(`sleep 0.4; ${CHANGE}`);
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await daemon.tick(new Date());
  await requestPause(daemon.backend.docs, 'tester');
  await daemon.controlIdle();
  assert.equal(daemon.restartRequested, false);
  assert.equal(linesMatching(p, /restarts to load it once the host is no longer paused/).length, 1);
  await clearPause(daemon.backend.docs);
  await tickAndSettle(daemon, 200);
  assert.equal(daemon.restartRequested, true);
});

test('a stop that comes while the update runs stays a stop', async () => {
  const p = await project(`sleep 0.4; ${CHANGE}`);
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await daemon.tick(new Date());
  daemon.stop();
  await daemon.controlIdle();
  assert.equal(daemon.restartRequested, false);
  assert.deepEqual(linesMatching(p, /the daemon restarts to load it/), []);
});

test('a manifest changed again soon after a restart for a change waits for the spacing, then restarts', async () => {
  const p = await project(CHANGE);
  await mkdir(p.manifest.runtime.stateDir, { recursive: true });
  const last = Date.now() - 60_000;
  await writeFile(join(p.manifest.runtime.stateDir, 'control-restart.json'), JSON.stringify({ at: new Date(last).toISOString() }));
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await tickAndSettle(daemon);
  assert.equal(daemon.restartRequested, false);
  assert.equal(linesMatching(p, /WARN {2}the manifest changed again within 10m of the last restart/).length, 1);
  await tickAndSettle(daemon, 500);
  assert.equal(daemon.restartRequested, false);
  await tickAndSettle(daemon, last + RESTART_SPACING_MS + 1_000 - Date.now());
  assert.equal(daemon.restartRequested, true);
});

test('a manifest that changes between its checks and the restart is judged again first', async () => {
  const p = await project(`sleep 0.4; ${CHANGE}`);
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await daemon.tick(new Date());
  // The update passes its checks while the host is paused, so its restart waits.
  await requestPause(daemon.backend.docs, 'tester');
  await daemon.controlIdle();
  assert.equal(daemon.restartRequested, false);
  // Meanwhile the manifest changes into one that does not validate.
  await writeFile(join(p.root, 'operator.yaml'), `${await readFile(join(p.root, 'operator.yaml'), 'utf8')}bogus: 1\n`);
  await clearPause(daemon.backend.docs);
  await tickAndSettle(daemon, 100);
  assert.equal(daemon.restartRequested, false);
  await tickAndSettle(daemon, 2_000);
  assert.equal(daemon.restartRequested, false);
  assert.equal(linesMatching(p, /ERROR the manifest changed but does not validate/).length, 1);
});

test('a credential the tail cut would split is still not logged', async () => {
  const head = 'fatal: unable to access https://user:s3cr3t-value-long@forge.example/repo.git\n';
  const at = head.indexOf('cr3t');
  // The last 1500 characters begin inside the credential, after the scheme that marks it.
  const text = head + 'z'.repeat(1500 - (head.length - at));
  const p = await project('cat remote-error >&2; exit 128');
  await writeFile(join(p.root, 'remote-error'), text);
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await tickAndSettle(daemon);
  const [line] = linesMatching(p, /ERROR the control update failed/);
  assert.ok(line, p.lines.join('\n'));
  assert.doesNotMatch(line, /cr3t-value-long/);
});

/** A process group of its own that sleeps, as an update a stopped daemon left behind. */
function leftCommand(seconds: number) {
  return spawn('sleep', [String(seconds)], { stdio: 'ignore', detached: true });
}

async function writeLeft(p: TestProject, record: unknown): Promise<void> {
  await mkdir(p.manifest.runtime.stateDir, { recursive: true });
  await writeFile(join(p.manifest.runtime.stateDir, 'control-update.pid'), typeof record === 'string' ? record : JSON.stringify(record));
}

test('an update a stopped daemon left running is waited for, never run beside', async () => {
  const p = await project('echo ran >> control-runs');
  const left = leftCommand(5);
  try {
    await writeLeft(p, { pid: left.pid, startedAt: new Date().toISOString(), identity: processIdentity(left.pid!) });
    const daemon = p.daemon();
    await daemon.acquireLeader();
    await tickAndSettle(daemon);
    assert.equal(existsSync(join(p.root, 'control-runs')), false);
    assert.equal(linesMatching(p, /an earlier control update still runs/).length, 1);
  } finally {
    left.kill('SIGKILL');
  }
});

test('a left update past its timeout is ended, and the next interval runs the update again', async () => {
  const p = await project('echo ran >> control-runs', ', timeout: 1s');
  const left = leftCommand(30);
  const ended = new Promise<boolean>((resolve) => { left.on('exit', () => resolve(true)); setTimeout(() => resolve(false), 8_000).unref(); });
  try {
    await writeLeft(p, { pid: left.pid, startedAt: new Date(Date.now() - 5_000).toISOString(), identity: processIdentity(left.pid!) });
    const daemon = p.daemon();
    await daemon.acquireLeader();
    await tickAndSettle(daemon);
    assert.equal(linesMatching(p, /WARN {2}an earlier control update ran past its timeout after its daemon stopped; it was ended/).length, 1);
    assert.equal(await ended, true);
    await tickAndSettle(daemon, 2_000);
    assert.equal(existsSync(join(p.root, 'control-runs')), true);
  } finally {
    left.kill('SIGKILL');
  }
});

test('a pid file naming a process that only reused the id, or one that is not JSON, never holds the update', async () => {
  const p = await project('echo ran >> control-runs');
  // A live process whose start time is not the recorded one: the id was reused after the command ended.
  await writeLeft(p, { pid: process.pid, startedAt: new Date().toISOString(), identity: { boot: 'another-boot', ticks: 1 } });
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await tickAndSettle(daemon);
  assert.equal((await readFile(join(p.root, 'control-runs'), 'utf8')).trim().split('\n').length, 1);
  await writeLeft(p, '{"pid": 12');
  await tickAndSettle(daemon, 2_000);
  assert.equal((await readFile(join(p.root, 'control-runs'), 'utf8')).trim().split('\n').length, 2);
  assert.deepEqual(linesMatching(p, /ERROR/), []);
});

test('a restart record that is not JSON counts as no record', async () => {
  const p = await project(CHANGE);
  await mkdir(p.manifest.runtime.stateDir, { recursive: true });
  await writeFile(join(p.manifest.runtime.stateDir, 'control-restart.json'), '{"at": "2026-');
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await tickAndSettle(daemon);
  assert.equal(daemon.restartRequested, true);
  assert.deepEqual(linesMatching(p, /ERROR/), []);
});

test('the start check reads the env file the new manifest names, not what the daemon\'s own env file gave it', async () => {
  const key = 'OPERATOR_TEST_KEY_FROM_THE_OLD_FILE';
  const p = await project(`grep -q '^envFile:' operator.yaml || printf 'envFile: missing.env\\nenvKeys: [${key}]\\n' >> operator.yaml`);
  // The daemon started on an env file that gave it the key, as \`operator run\` loads it.
  await writeFile(join(p.root, 'old.env'), `${key}=from-the-old-file\n`);
  assert.deepEqual(loadEnvFile(join(p.root, 'old.env'), [key]), [key]);
  try {
    const daemon = p.daemon();
    await daemon.acquireLeader();
    await tickAndSettle(daemon);
    assert.equal(daemon.restartRequested, false);
    assert.match(linesMatching(p, /ERROR the manifest changed but the daemon could not start on it/)[0] ?? '', /cannot read env file .*missing\.env/);
  } finally {
    delete process.env[key];
  }
});

test('no update runs while the main checkout is off its base', async () => {
  const p = await createTestProject({ topLevel: 'base: main\ncontrol: { update: "echo ran >> control-runs", every: 1s }' });
  projects.push(p);
  const git = (...args: string[]): string => execFileSync('git', ['-C', p.root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim();
  git('init', '--quiet', '--initial-branch=main');
  await writeFile(join(p.root, '.git', 'info', 'exclude'), '.state/\n.runtime/\ndata/\ncontrol-runs\n');
  git('add', '.');
  git('commit', '--quiet', '-m', 'start');
  git('switch', '--quiet', '-c', 'feature-x');
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await tickAndSettle(daemon);
  assert.equal(existsSync(join(p.root, 'control-runs')), false);
  git('switch', '--quiet', 'main');
  await tickAndSettle(daemon, 2_000);
  assert.equal(existsSync(join(p.root, 'control-runs')), true);
});

test('the running update is recorded with its start for the next daemon, and its output is the account\'s alone', async () => {
  const p = await project('sleep 0.5; cat "$OPERATOR_TEST_STATE/control-update.pid" > seen-pid');
  process.env['OPERATOR_TEST_STATE'] = p.manifest.runtime.stateDir;
  try {
    const daemon = p.daemon();
    await daemon.acquireLeader();
    await tickAndSettle(daemon);
    const seen = JSON.parse(await readFile(join(p.root, 'seen-pid'), 'utf8')) as { pid: number; startedAt: string; identity?: unknown };
    assert.ok(seen.pid > 1);
    assert.ok(Date.now() - Date.parse(seen.startedAt) < 30_000);
    if (process.platform === 'linux') assert.ok(seen.identity);
    assert.equal(existsSync(join(p.manifest.runtime.stateDir, 'control-update.pid')), false);
    assert.equal((await stat(join(p.manifest.runtime.stateDir, 'control-update.log'))).mode & 0o777, 0o600);
  } finally {
    delete process.env['OPERATOR_TEST_STATE'];
  }
});

test('a left update whose start the clock now puts in the future is still waited for', async () => {
  const p = await project('echo ran >> control-runs');
  const left = leftCommand(5);
  try {
    await writeLeft(p, { pid: left.pid, startedAt: new Date(Date.now() + 3_600_000).toISOString(), identity: processIdentity(left.pid!) });
    const daemon = p.daemon();
    await daemon.acquireLeader();
    await tickAndSettle(daemon);
    assert.equal(existsSync(join(p.root, 'control-runs')), false);
  } finally {
    left.kill('SIGKILL');
  }
});

test('a restart that waited is checked again: an env file gone meanwhile keeps the daemon on the manifest it runs', async () => {
  const key = 'OPERATOR_TEST_KEY_IN_PRESENT_ENV';
  const p = await project(`sleep 0.4; grep -q '^envFile:' operator.yaml || printf 'envFile: present.env\\nenvKeys: [${key}]\\n' >> operator.yaml`);
  await writeFile(join(p.root, 'present.env'), `${key}=1\n`);
  const daemon = p.daemon();
  await daemon.acquireLeader();
  await daemon.tick(new Date());
  await requestPause(daemon.backend.docs, 'tester');
  await daemon.controlIdle();
  assert.equal(daemon.restartRequested, false);
  await rm(join(p.root, 'present.env'));
  await clearPause(daemon.backend.docs);
  await tickAndSettle(daemon, 200);
  assert.equal(daemon.restartRequested, false);
  assert.match(linesMatching(p, /ERROR the manifest changed but the daemon could not start on it/)[0] ?? '', /cannot read env file .*present\.env/);
});

/** An updater on the project's manifest, as the daemon builds it, with a restart that is counted. */
function updater(p: TestProject, options: { canRestart?: () => Promise<boolean> } = {}) {
  const restarts: number[] = [];
  const control = new ControlUpdater({ manifest: p.manifest, log: p.log, restart: () => { restarts.push(Date.now()); return true; }, ...options });
  return { control, restarts };
}

test('an update run at once answers what it did: unchanged, failed, waiting out the spacing, restarting, or stopping', async () => {
  const unchanged = updater(await project('true'));
  assert.deepEqual(await unchanged.control.now(Date.now()), { ok: true, result: 'updated; the manifest is unchanged' });
  const failing = updater(await project('exit 3'));
  const failed = await failing.control.now(Date.now());
  assert.equal(failed.ok, false);
  assert.match(failed.result, /^the control update failed: /);
  const spaced = await project(CHANGE);
  await mkdir(spaced.manifest.runtime.stateDir, { recursive: true });
  await writeFile(join(spaced.manifest.runtime.stateDir, 'control-restart.json'), JSON.stringify({ at: new Date().toISOString() }));
  const waits = updater(spaced);
  const waited = await waits.control.now(Date.now());
  assert.equal(waited.ok, true);
  assert.match(waited.result, /^updated; the manifest changed again within 10m of the last restart for a change; the daemon restarts at /);
  assert.deepEqual(waits.restarts, []);
  const restarting = updater(await project(CHANGE));
  assert.deepEqual(await restarting.control.now(Date.now()), { ok: true, result: 'updated; the manifest changed, so the daemon restarts to load it' });
  assert.equal(restarting.restarts.length, 1);
  assert.deepEqual(await restarting.control.now(Date.now()), { ok: true, result: 'the daemon already restarts to load a changed manifest' });
  const stopping = updater(await project('true'));
  stopping.control.stop();
  assert.deepEqual(await stopping.control.now(Date.now()), { ok: false, result: 'the daemon is stopping; nothing was updated' });
});

test('an update run at once while a restart waits is run after it, and a stop that came meanwhile is reported', async () => {
  const p = await project(CHANGE);
  let allow = false;
  const { control, restarts } = updater(p, { canRestart: async () => allow });
  const first = await control.now(Date.now());
  assert.match(first.result, /once the host is no longer paused/);
  // The waiting restart is retried on a tick; an order meanwhile runs after it, never beside.
  control.tick(Date.now());
  allow = true;
  const second = control.now(Date.now());
  control.stop();
  const answer = await second;
  assert.equal(answer.ok, false);
  assert.match(answer.result, /^the daemon is stopping/);
  assert.deepEqual(restarts, []);
});
