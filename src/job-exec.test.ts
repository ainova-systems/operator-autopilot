import { spawn } from 'node:child_process';
import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectRun } from './collect.ts';
import { resultWritten, runJobExec } from './job-exec.ts';
import type { JobRecord } from './jobs.ts';
import type { OperationSpec } from './manifest.ts';
import { processAlive, readJsonFile, runPath, writeJsonAtomic, type CommandInfo, type ExitInfo, type LaunchSpec } from './runfiles.ts';

const dirs: string[] = [];
after(async () => { for (const dir of dirs) await rm(dir, { recursive: true, force: true }); });

const job = { id: 'j1', subject: 'pr-7', input: {} } as unknown as JobRecord;
const op: OperationSpec = { name: 'plan', kind: 'interactive', engine: 'command', command: 'x', args: [], thread: 'none', placement: 'herdr', timeoutMs: 30_000, retries: 0, retryDelayMs: 1000, exclusive: false, env: {}, notify: [], access: 'write', keepTabMs: 0, tabs: 'per-job' };

/** A run directory whose command is a node script; `attended` hands it the terminal. */
async function runDir(script: string, attended: boolean, keepMs = 0, timeoutMs = 30_000): Promise<{ dir: string; resultPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'operator-exec-'));
  dirs.push(dir);
  const resultPath = runPath(dir, 'result');
  const launch: LaunchSpec = {
    jobId: 'j1', attempt: 1, title: 'pr-7 op:plan', argv: [process.execPath, '-e', script], cwd: dir,
    env: { OPERATOR_RESULT: resultPath }, timeoutMs,
    ...(attended ? { attended: { resultPath, graceMs: 200, ...(keepMs > 0 ? { keepMs } : {}) } } : {}),
  };
  await writeJsonAtomic(runPath(dir, 'launch'), launch);
  return { dir, resultPath };
}

/** Stays open after its result, as a session does, until its run directory is removed with the test's files. */
const STAY_OPEN = `setInterval(() => { if (!require('node:fs').existsSync(require('node:path').dirname(process.env.OPERATOR_RESULT))) process.exit(0); }, 1000);`;
const WRITE_RESULT = `require('node:fs').writeFileSync(process.env.OPERATOR_RESULT, JSON.stringify({ contract: 1, status: 'done', evidence: [], next: [], message: 'planned' }));`;

test('an attended session that wrote its result is closed, and the run counts as done', async () => {
  // The session stays open after its result, as an interactive claude does until someone types /exit.
  const { dir } = await runDir(`${WRITE_RESULT} ${STAY_OPEN}`, true);
  const code = await runJobExec(dir);
  const exit = await readJsonFile<ExitInfo>(runPath(dir, 'exit'));
  const command = await readJsonFile<CommandInfo>(runPath(dir, 'command'));
  assert.equal(exit?.closedAfterResult, true);
  assert.equal(exit?.exitCode, null);
  assert.equal(exit?.signal, 'SIGTERM');
  assert.equal(command?.group, false);
  assert.equal(processAlive(command?.pid ?? 0), false);
  assert.notEqual(code, 0);
  const collected = await collectRun(job, op, dir, exit as ExitInfo);
  assert.equal(collected.result.status, 'done');
  assert.equal(collected.result.message, 'planned');
});

test('an attended session that ends without a result is a failure, not a closed session', async () => {
  const { dir } = await runDir('process.exit(0);', true);
  await runJobExec(dir);
  const exit = await readJsonFile<ExitInfo>(runPath(dir, 'exit'));
  assert.equal(exit?.exitCode, 0);
  assert.equal(exit?.closedAfterResult, undefined);
  const collected = await collectRun(job, op, dir, exit as ExitInfo);
  assert.equal(collected.result.status, 'failed');
  assert.match(collected.result.failure?.reason ?? '', /exited 0 without writing a result file/);
});

test('a command killed by a signal still fails although its result says done, unless the wrapper closed it', async () => {
  const { dir } = await runDir(`${WRITE_RESULT} process.kill(process.pid, 'SIGTERM');`, false);
  await runJobExec(dir);
  const exit = await readJsonFile<ExitInfo>(runPath(dir, 'exit'));
  assert.equal(exit?.closedAfterResult, undefined);
  assert.equal((await collectRun(job, { ...op, kind: 'agent', placement: 'headless' }, dir, exit as ExitInfo)).result.status, 'failed');
});

