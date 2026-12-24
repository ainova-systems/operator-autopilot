import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { HOST_HEALTH_COLLECTION, type HostHealth } from './health.ts';
import type { Herdr, TerminalTags } from './herdr.ts';
import { enqueue, JobStore } from './jobs.ts';
import { CLI_ENTRY } from './launch.ts';
import { parseResult } from './contract.ts';
import { createLogger } from './log.ts';
import { parseManifest, type Manifest } from './manifest.ts';
import { requestPause } from './pause.ts';
import { ensureCommunication } from './root.ts';
import { createFileBackend } from './state/file.ts';
import type { DocStore, StateBackend } from './state/types.ts';
import { SLOT_HOLDS_COLLECTION, slotHoldKey, type SubjectHold } from './slot-holds.ts';
import { SUBJECT_TABS_COLLECTION, subjectTabKey } from './subject-tabs.ts';
import { stripPublishedTasks, tasksText, applyTasks, buildTask, buildTasks, clearTasks, parseTasks, projectId, taskLimit, taskPhases, TASKS_COLLECTION, TASKS_STATE_KEY, BODY_PREFIX, keptCards, type StoredTask, type TasksState } from './tasks.ts';
import { absentHerdr, createTestProject, jobsBy, pollUntil, type TestProject } from './test-support/project.ts';
import { WaitStore } from './waits.ts';

const run = promisify(execFile);
const dirs: string[] = [];
const projects: TestProject[] = [];
after(async () => {
  for (const p of projects) await p.cleanup();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'operator-tasks-'));
  dirs.push(dir);
  return dir;
}

function manifestIn(dir: string, extra = ''): Manifest {
  return parseManifest(`
contract: 1
project: demo
state: { provider: file, dir: ${join(dir, '.state')} }
runtime: { stateDir: ${join(dir, '.runtime')} }
pools:
  slot:
    hold: subject
    workspaces:
      w1: { cwd: . }
      w2: { cwd: . }
workflows:
  tasks:
    operations:
      discover: { kind: script, command: 'true' }
      work: { kind: script, command: 'true', pool: slot }
  other:
    operations:
      work: { kind: script, command: 'true', pool: slot }
${extra}
`, join(dir, 'operator.yaml')).manifest;
}

async function setup(): Promise<{ dir: string; manifest: Manifest; docs: DocStore }> {
  const dir = await tempDir();
  const manifest = manifestIn(dir);
  return { dir, manifest, docs: createFileBackend(join(dir, '.state'), manifest.state.namespace).docs };
}

const task = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id, title: 'Task ' + id, phase: 'ready', ...extra });
const discover = { workflow: 'tasks', operation: 'discover' };
const publish = (list: unknown, complete: unknown = true) => ({ failed: false, tasks: { list, complete } });
/** The kept state with the cards it names, verified, each card's seenAt as a read resolves it. */
async function stored(docs: DocStore): Promise<(TasksState & { tasks: StoredTask[] }) | undefined> {
  const state = (await docs.get<TasksState>(TASKS_COLLECTION, TASKS_STATE_KEY))?.value;
  if (!state) return undefined;
  const kept = await keptCards(docs, state);
  return { ...state, tasks: kept.tasks.map((card) => ({ ...card, seenAt: card.seenAt ?? kept.ref?.at ?? '' })) };
}
const bodies = async (docs: DocStore): Promise<string[]> => (await docs.list(TASKS_COLLECTION, { prefix: BODY_PREFIX })).map((item) => item.key).sort();

test('a valid list is read with every optional field present and its texts scrubbed', () => {
  const outcome = parseTasks({ list: [task('item-1', { why: 'blocked: token=abcdefghijklmnop', title: 'Export\n orders', description: 'line one\nline two', updatedAt: '2026-12-20T10:00:00Z', links: [{ name: 'issue', ref: 'https://user:secret@example.test/42' }], subjects: [{ workflow: 'tasks', subject: 'item-1' }, { workflow: 'tasks', subject: 'item-1' }] })], complete: true });
  assert.ok(outcome?.ok);
  const [card] = outcome.tasks;
  assert.equal(card?.title, 'Export orders');
  assert.equal(card?.why, 'blocked: token=[redacted]');
  assert.equal(card?.description, 'line one\nline two');
  assert.equal(card?.updatedAt, '2026-12-20T10:00:00.000Z');
  assert.equal(card?.links[0]?.ref, 'https://[redacted]@example.test/42');
  assert.deepEqual(card?.subjects, [{ workflow: 'tasks', subject: 'item-1' }], 'the same pair twice is one');
  assert.equal(card?.stage, null);
  assert.equal(card?.needsOwner, false);
  assert.equal(parseTasks(undefined), undefined);
  assert.equal(parseTasks({ list: undefined, complete: undefined }), undefined);
  const empty = parseTasks({ list: [], complete: true });
  assert.ok(empty?.ok && empty.tasks.length === 0, 'an empty complete list is valid');
});

test('each rule a list breaks is refused with its code', () => {
  const code = (list: unknown, complete: unknown = true): string | undefined => {
    const outcome = parseTasks({ list, complete });
    return outcome && !outcome.ok ? outcome.code : undefined;
  };
  assert.equal(code('item-1'), 'invalid');
  assert.equal((parseTasks({ list: [task('item-1')], complete: undefined }) as { code?: string }).code, 'invalid', 'tasks without tasksComplete');
  assert.equal(code(undefined, true), 'invalid', 'tasksComplete without tasks');
  assert.equal(code([task('item-1', { phase: 'doing' })]), 'invalid');
  assert.equal(code([task('')]), 'invalid');
  assert.equal(code([task('item\u{1}1')]), 'invalid', 'a control character in an id');
  assert.equal(code([task('x'.repeat(201))]), 'invalid');
  assert.equal(code([task('item-1', { title: 'x'.repeat(301) })]), 'invalid');
  assert.equal(code([task('item-1', { stage: 'x'.repeat(61) })]), 'invalid');
  assert.equal(code([task('item-1', { why: 'x'.repeat(501) })]), 'invalid');
  assert.equal(code([task('item-1', { description: 'x'.repeat(2001) })]), 'invalid');
  assert.equal(code([task('item-1', { needsOwner: 'yes' })]), 'invalid');
  assert.equal(code([task('item-1', { updatedAt: 'yesterday' })]), 'invalid');
  assert.equal(code([task('item-1', { links: Array.from({ length: 11 }, (_, index) => ({ name: 'l' + index, ref: 'r' })) })]), 'invalid');
  assert.equal(code([task('item-1', { subjects: Array.from({ length: 21 }, (_, index) => ({ workflow: 'tasks', subject: 's' + index })) })]), 'invalid');
  assert.equal(code([task('item-1', { subjects: [{ subject: 'item-1' }] })]), 'invalid');
  assert.equal(code([task('item-1'), task('item-2'), task('item-1')]), 'duplicate-id');
  const duplicate = parseTasks({ list: [task('item-1'), task('item-7'), task('item-1'), task('item-7')], complete: true });
  assert.ok(duplicate && !duplicate.ok);
  assert.equal(duplicate.detail, 'tasks: 2 ids are listed more than once', 'the count, never the ids');
  assert.equal(code(Array.from({ length: 1001 }, (_, index) => task('item-' + index))), 'too-many');
  assert.equal(code(Array.from({ length: 1000 }, (_, index) => task('item-' + index, { description: 'word '.repeat(400) }))), 'too-large');
  const invalid = parseTasks({ list: [task('item-1', { phase: 'doing' })], complete: true });
  assert.ok(invalid && !invalid.ok);
  assert.match(invalid.detail, /tasks\[0\]\.phase: expected one of backlog/);
});