test('a result file counts as written only once it is complete JSON with a status', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'operator-result-'));
  dirs.push(dir);
  const path = join(dir, 'result.json');
  assert.equal(await resultWritten(path), false);
  await writeFile(path, '{"contract": 1, "sta');
  assert.equal(await resultWritten(path), false);
  await writeFile(path, '{"contract": 1}');
  assert.equal(await resultWritten(path), false);
  await writeFile(path, '{"contract": 1, "status": "done"}');
  assert.equal(await resultWritten(path), true);
});

test('a noop session closes after its result even when keepTab is set: nothing happened there to ask about', async () => {
  const noop = `require('node:fs').writeFileSync(process.env.OPERATOR_RESULT, JSON.stringify({ contract: 1, status: 'noop', evidence: [], next: [], message: 'nothing to do' })); ${STAY_OPEN}`;
  const { dir } = await runDir(noop, true, 60_000);
  await runJobExec(dir);
  const exit = await readJsonFile<ExitInfo>(runPath(dir, 'exit'));
  assert.equal(exit?.closedAfterResult, true);
  assert.equal(exit?.released, undefined);
});

test('the wrapper writes nothing over a session that holds the terminal: its notes after the result go to the run log', async () => {
  const original = process.stdout.write;
  const written: string[] = [];
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    written.push(String(chunk));
    return (original as (...args: unknown[]) => boolean).call(process.stdout, chunk, ...rest);
  }) as typeof process.stdout.write;
  try {
    const closed = await runDir(`${WRITE_RESULT} ${STAY_OPEN}`, true);
    await runJobExec(closed.dir);
    const kept = await runDir(`${WRITE_RESULT} ${STAY_OPEN}`, true, 60_000);
    const running = runJobExec(kept.dir);
    let handedOver: ExitInfo | undefined;
    for (let i = 0; i < 40 && !handedOver; i += 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      handedOver = await readJsonFile<ExitInfo>(runPath(kept.dir, 'exit'));
    }
    assert.equal(handedOver?.released, true);
    const command = await readJsonFile<CommandInfo>(runPath(kept.dir, 'command'));
    process.kill(command?.pid ?? 0, 'SIGTERM');
    await running;
    assert.match(await readFile(runPath(closed.dir, 'output'), 'utf8'), /operator: result written - closing the session/);
    assert.match(await readFile(runPath(kept.dir, 'output'), 'utf8'), /operator: result handed over/);
  } finally {
    process.stdout.write = original;
  }
  assert.deepEqual(written.filter((text) => /result written - closing|result handed over/.test(text)), []);
});

test('a kept session hands its result over at once and stays open until the runtime ends it', async () => {
  const { dir } = await runDir(`${WRITE_RESULT} ${STAY_OPEN}`, true, 2500);
  const running = runJobExec(dir);
  let handedOver: ExitInfo | undefined;
  for (let i = 0; i < 40 && !handedOver; i += 1) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    handedOver = await readJsonFile<ExitInfo>(runPath(dir, 'exit'));
  }
  const command = await readJsonFile<CommandInfo>(runPath(dir, 'command'));
  assert.equal(handedOver?.released, true);
  // The pipeline collects now, while the session is still there for questions.
  assert.equal(processAlive(command?.pid ?? 0), true);
  assert.equal((await collectRun(job, op, dir, handedOver as ExitInfo)).result.status, 'done');
  // Its keepTab time passing does not end it: closing the tab is the runtime's, and waits while it works.
  await new Promise((resolveWait) => setTimeout(resolveWait, 3000));
  assert.equal(processAlive(command?.pid ?? 0), true);
  process.kill(command?.pid ?? 0, 'SIGTERM');
  await running;
  assert.equal(processAlive(command?.pid ?? 0), false);
  assert.equal((await readJsonFile<ExitInfo>(runPath(dir, 'exit')))?.released, true);
});