test('the first publisher becomes the source; another operation, a failure or a bad list leaves the kept list', async () => {
  const { docs } = await setup();
  const t0 = new Date('2026-12-20T10:00:00Z');
  assert.deepEqual(await applyTasks(docs, discover, { failed: false }, t0), { outcome: 'unchanged' }, 'a result without a list changes nothing');
  assert.equal(await stored(docs), undefined);
  const first = await applyTasks(docs, discover, publish([task('item-1'), task('item-2')]), t0);
  assert.equal(first.outcome, 'stored');
  let record = await stored(docs);
  assert.deepEqual(record?.source, discover);
  assert.equal(record?.at, t0.toISOString());
  assert.deepEqual(record?.attempt, { at: t0.toISOString(), ok: true, error: null, detail: null });

  const t1 = new Date('2026-12-20T10:05:00Z');
  const other = await applyTasks(docs, { workflow: 'tasks', operation: 'work' }, publish([task('item-9')]), t1);
  assert.equal(other.outcome === 'refused' && other.code, 'other-source');
  record = await stored(docs);
  assert.deepEqual(record?.tasks.map((card) => card.id), ['item-1', 'item-2']);
  assert.equal(record?.attempt.error, 'other-source');
  assert.equal(record?.at, t0.toISOString(), 'a refusal does not move when the list was stored');

  assert.deepEqual(await applyTasks(docs, { workflow: 'tasks', operation: 'work' }, { failed: true }, t1), { outcome: 'unchanged' }, 'another operation failing says nothing about the list');
  const failed = await applyTasks(docs, discover, { failed: true, tasks: { list: [task('item-9')], complete: true } }, t1);
  assert.equal(failed.outcome === 'refused' && failed.code, 'run-failed');
  record = await stored(docs);
  assert.equal(record?.attempt.error, 'run-failed');
  assert.equal(record?.tasks.length, 2);

  const bad = await applyTasks(docs, discover, publish([task('item-1', { phase: 'doing' })]), t1);
  assert.equal(bad.outcome === 'refused' && bad.code, 'invalid');
  assert.equal((await stored(docs))?.tasks.length, 2);
  assert.equal(await applyTasks(docs, discover, { failed: false }, t1).then((applied) => applied.outcome), 'unchanged', 'the source publishing nothing changes nothing');
  assert.equal((await stored(docs))?.attempt.error, 'invalid');

  assert.equal(await clearTasks(docs), true);
  assert.equal(await stored(docs), undefined);
  const taken = await applyTasks(docs, { workflow: 'tasks', operation: 'work' }, publish([task('item-9')]), t1);
  assert.equal(taken.outcome, 'stored', 'after clear the next publisher becomes the source');
  assert.deepEqual((await stored(docs))?.source, { workflow: 'tasks', operation: 'work' });
});

test('a refused list before any source records the attempt and claims no source', async () => {
  const { docs } = await setup();
  const refused = await applyTasks(docs, discover, publish([task('item-1'), task('item-1')]));
  assert.equal(refused.outcome === 'refused' && refused.code, 'duplicate-id');
  const record = await stored(docs);
  assert.equal(record?.source, null);
  assert.equal(record?.at, null);
  assert.equal((await applyTasks(docs, { workflow: 'other', operation: 'work' }, publish([task('item-1')]))).outcome, 'stored');
  assert.deepEqual((await stored(docs))?.source, { workflow: 'other', operation: 'work' });
});

test('a complete list replaces the kept one, a partial one merges and keeps the others seenAt', async () => {
  const { docs } = await setup();
  const t0 = new Date('2026-12-20T10:00:00Z');
  const t1 = new Date('2026-12-20T11:00:00Z');
  await applyTasks(docs, discover, publish([task('item-1'), task('item-2')]), t0);
  await applyTasks(docs, discover, publish([task('item-2', { phase: 'review' }), task('item-3')], false), t1);
  let record = await stored(docs);
  assert.equal(record?.complete, false);
  assert.deepEqual(record?.tasks.map((card) => [card.id, card.phase, card.seenAt]), [
    ['item-1', 'ready', t0.toISOString()],
    ['item-2', 'review', t1.toISOString()],
    ['item-3', 'ready', t1.toISOString()],
  ]);
  await applyTasks(docs, discover, publish([task('item-3')]), t1);
  record = await stored(docs);
  assert.equal(record?.complete, true);
  assert.deepEqual(record?.tasks.map((card) => card.id), ['item-3'], 'a task missing from a complete list is gone');
  const merged = await applyTasks(docs, discover, publish(Array.from({ length: 1000 }, (_, index) => task('new-' + index)), false), t1);
  assert.equal(merged.outcome === 'refused' && merged.code, 'too-many', 'a partial list that would keep more than 1000 is refused');
  assert.deepEqual((await stored(docs))?.tasks.map((card) => card.id), ['item-3']);
});

test('the project id is shared by replicas of one state and differs for anything else', async () => {
  const dir = await tempDir();
  const ainoflow = (project: string, namespace: string, baseUrl = 'https://api.example.test') => parseManifest(`
contract: 1
project: ${project}
state: { provider: ainoflow, namespace: ${namespace}, baseUrl: ${baseUrl} }
workflows: { tasks: { operations: { discover: { kind: script, command: 'true' } } } }
`, join(dir, project, 'operator.yaml')).manifest.state;
  const one = projectId(ainoflow('demo', 'op-demo'), 'vm1');
  assert.match(one, /^p[0-9a-f]{16}$/);
  assert.equal(projectId(ainoflow('demo-copy', 'op-demo'), 'vm2'), one, 'two manifests on two hosts sharing base URL and namespace');
  assert.equal(projectId(ainoflow('demo', 'op-demo', 'https://api.example.test/'), 'vm1'), one, 'a trailing slash is the same address');
  assert.notEqual(projectId(ainoflow('demo', 'op-other'), 'vm1'), one);
  assert.notEqual(projectId(ainoflow('demo', 'op-demo', 'https://other.example.test'), 'vm1'), one);
  const file = manifestIn(dir).state;
  assert.notEqual(projectId(file, 'vm1'), projectId(file, 'vm2'), 'file state on two hosts is two projects');
  assert.equal(projectId(file, 'vm1'), projectId(manifestIn(dir).state, 'vm1'));
  assert.notEqual(projectId(manifestIn(await tempDir()).state, 'vm1'), projectId(file, 'vm1'));
});

test('the overlay holds only the runtime records of the exact workflow and subject pairs', async () => {
  const { manifest, docs } = await setup();
  const now = new Date();
  const jobs = new JobStore(docs, manifest.runtime.retentionMs);
  const queue = (workflow: string, operation: string, subject: string, id: string) => enqueue(jobs, { project: 'demo', workflow, operation, subject, input: { secret: 'never shown' }, trigger: { id, name: 'test', kind: 'manual' } });
  const running = await queue('tasks', 'work', 'item-1', 'r1');
  await jobs.update(running.id, (job) => {
    job.status = 'running';
    job.run = { attempt: 1, host: 'vm1', runDir: '/runs/a1', startedAt: now.toISOString(), placement: { kind: 'herdr', workspace: 'demo', tabId: 't7', paneId: 't7' }, slot: { pool: 'slot', kind: 'workspaces', key: 'k', token: 'secret-token', global: false, member: 'w1' } };
    job.claudeSessionId = 'session-never-shown';
    return job;
  });
  for (let index = 0; index < 12; index += 1) await queue('tasks', 'work', 'item-1', 'q' + index);
  await queue('other', 'work', 'item-1', 'x1');
  await queue('tasks', 'work', 'item-10', 'x2');
  const waits = new WaitStore(docs);
  for (let index = 0; index < 11; index += 1) await waits.open('demo', 'tasks', 'j' + index, 1, { on: 'answer', subject: 'item-1', key: 'q' + index, resume: 'work', input: { question: 'never shown' } });
  await waits.open('demo', 'other', 'jx', 1, { on: 'answer', subject: 'item-1', resume: 'work', input: {} });
  await docs.replace(SUBJECT_TABS_COLLECTION, subjectTabKey('tasks', 'item-2', 'work', 'w2'), { workflow: 'tasks', subject: 'item-2', operation: 'work', member: 'w2', host: 'vm1', workspaceId: 'demo', tabId: 't9', paneId: 't9', sessionId: 'session-never-shown', jobId: 'jold', runDir: '/runs/old', since: now.toISOString(), updatedAt: now.toISOString() });

  await applyTasks(docs, discover, publish([
    task('item-1', { phase: 'in_progress', description: 'the detail only', subjects: [{ workflow: 'tasks', subject: 'item-1' }] }),
    task('item-2', { subjects: [{ workflow: 'tasks', subject: 'item-2' }] }),
    task('item-3', { subjects: [{ workflow: 'tasks', subject: 'item-3' }] }),
  ]));
  const list = await buildTasks(manifest, docs, { host: 'vm1' });
  assert.equal(list.schema, 1);
  assert.equal(list.project.name, 'demo');
  assert.equal(list.project.id, projectId(manifest.state, 'vm1'));
  assert.deepEqual(list.replica.host, 'vm1');
  const [one, two, three] = list.tasks;
  const facts = one?.subjects[0]?.runtime;
  assert.equal(facts?.jobs.length, 10, 'at most 10 jobs');
  assert.deepEqual(facts?.jobs[0], { operation: 'work', state: 'running', since: now.toISOString(), host: 'vm1', member: 'w1' });
  assert.ok(facts?.jobs.slice(1).every((job) => job.state === 'queued'));
  assert.equal(facts?.waits.length, 10, 'at most 10 waits');
  assert.deepEqual(facts?.slot, { pool: 'slot', member: 'w1', host: 'vm1', held: true }, 'a hold pool keeps the member for the subject of its run');
  assert.deepEqual(facts?.terminal, { kind: manifest.terminal, address: 't7', host: 'vm1' });
  assert.equal(facts?.cooldown, null);
  const twoFacts = two?.subjects[0]?.runtime;
  assert.deepEqual(twoFacts?.terminal, { kind: manifest.terminal, address: 't9', host: 'vm1' }, 'a kept per-subject tab');
  assert.deepEqual(twoFacts?.slot, { pool: 'slot', member: 'w2', host: 'vm1', held: true }, 'the kept tab pins its member');
  assert.deepEqual(twoFacts?.jobs, []);
  assert.deepEqual(three?.subjects[0]?.runtime, { jobs: [], waits: [], slot: null, terminal: null, cooldown: null });
  const text = JSON.stringify(list);
  for (const hidden of ['never shown', 'session-never-shown', 'secret-token', '/runs/', 'description', 'the detail only']) assert.ok(!text.includes(hidden), hidden + ' stays out of the list');

  const detail = await buildTask(manifest, docs, 'item-1', { host: 'vm1' });
  assert.equal(detail?.task.description, 'the detail only');
  assert.equal(detail?.task.subjects[0]?.runtime.jobs.length, 10);
  assert.equal(detail?.project.id, list.project.id);
  assert.equal(await buildTask(manifest, docs, 'item-9', { host: 'vm1' }), undefined);
});

test('the list is cut at its limit, filtered by phase, and shows done and cancelled last', async () => {
  const { manifest, docs } = await setup();
  assert.equal((await buildTasks(manifest, docs, { host: 'vm1' })).snapshot, null, 'no snapshot before anything was published');
  await applyTasks(docs, discover, publish([task('a', { phase: 'done' }), task('b', { phase: 'cancelled' }), task('c', { phase: 'backlog' }), task('d', { phase: 'review' }), task('e', { phase: 'done' })]));
  const all = await buildTasks(manifest, docs, { host: 'vm1' });
  assert.deepEqual(all.tasks.map((card) => card.id), ['c', 'd', 'a', 'e', 'b']);
  assert.equal(all.truncated, false);
  const cut = await buildTasks(manifest, docs, { host: 'vm1', limit: 2 });
  assert.deepEqual(cut.tasks.map((card) => card.id), ['c', 'd']);
  assert.equal(cut.truncated, true);
  const done = await buildTasks(manifest, docs, { host: 'vm1', phases: ['done', 'backlog'] });
  assert.deepEqual(done.tasks.map((card) => card.id), ['c', 'a', 'e']);
  assert.equal(taskLimit(undefined), 200);
  assert.equal(taskLimit('1000'), 1000);
  assert.equal(taskLimit('1001'), undefined);
  assert.equal(taskLimit('0'), undefined);
  assert.equal(taskLimit('ten'), undefined);
  assert.deepEqual(taskPhases('done,review'), ['done', 'review']);
  assert.equal(taskPhases('done,doing'), undefined);
});