test('a session kept after its result outlives the operation timeout, which ended with the hand-over', async () => {
  const { dir } = await runDir(`${WRITE_RESULT} ${STAY_OPEN}`, true, 60_000, 1500);
  const running = runJobExec(dir);
  let handedOver: ExitInfo | undefined;
  for (let i = 0; i < 40 && !handedOver; i += 1) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    handedOver = await readJsonFile<ExitInfo>(runPath(dir, 'exit'));
  }
  const command = await readJsonFile<CommandInfo>(runPath(dir, 'command'));
  await new Promise((resolveWait) => setTimeout(resolveWait, 2500));
  assert.equal(processAlive(command?.pid ?? 0), true, 'the timeout no longer ends a session someone may work in');
  process.kill(command?.pid ?? 0, 'SIGTERM');
  await running;
  const exit = await readJsonFile<ExitInfo>(runPath(dir, 'exit'));
  assert.equal(exit?.released, true);
  assert.equal(exit?.timedOut, false);
});

test('an attended session that quits at once without a result is never started again, whatever its exit code', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'operator-exec-'));
  dirs.push(dir);
  const resultPath = runPath(dir, 'result');
  const log = join(dir, 'launches.log');
  // The owner quits the session with Ctrl-C: a non-zero exit, nothing printed to the wrapper.
  const quit = (flag: string) => [process.execPath, '-e', `require('node:fs').appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(flag)} + '\\n'); process.exit(130);`];
  const launch: LaunchSpec = {
    jobId: 'j1', attempt: 1, title: 'pr-7 op:plan', argv: quit('--session-id'), cwd: dir,
    env: { OPERATOR_RESULT: resultPath, CLAUDE_CONFIG_DIR: join(dir, 'claude') }, timeoutMs: 30_000,
    attended: { resultPath, graceMs: 200 },
    claudeSession: { id: 's-1', resume: false, resumeArgv: quit('--resume'), freshArgv: quit('--session-id') },
  };
  await writeJsonAtomic(runPath(dir, 'launch'), launch);
  await runJobExec(dir);
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['--session-id']);
});

for (const exitDelay of [0, 1000, 1500]) {
  test(`quota read failure preserves wrapper cleanup and timeout (${exitDelay}ms child lifetime)`, async () => {
    // Keep the output FD open but replace its path with a directory, forcing the optional quota
    // observer to fail without preventing the wrapper from writing its required exit artifact.
    const pausedFirst = exitDelay === 1500;
    // The wrapper creates output.log as it opens it, which can come after the child starts: wait for it first.
    const breakLog = (then: string) => `(function swap() { if (!fs.existsSync('output.log')) return setTimeout(swap, 5); fs.unlinkSync('output.log'); fs.mkdirSync('output.log'); ${then} })();`;
    const quota = JSON.stringify({ type: 'error', code: 'usage_limit_reached', resets_at: (Date.now() + 3_600_000) / 1000 });
    const exit0 = `setTimeout(() => process.exit(0), ${exitDelay});`;
    const script = `const fs = require('node:fs'); ${pausedFirst ? `fs.appendFileSync('output.log', ${JSON.stringify(quota + '\n')}); setTimeout(() => { ${breakLog('')} }, 500); ${exit0}` : breakLog(exit0)}`;
    const { dir } = await runDir(script, false, 0, 250);
    const launch = (await readJsonFile<LaunchSpec>(runPath(dir, 'launch')))!;
    launch.provider = 'codex';
    if (pausedFirst) { launch.attended = { resultPath: runPath(dir, 'result'), graceMs: 200 }; launch.suspendQuotaTimeout = true; }
    await writeJsonAtomic(runPath(dir, 'launch'), launch);
    const child = spawn(process.execPath, ['--input-type=module', '-e', `import { runJobExec } from ${JSON.stringify(new URL('./job-exec.ts', import.meta.url).href)}; await runJobExec(${JSON.stringify(dir)});`], { stdio: 'ignore' });
    const watchdog = setTimeout(() => child.kill('SIGKILL'), 2500);
    await new Promise<void>((resolve) => child.on('close', () => resolve()));
    clearTimeout(watchdog);
    const exit = await readJsonFile<ExitInfo>(runPath(dir, 'exit'));
    assert.ok(exit, 'quota observation failure must not skip exit.json or leave heartbeat running');
    if (pausedFirst) assert.ok(await readJsonFile(runPath(dir, 'quota')), 'the live wait was observed before the log broke');
    assert.equal(exit.timedOut, exitDelay > 0, 'the deadline remains enforced when every quota poll fails');
    assert.notEqual(child.signalCode, 'SIGKILL', 'wrapper must exit without an external watchdog');
  });
}