test('the snapshot says why the source is not running: no live daemon, a pause, or the checkout off its base', async () => {
  const { manifest, docs } = await setup();
  await applyTasks(docs, discover, publish([task('item-1')]));
  const notRunning = async () => (await buildTasks(manifest, docs, { host: 'vm1' })).snapshot?.notRunning;
  assert.equal(await notRunning(), 'host-stale', 'no daemon has reported');
  const health = (offBase?: string): HostHealth => ({ schema: 1, host: 'vm1', at: new Date().toISOString(), startedAt: new Date().toISOString(), version: '0.0.0', disk: { freeBytes: 1, totalBytes: 2 }, errors: { lastHour: 0, spans: 0, recent: [] }, starts: [], ...(offBase ? { paused: 'off base', offBase } : {}) });
  await docs.replace(HOST_HEALTH_COLLECTION, 'vm1', health());
  assert.equal(await notRunning(), null);
  await docs.replace(HOST_HEALTH_COLLECTION, 'vm1', health('feature-x'));
  assert.equal(await notRunning(), 'base-not-checked-out');
  await requestPause(docs, 'tester');
  assert.equal(await notRunning(), 'paused');
});

test('every terminal of a job is labelled with its project id, workflow and subject, a root session with its project id', async () => {
  const p = await createTestProject();
  projects.push(p);
  const tags: (TerminalTags | undefined)[] = [];
  const herdr: Herdr = {
    ...absentHerdr,
    available: async () => true,
    findWorkspace: async () => 'wT',
    createTab: async (_workspace, _cwd, _label, given) => { tags.push(given); return { tabId: 'wT:t1', paneId: 'wT:p1', workspaceId: 'wT' }; },
    runInPane: async (_pane, command) => { spawn('sh', ['-c', command], { detached: true, stdio: 'ignore' }).unref(); },
    closeTab: async () => 'closed',
  };
  const daemon = p.daemon({ herdr, host: 'vm1' });
  await daemon.acquireLeader();
  await enqueue(daemon.jobs, { project: 'demo', workflow: 'demo', operation: 'work', subject: 'item-1', input: { seconds: 0 }, trigger: { id: 't1', name: 'test', kind: 'manual' } });
  await pollUntil(daemon, async () => (await jobsBy(daemon, 'work', 'item-1'))[0]?.status === 'done');
  assert.deepEqual(tags, [{ projectId: projectId(p.manifest.state, 'vm1'), workflow: 'demo', subject: 'item-1' }]);

  const dir = await tempDir();
  const config = process.env['CLAUDE_CONFIG_DIR'];
  process.env['CLAUDE_CONFIG_DIR'] = join(dir, 'claude');
  try {
    const manifest = parseManifest(`
contract: 1
project: demo
state: { provider: file, dir: ${join(dir, '.state')} }
runtime: { stateDir: ${join(dir, '.runtime')} }
herdr: { workspace: demo }
root: {}
workflows: { tasks: { operations: { discover: { kind: script, command: 'true' } } } }
`, join(dir, 'operator.yaml')).manifest;
    const rootTags: (TerminalTags | undefined)[] = [];
    const rootHerdr: Herdr = {
      ...herdr,
      findWorkspace: async () => undefined,
      createWorkspace: async (_cwd, _label, given) => { rootTags.push(given); return { workspaceId: 'w9', tabId: 't0', paneId: 'p0' }; },
      runInPane: async () => undefined,
      atShell: async () => false,
    };
    const docs = createFileBackend(join(dir, '.state'), manifest.state.namespace).docs;
    await ensureCommunication({ manifest, docs, herdr: rootHerdr, host: 'vm1', log: createLogger({ level: 'error', write: () => undefined }) }, { first: 'set up' });
    assert.deepEqual(rootTags, [{ projectId: projectId(manifest.state, 'vm1') }]);
  } finally {
    if (config === undefined) delete process.env['CLAUDE_CONFIG_DIR']; else process.env['CLAUDE_CONFIG_DIR'] = config;
  }
});

test('a script operation publishes its tasks, the daemon keeps them, and operator tasks shows them', async () => {
  const p = await createTestProject({ extraOperations: '      publish: { kind: script, command: node scripts/publish.mjs }' });
  projects.push(p);
  await writeFile(join(p.root, 'scripts', 'publish.mjs'), [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "if (process.argv.includes('--describe')) { process.stdout.write('{\"contract\":1}'); process.exit(0); }",
    "const input = JSON.parse(readFileSync(process.env.OPERATOR_INPUT, 'utf8'));",
    "const tasks = input.input.bad",
    "  ? [{ id: 'item-1', title: 'Broken', phase: 'doing' }]",
    "  : [{ id: 'item-1', title: 'Export orders', phase: 'in_progress', description: 'Detail text.', subjects: [{ workflow: 'demo', subject: 'item-1' }] }, { id: 'item-2', title: 'Old', phase: 'done' }];",
    "writeFileSync(process.env.OPERATOR_RESULT, JSON.stringify({ contract: 1, status: 'done', tasks, tasksComplete: true, next: input.input.bad ? [{ operation: 'answered', subject: 'item-1', input: {} }] : [] }));",
  ].join('\n'));
  const daemon = p.daemon({ host: 'vm1' });
  await daemon.acquireLeader();
  const start = (id: string, input: Record<string, unknown>) => enqueue(daemon.jobs, { project: 'demo', workflow: 'demo', operation: 'publish', subject: '', input, trigger: { id, name: 'test', kind: 'manual' } });
  await start('p1', {});
  await pollUntil(daemon, async () => (await jobsBy(daemon, 'publish'))[0]?.status === 'done');
  assert.ok(p.lines.some((line) => line.includes(' INFO ') && line.includes('stored the task list the run published') && line.includes('tasks=2')));

  const manifest = join(p.root, 'operator.yaml');
  const env = { ...process.env, OPERATOR_HOST: 'vm1' };
  const listed = JSON.parse((await run(process.execPath, [CLI_ENTRY, 'tasks', '--json', '--manifest', manifest], { env })).stdout);
  assert.equal(listed.schema, 1);
  assert.deepEqual(listed.snapshot.source, { workflow: 'demo', operation: 'publish' });
  assert.deepEqual(listed.tasks.map((card: { id: string }) => card.id), ['item-1', 'item-2']);
  assert.equal(listed.tasks[0].description, undefined);
  const text = (await run(process.execPath, [CLI_ENTRY, 'tasks', '--manifest', manifest, '--phase', 'done'], { env })).stdout;
  assert.match(text, /^project demo \(p[0-9a-f]{16}\) on vm1/);
  assert.match(text, /done +item-2 +Old/);
  assert.doesNotMatch(text, /item-1/);
  const detail = JSON.parse((await run(process.execPath, [CLI_ENTRY, 'task', listed.project.id, 'item-1', '--json', '--manifest', manifest], { env })).stdout);
  assert.equal(detail.task.description, 'Detail text.');
  const missing = await run(process.execPath, [CLI_ENTRY, 'task', listed.project.id, 'item-9', '--json', '--manifest', manifest], { env }).catch((error: { code: number; stdout: string }) => error);
  assert.equal('code' in missing ? missing.code : 0, 1);
  assert.match(JSON.parse(missing.stdout).error, /no task item-9/);
  const unknown = await run(process.execPath, [CLI_ENTRY, 'task', 'p0000000000000000', 'item-1', '--json', '--manifest', manifest], { env }).catch((error: { code: number; stdout: string }) => error);
  assert.equal('code' in unknown ? unknown.code : 0, 1);
  const usage = await run(process.execPath, [CLI_ENTRY, 'tasks', '--limit', '0', '--manifest', manifest], { env }).catch((error: { code: number }) => error);
  assert.equal('code' in usage ? usage.code : 0, 2);

  await start('p2', { bad: true });
  await pollUntil(daemon, async () => (await jobsBy(daemon, 'answered', 'item-1'))[0]?.status === 'done');
  assert.equal((await jobsBy(daemon, 'publish')).find((job) => job.input['bad'])?.status, 'done', 'a refused list never fails the run');
  assert.ok(p.lines.some((line) => line.includes(' WARN ') && line.includes('refused the task list') && line.includes('code=invalid')));
  const after = JSON.parse((await run(process.execPath, [CLI_ENTRY, 'tasks', '--json', '--manifest', manifest], { env })).stdout);
  assert.deepEqual(after.tasks.map((card: { id: string }) => card.id), ['item-1', 'item-2'], 'the kept list stays');
  assert.equal(after.snapshot.attempt.error, 'invalid');

  const cleared = await run(process.execPath, [CLI_ENTRY, 'tasks', 'clear', '--manifest', manifest], { env });
  assert.match(cleared.stdout, /cleared the task list/);
  assert.equal(JSON.parse((await run(process.execPath, [CLI_ENTRY, 'tasks', '--json', '--manifest', manifest], { env })).stdout).snapshot, null);
  const writes = await run(process.execPath, [CLI_ENTRY, 'state', 'put', 'tasks', 'snapshot', '--manifest', manifest], { env, input: '{}' } as never).catch((error: { code: number }) => error);
  assert.equal('code' in writes ? writes.code : 0, 2, 'the collection is the runtime\'s');
});