/** A Codex run in a per-subject thread: `codex exec resume` while another writer holds the thread, then a fresh thread. */
async function codexThreadDir(busyResumes: number, retryDelaysMs = [10, 10]): Promise<{ dir: string; log: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'operator-exec-'));
  dirs.push(dir);
  const resultPath = runPath(dir, 'result');
  const log = join(dir, 'launches.log');
  const count = join(dir, 'resumes');
  // Codex refuses to resume a thread another process still writes; this one refuses the first `busyResumes` tries.
  const resume = [process.execPath, '-e', [
    "const fs = require('node:fs');",
    `fs.appendFileSync(${JSON.stringify(log)}, 'resume\\n');`,
    `const n = fs.existsSync(${JSON.stringify(count)}) ? Number(fs.readFileSync(${JSON.stringify(count)}, 'utf8')) : 0;`,
    `fs.writeFileSync(${JSON.stringify(count)}, String(n + 1));`,
    `if (n < ${busyResumes}) { console.error('Error: thread/resume: thread/resume failed: thread t-1 already has an active writer (code -32600)'); process.exit(1); }`,
    WRITE_RESULT,
  ].join(' ')];
  const fresh = [process.execPath, '-e', `require('node:fs').appendFileSync(${JSON.stringify(log)}, 'fresh\\n'); ${WRITE_RESULT}`];
  const launch: LaunchSpec = {
    jobId: 'j1', attempt: 1, title: 'pr-7 op:review', argv: resume, cwd: dir,
    env: { OPERATOR_RESULT: resultPath }, timeoutMs: 30_000,
    codexThread: { id: 't-1', freshArgv: fresh, retryDelaysMs },
  };
  await writeJsonAtomic(runPath(dir, 'launch'), launch);
  return { dir, log };
}

test('a Codex thread another writer still holds is resumed again once it is free, not failed', async () => {
  const { dir, log } = await codexThreadDir(1);
  assert.equal(await runJobExec(dir), 0);
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['resume', 'resume']);
});

test('a Codex thread that stays held through every retry continues in a fresh thread', async () => {
  const { dir, log } = await codexThreadDir(99);
  assert.equal(await runJobExec(dir), 0);
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['resume', 'resume', 'resume', 'fresh']);
});

test('a Codex run that fails for another reason is not retried', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'operator-exec-'));
  dirs.push(dir);
  const log = join(dir, 'launches.log');
  const fail = [process.execPath, '-e', `require('node:fs').appendFileSync(${JSON.stringify(log)}, 'resume\\n'); console.error('Error: model unavailable'); process.exit(1);`];
  const launch: LaunchSpec = {
    jobId: 'j1', attempt: 1, title: 'pr-7 op:review', argv: fail, cwd: dir,
    env: { OPERATOR_RESULT: runPath(dir, 'result') }, timeoutMs: 30_000,
    codexThread: { id: 't-1', freshArgv: fail, retryDelaysMs: [10, 10] },
  };
  await writeJsonAtomic(runPath(dir, 'launch'), launch);
  assert.equal(await runJobExec(dir), 1);
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['resume']);
});

test('a stop while the wrapper waits for a held Codex thread ends the wait, and nothing more starts', async () => {
  const { dir, log } = await codexThreadDir(99, [20_000]);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import { runJobExec } from ${JSON.stringify(new URL('./job-exec.ts', import.meta.url).href)}; await runJobExec(${JSON.stringify(dir)});`], { stdio: 'ignore' });
  const closed = new Promise<void>((resolve) => child.on('close', () => resolve()));
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 10_000);
  for (let i = 0; i < 100; i += 1) {
    const text = await readFile(runPath(dir, 'output'), 'utf8').catch(() => '');
    if (text.includes('resuming it again')) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const stoppedAt = Date.now();
  child.kill('SIGTERM');
  await closed;
  clearTimeout(watchdog);
  assert.ok(Date.now() - stoppedAt < 5_000, 'the 20 s wait was cut short');
  assert.notEqual(child.signalCode, 'SIGKILL');
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['resume']);
});