/** A store that counts the bodies it created. */
function countingCards(docs: DocStore): { docs: DocStore; writes: () => number } {
  let writes = 0;
  return {
    docs: {
      ...docs,
      get: (collection, key) => docs.get(collection, key),
      list: (collection, filter) => docs.list(collection, filter),
      delete: (collection, key) => docs.delete(collection, key),
      replace: (collection, key, value, options) => docs.replace(collection, key, value, options),
      create: async (collection, key, value, ttlMs) => {
        const created = await docs.create(collection, key, value, ttlMs);
        if (collection === TASKS_COLLECTION && key.startsWith(BODY_PREFIX) && created === 'created') writes += 1;
        return created;
      },
    },
    writes: () => writes,
  };
}

test('the same complete list of 1000 cards near the size cap writes its cards once, and its result file loses the array each time', async () => {
  const { dir, manifest, docs } = await setup();
  const spy = countingCards(docs);
  const list = Array.from({ length: 1000 }, (_, index) => task('item-' + index, { description: 'word '.repeat(170) }));
  const parsed = parseTasks({ list, complete: true });
  assert.ok(parsed?.ok, 'the list is within the cap');
  const size = Buffer.byteLength(JSON.stringify(parsed.tasks));
  assert.ok(size > 900_000 && size <= 1024 * 1024, 'near the cap: ' + size);
  for (let round = 0; round < 3; round += 1) {
    const path = join(dir, 'result-' + round + '.json');
    const result = { contract: 1, status: 'done', message: 'listed', evidence: ['a'], next: [{ operation: 'work', subject: 'item-1', input: { n: 1 } }], endSubjects: ['item-0'], tasks: list, tasksComplete: true };
    await writeFile(path, JSON.stringify(result));
    assert.ok((await stat(path)).size > 900_000);
    const applied = await applyTasks(spy.docs, discover, publish(list), new Date(Date.UTC(2026, 11, 20, 10, round)));
    assert.equal(applied.outcome, 'stored');
    assert.equal(await stripPublishedTasks(path, applied), true);
    assert.ok((await stat(path)).size < 1000, 'the stripped file is small');
    const { tasks: _tasks, ...rest } = result;
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { ...rest, tasksApplied: { count: 1000, outcome: 'stored' } }, 'every other field stays');
    assert.equal(await stripPublishedTasks(path, applied), false, 'a stripped file is left alone');
  }
  assert.equal(spy.writes(), 1, 'the cards are written once');
  assert.equal((await bodies(docs)).length, 1, 'and kept once');
  const list2 = await buildTasks(manifest, docs, { host: 'vm1', limit: 1 });
  assert.equal(list2.tasks[0]?.seenAt, new Date(Date.UTC(2026, 11, 20, 10, 2)).toISOString(), 'a card of the latest list reads as seen with it');
  const refused = await stripPublishedTasks(join(dir, 'refused.json'), { outcome: 'refused', code: 'invalid', detail: 'x', generation: 1 }).catch(() => false);
  assert.equal(refused, false, 'no file, nothing to strip');
  await writeFile(join(dir, 'refused.json'), JSON.stringify({ contract: 1, status: 'done', tasks: 'bad', tasksComplete: true }));
  await stripPublishedTasks(join(dir, 'refused.json'), { outcome: 'refused', code: 'invalid', detail: 'x', generation: 1 });
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'refused.json'), 'utf8')), { contract: 1, status: 'done', tasksComplete: true, tasksApplied: { count: 0, outcome: 'refused', code: 'invalid' } });
});

test('a stripped result collected again publishes nothing and applies the rest as before; an unstripped one applies the same list again without a cards write', async () => {
  const p = await createTestProject({ extraOperations: '      publish: { kind: script, command: node scripts/publish.mjs }' });
  projects.push(p);
  await writeFile(join(p.root, 'scripts', 'publish.mjs'), [
    "import { writeFileSync } from 'node:fs';",
    "if (process.argv.includes('--describe')) { process.stdout.write('{\"contract\":1}'); process.exit(0); }",
    "const tasks = [{ id: 'item-1', title: 'Hidden card title', phase: 'ready', description: 'Hidden description', subjects: [{ workflow: 'demo', subject: 'item-1' }] }];",
    "writeFileSync(process.env.OPERATOR_RESULT, JSON.stringify({ contract: 1, status: 'done', message: 'listed', next: [{ operation: 'answered', subject: 'item-1', input: { from: 'publish' } }], tasks, tasksComplete: true }));",
  ].join('\n'));
  const spy = countingCards(p.backend.docs);
  const backend: StateBackend = { ...p.backend, docs: spy.docs };
  const daemon = p.daemon({ backend, host: 'vm1' });
  await daemon.acquireLeader();
  await enqueue(daemon.jobs, { project: 'demo', workflow: 'demo', operation: 'publish', subject: '', input: {}, trigger: { id: 'p1', name: 'test', kind: 'manual' } });
  await pollUntil(daemon, async () => (await jobsBy(daemon, 'answered', 'item-1'))[0]?.status === 'done');
  const [job] = await jobsBy(daemon, 'publish');
  assert.equal(job?.status, 'done');
  const resultPath = join(job?.run?.runDir ?? '', 'result.json');
  const stripped = JSON.parse(await readFile(resultPath, 'utf8'));
  assert.equal(stripped.tasks, undefined);
  assert.deepEqual(stripped.tasksApplied, { count: 1, outcome: 'stored' });
  assert.deepEqual(stripped.next, [{ operation: 'answered', subject: 'item-1', input: { from: 'publish' } }]);
  assert.equal(stripped.tasksComplete, true);
  assert.equal(spy.writes(), 1);

  // The list is kept once, in the tasks collection: nowhere else.
  const everywhere = JSON.stringify([await daemon.jobs.list(), await p.backend.docs.list('waits'), p.lines]);
  assert.ok(!everywhere.includes('Hidden card title') && !everywhere.includes('Hidden description'), 'no job record, history, outcome, next input, wait or log line carries the list');
  const env = { ...process.env, OPERATOR_HOST: 'vm1' };
  const manifestPath = join(p.root, 'operator.yaml');
  const status = (await run(process.execPath, [CLI_ENTRY, 'status', '--json', '--manifest', manifestPath], { env })).stdout;
  assert.ok(!status.includes('Hidden card title'));
  const [answered] = await jobsBy(daemon, 'answered', 'item-1');
  assert.deepEqual(answered?.input, { from: 'publish' });

  const recollect = async (): Promise<void> => {
    await daemon.jobs.update(job?.id ?? '', (current) => { current.status = 'running'; delete current.outcome; return current; });
    await pollUntil(daemon, async () => (await daemon.jobs.get(job?.id ?? ''))?.status === 'done');
  };
  const before = await stored(p.backend.docs);
  // A crash after the strip, before the job ended: the stripped file is collected again.
  await recollect();
  let after = await stored(p.backend.docs);
  assert.deepEqual(after, before, 'a stripped file publishes nothing: no refusal, no new attempt');
  assert.equal((await daemon.jobs.get(job?.id ?? ''))?.status, 'done', 'and is no failure');
  assert.deepEqual((await daemon.jobs.get(job?.id ?? ''))?.outcome?.next, job?.outcome?.next, 'its next requests are the same jobs as before');
  assert.equal((await jobsBy(daemon, 'answered', 'item-1')).length, 1);
  assert.equal(spy.writes(), 1);
  // A crash before the strip: the same list is applied again.
  await writeFile(resultPath, JSON.stringify({ ...stripped, tasksApplied: undefined, tasks: [{ id: 'item-1', title: 'Hidden card title', phase: 'ready', description: 'Hidden description', subjects: [{ workflow: 'demo', subject: 'item-1' }] }] }));
  await recollect();
  after = await stored(p.backend.docs);
  assert.equal(after?.attempt.ok, true);
  assert.deepEqual(after?.tasks.map((card) => [card.id, card.title]), [['item-1', 'Hidden card title']]);
  assert.equal(spy.writes(), 1, 'the same list again writes no cards');
  assert.equal(JSON.parse(await readFile(resultPath, 'utf8')).tasks, undefined);
  assert.equal((await jobsBy(daemon, 'answered', 'item-1')).length, 1);
});

test('a result carries its task list as written, a bad list never makes it invalid, and an applied file carries none', () => {
  const bad = parseResult({ contract: 1, status: 'done', tasks: 'not a list', tasksComplete: 'yes' }, '');
  assert.ok(bad.ok, 'the result stays valid');
  assert.deepEqual(bad.value.tasks, { list: 'not a list', complete: 'yes' });
  assert.equal(parseTasks(bad.value.tasks)?.ok, false);
  const plain = parseResult({ contract: 1, status: 'noop' }, '');
  assert.ok(plain.ok && plain.value.tasks === undefined);
  const applied = parseResult({ contract: 1, status: 'done', tasksComplete: true, tasksApplied: { count: 3, outcome: 'stored' } }, '');
  assert.ok(applied.ok && applied.value.tasks === undefined, 'a stripped file publishes nothing');
});

/** A store whose calls a test can hold or fail: `onGet` runs once a read has its answer, `onCreate` after a body is created, `onStateWrite` before the state is written. */
function hookedDocs(docs: DocStore, hooks: { onGet?: (key: string) => Promise<void> | void; onCreate?: (key: string) => Promise<void> | void; onStateWrite?: () => Promise<void> | void }): DocStore {
  return {
    ...docs,
    get: async <T>(collection: string, key: string) => { const found = await docs.get<T>(collection, key); if (collection === TASKS_COLLECTION) await hooks.onGet?.(key); return found; },
    list: (collection, filter) => docs.list(collection, filter),
    delete: (collection, key) => docs.delete(collection, key),
    create: async (collection, key, value, ttlMs) => {
      if (collection === TASKS_COLLECTION && key === TASKS_STATE_KEY) await hooks.onStateWrite?.();
      const created = await docs.create(collection, key, value, ttlMs);
      if (collection === TASKS_COLLECTION && key.startsWith(BODY_PREFIX)) await hooks.onCreate?.(key);
      return created;
    },
    replace: async (collection, key, value, options) => {
      if (collection === TASKS_COLLECTION && key === TASKS_STATE_KEY) await hooks.onStateWrite?.();
      return docs.replace(collection, key, value, options);
    },
  };
}

const ids = (list: { tasks: { id: string }[] }): string[] => list.tasks.map((card) => card.id);

test('a failure between the body write and the state write leaves the last confirmed list readable, and the same publication repairs it', async () => {
  const { manifest, docs } = await setup();
  const t0 = new Date('2026-12-20T10:00:00Z');
  await applyTasks(docs, discover, publish([task('a'), task('b')]), t0);
  let fail = true;
  const failing = hookedDocs(docs, { onStateWrite: () => { if (fail) { fail = false; throw new Error('the state store did not answer'); } } });
  await assert.rejects(applyTasks(failing, discover, publish([task('c')]), new Date('2026-12-20T10:05:00Z')), /did not answer/);
  let list = await buildTasks(manifest, docs, { host: 'vm1' });
  assert.deepEqual(ids(list), ['a', 'b'], 'the cards the state names, not the body written after them');
  assert.equal(list.snapshot?.at, t0.toISOString());
  assert.equal(list.snapshot?.error, null);
  assert.equal((await bodies(docs)).length, 2, 'the unnamed body is still there');
  const t2 = new Date('2026-12-20T10:10:00Z');
  assert.equal((await applyTasks(docs, discover, publish([task('c')]), t2)).outcome, 'stored');
  list = await buildTasks(manifest, docs, { host: 'vm1' });
  assert.deepEqual(ids(list), ['c']);
  assert.equal(list.snapshot?.at, t2.toISOString());
  assert.equal((await bodies(docs)).length, 2, 'current and previous');
});

test('of two first publishers one becomes the source and the other is refused, and none of its cards can be read', async () => {
  const { manifest, docs } = await setup();
  let waiting = 0;
  let release: () => void = () => undefined;
  const both = new Promise<void>((resolve) => { release = resolve; });
  // Both read the state before either writes it.
  const racing = hookedDocs(docs, { onGet: async (key) => { if (key === TASKS_STATE_KEY && waiting < 2) { waiting += 1; if (waiting === 2) release(); await both; } } });
  const [a, b] = await Promise.all([
    applyTasks(racing, discover, publish([task('from-discover')])),
    applyTasks(racing, { workflow: 'tasks', operation: 'work' }, publish([task('from-work')])),
  ]);
  const outcomes = [a, b].map((applied) => (applied.outcome === 'refused' ? applied.code : applied.outcome)).sort();
  assert.deepEqual(outcomes, ['other-source', 'stored']);
  const list = await buildTasks(manifest, docs, { host: 'vm1' });
  const winner = a.outcome === 'stored' ? 'from-discover' : 'from-work';
  assert.deepEqual(ids(list), [winner]);
  assert.equal((await bodies(docs)).length, 1, 'the refused publisher\'s body is gone');
});

test('a missing current body falls back to the previous one and says so; with both missing the list is empty and says why', async () => {
  const { manifest, docs } = await setup();
  const t0 = new Date('2026-12-20T10:00:00Z');
  await applyTasks(docs, discover, publish([task('a')], false), t0);
  await applyTasks(docs, discover, publish([task('b')]), new Date('2026-12-20T10:05:00Z'));
  const state = (await docs.get<TasksState>(TASKS_COLLECTION, TASKS_STATE_KEY))?.value;
  await docs.delete(TASKS_COLLECTION, state?.body?.key ?? '');
  let list = await buildTasks(manifest, docs, { host: 'vm1' });
  assert.deepEqual(ids(list), ['a']);
  assert.equal(list.snapshot?.error, 'body-missing');
  assert.equal(list.snapshot?.at, t0.toISOString(), 'the time of the list actually shown');
  assert.equal(list.snapshot?.complete, false);
  assert.match(tasksText(list), /cannot be read \(body-missing\); showing the one before it/);
  await docs.delete(TASKS_COLLECTION, state?.previous?.key ?? '');
  list = await buildTasks(manifest, docs, { host: 'vm1' });
  assert.deepEqual(list.tasks, []);
  assert.equal(list.snapshot?.error, 'body-missing');
  assert.equal(list.snapshot?.complete, false, 'never an empty complete list');
  assert.equal(list.snapshot?.at, null);
});

test('a body that does not match its reference is never shown, and a partial list merges only into verified cards', async () => {
  const { manifest, docs } = await setup();
  await applyTasks(docs, discover, publish([task('a'), task('b')]));
  await applyTasks(docs, discover, publish([task('c')]));
  const state = (await docs.get<TasksState>(TASKS_COLLECTION, TASKS_STATE_KEY))?.value;
  const key = state?.body?.key ?? '';
  const body = (await docs.get<{ tasks: unknown[] }>(TASKS_COLLECTION, key))?.value;
  await docs.replace(TASKS_COLLECTION, key, { ...body, tasks: [task('foreign')] });
  let list = await buildTasks(manifest, docs, { host: 'vm1' });
  assert.deepEqual(ids(list), ['a', 'b']);
  assert.equal(list.snapshot?.error, 'body-missing');
  await applyTasks(docs, discover, publish([task('d')], false));
  list = await buildTasks(manifest, docs, { host: 'vm1' });
  assert.deepEqual(ids(list), ['a', 'b', 'd']);
  assert.equal(list.snapshot?.error, null);
});

test('a body written for a generation another publisher has just reached is neither swept nor named', async () => {
  const { manifest, docs } = await setup();
  const t = (minute: number) => new Date(Date.UTC(2026, 11, 20, 10, minute));
  await applyTasks(docs, discover, publish([task('n')]), t(0));
  const verified = async (expected: string[]): Promise<void> => {
    const list = await buildTasks(manifest, docs, { host: 'vm1' });
    assert.equal(list.snapshot?.error, null);
    assert.deepEqual(ids(list), expected);
  };
  // B reads the state at generation N and is held there.
  let hold: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { hold = resolve; });
  let readB = 0;
  let readSeen: () => void = () => undefined;
  const bRead = new Promise<void>((resolve) => { readSeen = resolve; });
  const createdByB: string[] = [];
  const bDocs = hookedDocs(docs, {
    onGet: async (key) => { if (key === TASKS_STATE_KEY && readB === 0) { readB += 1; readSeen(); await held; } },
    onCreate: async (key) => { createdByB.push(key); assert.ok((await bodies(docs)).includes(key), 'a sweep has not removed it'); await verified(['a1']); },
  });
  const b = applyTasks(bDocs, discover, publish([task('b1')]), t(2));
  await bRead;
  // A moves the state to N+1 and sweeps.
  await applyTasks(docs, discover, publish([task('a1')]), t(1));
  await verified(['a1']);
  const afterA = await bodies(docs);
  hold();
  const applied = await b;
  assert.equal(applied.outcome, 'stored');
  assert.equal(createdByB.length, 2, 'B lost its first write and wrote a new body');
  const generations = createdByB.map((key) => Number(/^body-(\d+)-/.exec(key)?.[1]));
  assert.equal(generations[1], (generations[0] ?? 0) + 1, 'the retry writes for the next generation, never the earlier key');
  assert.notEqual(createdByB[0], createdByB[1]);
  assert.ok(!afterA.includes(createdByB[0] ?? ''), 'A swept before B wrote, so it never saw it');
  await verified(['b1']);
  const left = await bodies(docs);
  assert.ok(!left.includes(createdByB[0] ?? ''), 'the body B never named is swept once the state is past its generation');
  assert.equal(left.length, 2);
});

test('the bodies kept stay bounded over many racing publications, each read verified', async () => {
  const { manifest, docs } = await setup();
  for (let round = 0; round < 15; round += 1) {
    await Promise.all([
      applyTasks(docs, discover, publish([task('x' + round)]), new Date(Date.UTC(2026, 11, 20, 10, round, 0))),
      applyTasks(docs, discover, publish([task('y' + round)]), new Date(Date.UTC(2026, 11, 20, 10, round, 30))),
    ]);
    const list = await buildTasks(manifest, docs, { host: 'vm1' });
    assert.equal(list.snapshot?.error, null);
    assert.equal(list.tasks.length, 1);
    assert.ok((await bodies(docs)).length <= 4, 'round ' + round + ': ' + (await bodies(docs)).join(' '));
  }
  // An identical republish writes no body.
  const spy = countingCards(docs);
  const last = (await buildTasks(manifest, docs, { host: 'vm1' })).tasks[0]?.id ?? '';
  await applyTasks(spy.docs, discover, publish([task(last)]));
  assert.equal(spy.writes(), 0);
  assert.ok((await bodies(docs)).length <= 2);
});

/** A store that hands every value back with its object keys in reverse order, as a backend that reorders keys may. */
function reorderingDocs(docs: DocStore): DocStore {
  const reorder = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(reorder);
    if (typeof value !== 'object' || value === null) return value;
    return Object.fromEntries(Object.keys(value).sort().reverse().map((key) => [key, reorder((value as Record<string, unknown>)[key])]));
  };
  return {
    ...docs,
    get: async <T>(collection: string, key: string) => { const found = await docs.get<T>(collection, key); return found ? { ...found, value: reorder(found.value) as T } : found; },
    list: async <T>(collection: string, filter?: Parameters<DocStore['list']>[1]) => (await docs.list<T>(collection, filter)).map((item) => ({ ...item, value: reorder(item.value) as T })),
    delete: (collection, key) => docs.delete(collection, key),
    create: (collection, key, value, ttlMs) => docs.create(collection, key, value, ttlMs),
    replace: (collection, key, value, options) => docs.replace(collection, key, value, options),
  };
}

test('a body whose keys the store returns in another order still verifies, and the same list again writes no body', async () => {
  const { manifest, docs } = await setup();
  const reordering = reorderingDocs(docs);
  const cards = [
    task('a', { phase: 'in_progress', stage: 'implementing', links: [{ name: 'issue', ref: 'https://example.test/1' }], subjects: [{ workflow: 'tasks', subject: 'a' }] }),
    task('b', { description: 'line one', updatedAt: '2026-12-20T10:00:00Z' }),
  ];
  assert.equal((await applyTasks(reordering, discover, publish(cards))).outcome, 'stored');
  const list = await buildTasks(manifest, reordering, { host: 'vm1' });
  assert.deepEqual(ids(list), ['a', 'b']);
  assert.equal(list.snapshot?.error, null, 'the reordered body verifies');
  const again = await applyTasks(reordering, discover, publish(cards));
  assert.ok(again.outcome === 'stored' && !again.bodyWritten, 'the same cards are recognised as the kept ones');
  const partial = await applyTasks(reordering, discover, publish([task('c')], false));
  assert.equal(partial.outcome, 'stored');
  assert.deepEqual(ids(await buildTasks(manifest, reordering, { host: 'vm1' })), ['a', 'b', 'c'], 'a partial list merges into the reordered cards');
});

test('the same list published over a missing or altered current body writes a fresh one and reads clean', async () => {
  const { manifest, docs } = await setup();
  const cards = [task('a'), task('b')];
  await applyTasks(docs, discover, publish([task('old')]));
  await applyTasks(docs, discover, publish(cards));
  for (const damage of ['delete', 'tamper', 'delete', 'tamper']) {
    const state = (await docs.get<TasksState>(TASKS_COLLECTION, TASKS_STATE_KEY))?.value;
    const key = state?.body?.key ?? '';
    if (damage === 'delete') await docs.delete(TASKS_COLLECTION, key);
    else {
      const body = (await docs.get<{ tasks: unknown[] }>(TASKS_COLLECTION, key))?.value;
      await docs.replace(TASKS_COLLECTION, key, { ...body, tasks: [task('foreign')] });
    }
    assert.equal((await buildTasks(manifest, docs, { host: 'vm1' })).snapshot?.error, 'body-missing', damage + ': the damage is seen');
    const applied = await applyTasks(docs, discover, publish(cards));
    assert.ok(applied.outcome === 'stored' && applied.bodyWritten, damage + ': a fresh body is written');
    const list = await buildTasks(manifest, docs, { host: 'vm1' });
    assert.deepEqual(ids(list), ['a', 'b'], damage + ': the list reads again');
    assert.equal(list.snapshot?.error, null, damage + ': with no error');
    assert.ok((await bodies(docs)).length <= 2, damage + ': the bodies stay bounded');
  }
});

test('a slot held for the subject of another workflow is not shown on the task; a hold whose run is gone counts by pool', async () => {
  const { manifest, docs } = await setup();
  const jobs = new JobStore(docs, manifest.runtime.retentionMs);
  const queue = (workflow: string, subject: string, id: string, member: string) => enqueue(jobs, { project: 'demo', workflow, operation: 'work', subject, member, input: {}, trigger: { id, name: 'test', kind: 'manual' } });
  // Workflow other pins w2 for its own item-1 with a queued job; workflow tasks pins w1 for item-2 with a wait.
  await queue('other', 'item-1', 'o1', 'w2');
  await new WaitStore(docs).open('demo', 'tasks', 'j1', 1, { on: 'answer', subject: 'item-2', resume: 'work', member: 'w1', input: {} });
  // A subject hold of item-3 on w2 whose starting run is no longer retained names no workflow.
  const since = new Date().toISOString();
  await docs.create(SLOT_HOLDS_COLLECTION, slotHoldKey('slot', 'w2'), { pool: 'slot', member: 'w2', subject: 'item-3', since, by: 'run', job: 'gone' } satisfies SubjectHold);
  await docs.create(SLOT_HOLDS_COLLECTION, slotHoldKey('slot', 'w1'), { pool: 'slot', member: 'w1', subject: 'item-4', since, by: 'run', job: (await queue('other', 'item-4', 'o4', 'w1')).id } satisfies SubjectHold);
  await applyTasks(docs, discover, publish([
    task('item-1', { subjects: [{ workflow: 'tasks', subject: 'item-1' }, { workflow: 'other', subject: 'item-1' }] }),
    task('item-2', { subjects: [{ workflow: 'tasks', subject: 'item-2' }, { workflow: 'other', subject: 'item-2' }] }),
    task('item-3', { subjects: [{ workflow: 'tasks', subject: 'item-3' }] }),
    task('item-4', { subjects: [{ workflow: 'tasks', subject: 'item-4' }, { workflow: 'other', subject: 'item-4' }] }),
  ]));
  const list = await buildTasks(manifest, docs, { host: 'vm1' });
  const slot = (id: string, index: number) => list.tasks.find((card) => card.id === id)?.subjects[index]?.runtime.slot ?? null;
  assert.equal(slot('item-1', 0), null, 'the other workflow\'s queued job does not hold the slot for tasks/item-1');
  assert.equal(slot('item-1', 1)?.member, 'w2');
  assert.equal(slot('item-2', 0)?.member, 'w1');
  assert.equal(slot('item-2', 1), null, 'the tasks wait does not hold the slot for other/item-2');
  assert.equal(slot('item-3', 0)?.member, 'w2', 'a hold whose run is gone counts in a pool the workflow uses');
  assert.equal(slot('item-4', 0), null, 'a hold started by another workflow\'s run');
  assert.equal(slot('item-4', 1)?.member, 'w1');
});
