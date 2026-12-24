import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HerdrRefusal, type Herdr } from './herdr.ts';
import { JobStore } from './jobs.ts';
import { createLogger } from './log.ts';
import { parseManifest, type Manifest } from './manifest.ts';
import { communicationScript, deliverInbox, ensureCommunication, inert, isRootHost, knownHosts, monitorHost, postInbox, raiseEvent, ROOT_INBOX_COLLECTION, ROOT_SESSIONS_COLLECTION, rootText, type InboxItem, type RootSession } from './root.ts';
import { createFileBackend } from './state/file.ts';
import { absentHerdr } from './test-support/project.ts';

const log = createLogger({ level: 'error', write: () => undefined });

function manifestIn(dir: string, root = "root: { instructions: operator/root.md, args: ['--permission-mode', 'auto'] }"): Manifest {
  return parseManifest(`
contract: 1
project: acme
state: { provider: file, dir: ${join(dir, '.state')} }
runtime: { stateDir: ${join(dir, '.runtime')} }
herdr: { workspace: acme }
${root}
workflows:
  tasks:
    operations:
      discover: { kind: script, command: 'true' }
`, join(dir, 'operator.yaml')).manifest;
}

/** A herdr that records what it was asked and answers from the fields a test sets. */
function fakeHerdr(): Herdr & { calls: string[]; typed: string[]; shell: boolean; status: string; workspace: string | undefined } {
  let tabs = 0;
  const fake = {
    ...absentHerdr,
    calls: [] as string[],
    typed: [] as string[],
    shell: false,
    status: 'idle',
    workspace: undefined as string | undefined,
    available: async () => true,
    findWorkspace: async (label: string) => { fake.calls.push(`find ${label}`); return fake.workspace; },
    createWorkspace: async (cwd: string, label: string) => { fake.calls.push(`workspace ${label} ${cwd}`); fake.workspace = 'w9'; return { workspaceId: 'w9', tabId: 't0', paneId: 'p0' }; },
    createTab: async (workspaceId: string) => { tabs += 1; fake.calls.push(`tab ${workspaceId}`); return { tabId: `t${tabs}`, paneId: `p${tabs}`, workspaceId }; },
    closeTab: async (tabId: string) => { fake.calls.push(`close ${tabId}`); return 'closed' as const; },
    runInPane: async (paneId: string, command: string) => { fake.typed.push(`${paneId}: ${command}`); },
    atShell: async () => fake.shell,
    agentStatus: async () => fake.status,
  };
  return fake;
}

test('the communication session resumes its claude session and carries the root instructions', () => {
  const dir = '/repo';
  const manifest = manifestIn(dir);
  const fresh = communicationScript(manifest, { id: 'abc', resume: false }, '/state/root/communication.md', '/state/root/first.md');
  assert.equal(fresh, '#!/bin/sh\ncd /repo || exit 1\nexec env OPERATOR_MANIFEST=/repo/operator.yaml claude --session-id abc --permission-mode auto --append-system-prompt "$(cat /state/root/communication.md)" "$(cat /state/root/first.md)"\n');
  const resumed = communicationScript(manifest, { id: 'abc', resume: true }, '/state/root/communication.md');
  assert.match(resumed, /claude --resume abc .*--append-system-prompt "\$\(cat \/state\/root\/communication.md\)"\n$/);
  assert.match(communicationScript(manifestIn("/it's here"), { id: 'abc', resume: false }, "/it's here/s.md"), /^cd '\/it'\\''s here' \|\| exit 1$/m, 'paths are quoted for sh');
  assert.match(rootText(manifest, 'communication'), /root session of project acme[\s\S]*\/repo\/operator\/root.md/);
});

test('only the primary runs the root sessions once hosts are named', () => {
  const one = manifestIn('/repo');
  assert.equal(isRootHost(one, 'any-host'), true);
  const unnamed = parseManifest(`
contract: 1
project: acme
state: { provider: file }
primary: host-a
herdr: { workspace: acme }
root: {}
workflows:
  tasks: { operations: { discover: { kind: script, command: 'true' } } }
`, '/repo/operator.yaml').manifest;
  assert.equal(isRootHost(unnamed, 'host-a'), true, 'a named primary holds the root even with one host');
  assert.equal(isRootHost(unnamed, 'host-b'), false);
  const named = parseManifest(`
contract: 1
project: acme
state: { provider: file }
primary: host-a
herdr: { workspace: acme }
root: {}
pools:
  slot: { workspaces: { w1: { cwd: ., host: host-a }, w2: { cwd: ., host: host-b } } }
workflows:
  tasks: { operations: { discover: { kind: script, command: 'true' } } }
`, '/repo/operator.yaml').manifest;
  assert.equal(isRootHost(named, 'host-a'), true);
  assert.equal(isRootHost(named, 'host-b'), false);
});

test('the communication session is started once, kept while it runs, and resumed when it ended', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'operator-root-'));
  const config = process.env['CLAUDE_CONFIG_DIR'];
  process.env['CLAUDE_CONFIG_DIR'] = join(dir, 'claude');
  try {
    const manifest = manifestIn(dir);
    const docs = createFileBackend(join(dir, '.state'), manifest.state.namespace).docs;
    const herdr = fakeHerdr();
    const deps = { manifest, docs, herdr, host: 'host-a', log };
    const start = new Date('2026-12-15T10:00:00Z');
    const first = await ensureCommunication(deps, { first: 'set up the project', now: start });
    assert.equal(first.action, 'started');
    assert.deepEqual(herdr.calls, ['find acme', `workspace acme ${dir}`], 'a workspace made for the session lends it its first tab');
    assert.equal(herdr.typed.length, 1);
    const script = join(manifest.runtime.stateDir, 'root', 'communication.sh');
    assert.equal(herdr.typed[0], `p0: sh ${script}`);
    assert.match(await readFile(script, 'utf8'), new RegExp(`exec env OPERATOR_MANIFEST=\\S+ claude --session-id ${first.session.sessionId} .*first\\.md`));
    assert.equal(await readFile(join(manifest.runtime.stateDir, 'root', 'first.md'), 'utf8'), 'set up the project');
    const record = (await docs.get<RootSession>(ROOT_SESSIONS_COLLECTION, 'communication'))?.value;
    assert.equal(record?.paneId, 'p0');
    assert.equal(record?.workspaceId, 'w9');
    assert.equal(record?.host, 'host-a');

    assert.equal((await ensureCommunication(deps, { now: new Date(start.getTime() + 60_000) })).action, 'running');
    herdr.shell = true;
    // Ended a minute after it started: within the restart interval, so it is left alone for now.
    assert.equal((await ensureCommunication(deps, { now: new Date(start.getTime() + 60_000) })).action, 'running');
    const later = await ensureCommunication(deps, { now: new Date(start.getTime() + 10 * 60_000) });
    assert.equal(later.action, 'restarted');
    assert.equal(herdr.typed.length, 2);
    assert.equal(herdr.typed[1], `p0: sh ${script}`);
    const again = await readFile(script, 'utf8');
    assert.match(again, new RegExp(`--session-id ${first.session.sessionId} `), 'no transcript to resume, so the same id starts afresh');
    assert.doesNotMatch(again, /first\.md/, 'a restart does not repeat the setup message');
  } finally {
    if (config === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
    else process.env['CLAUDE_CONFIG_DIR'] = config;
    await rm(dir, { recursive: true, force: true });
  }
});

test('a communication session found running gets its tab title once, however many passes find it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'operator-root-'));
  try {
    const manifest = manifestIn(dir);
    const docs = createFileBackend(join(dir, '.state'), manifest.state.namespace).docs;
    // Started by `operator init`, whose process ended before its terminal's tab could be named.
    await docs.create<RootSession>(ROOT_SESSIONS_COLLECTION, 'communication', { host: 'host-a', workspaceId: 'w9', tabId: 't4', paneId: 'p4', sessionId: 's1', startedAt: new Date().toISOString() });
    const titles: string[] = [];
    const herdr = { ...fakeHerdr(), setTitle: async (paneId: string, title: string) => { titles.push(`${paneId} ${title}`); } };
    const deps = { manifest, docs, herdr, host: 'host-a', log };
    assert.equal((await ensureCommunication(deps)).action, 'running');
    assert.equal((await ensureCommunication(deps)).action, 'running');
    assert.deepEqual(titles, ['p4 operator: root'], 'named once by the first pass that finds it, not again on every pass');
    const refusing = { ...herdr, setTitle: async () => { throw new Error('refused'); } };
    assert.equal((await ensureCommunication({ ...deps, herdr: refusing })).action, 'running', 'a refused title costs the session nothing');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('notices reach the communication session once it has been idle a minute, once each', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'operator-root-'));
  try {
    const manifest = manifestIn(dir);
    const docs = createFileBackend(join(dir, '.state'), manifest.state.namespace).docs;
    const herdr = fakeHerdr();
    const deps = { manifest, docs, herdr, host: 'host-a', log };
    await docs.replace(ROOT_SESSIONS_COLLECTION, 'communication', { host: 'host-a', workspaceId: 'w1', tabId: 't1', paneId: 'p7', sessionId: 's', startedAt: '2026-12-15T10:00:00Z' });
    await postInbox(docs, 'q:j1:1', 'work on a asks: which base?', new Date('2026-12-15T10:00:00Z'));
    await postInbox(docs, 'q:j1:1', 'the same notice again', new Date('2026-12-15T10:00:01Z'));
    await postInbox(docs, 'm:j2:1', 'monitor done:\nre-ran b', new Date('2026-12-15T10:00:02Z'));
    const quiet: { idleSince?: number } = {};
    const at = (seconds: number): Date => new Date(Date.parse('2026-12-15T10:01:00Z') + seconds * 1000);
    herdr.status = 'working';
    assert.equal(await deliverInbox(deps, quiet, at(0)), 0);
    herdr.status = 'idle';
    assert.equal(await deliverInbox(deps, quiet, at(30)), 0, 'idle, but perhaps the person is typing');
    herdr.status = 'working';
    assert.equal(await deliverInbox(deps, quiet, at(60)), 0);
    herdr.status = 'idle';
    assert.equal(await deliverInbox(deps, quiet, at(90)), 0, 'busy in between: the quiet minute starts again');
    assert.equal(await deliverInbox(deps, quiet, at(150)), 2);
    assert.deepEqual(herdr.typed, ['p7: operator: work on a asks: which base? / monitor done: re-ran b']);
    assert.ok((await docs.list<InboxItem>(ROOT_INBOX_COLLECTION)).every((item) => item.value.deliveredAt));
    await postInbox(docs, 'm:j3:1', 'monitor done: one more', at(151));
    assert.equal(await deliverInbox(deps, quiet, at(180)), 0, 'after a delivery it waits for quiet again');
    assert.equal(await deliverInbox(deps, quiet, at(250)), 1);
    assert.equal(herdr.typed.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('two starters at once leave one communication session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'operator-root-'));
  try {
    const manifest = manifestIn(dir);
    const docs = createFileBackend(join(dir, '.state'), manifest.state.namespace).docs;
    const herdr = fakeHerdr();
    herdr.workspace = 'w1';
    const deps = { manifest, docs, herdr, host: 'host-a', log };
    const results = await Promise.all([ensureCommunication(deps), ensureCommunication(deps)]);
    assert.deepEqual(results.map((result) => result.action).sort(), ['running', 'started']);
    assert.equal(herdr.typed.length, 1, 'one session was started');
    assert.equal(herdr.calls.filter((call) => call.startsWith('close ')).length, 1, 'the other tab was closed');
    const record = (await docs.get<RootSession>(ROOT_SESSIONS_COLLECTION, 'communication'))?.value;
    assert.equal(herdr.typed[0]?.split(':')[0], record?.paneId);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('two starters replacing a lost session leave one, and a typed notice can run nothing in a shell', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'operator-root-'));
  try {
    const manifest = manifestIn(dir);
    const docs = createFileBackend(join(dir, '.state'), manifest.state.namespace).docs;
    const herdr = fakeHerdr();
    herdr.workspace = 'w1';
    herdr.atShell = async (paneId: string) => { if (paneId === 'p-lost') throw new HerdrRefusal('pane_not_found', 'no such pane'); return false; };
    await docs.replace(ROOT_SESSIONS_COLLECTION, 'communication', { host: 'host-a', workspaceId: 'w1', tabId: 't-lost', paneId: 'p-lost', sessionId: 's', startedAt: '2026-12-15T10:00:00Z' });
    const deps = { manifest, docs, herdr, host: 'host-a', log };
    const results = await Promise.all([ensureCommunication(deps), ensureCommunication(deps)]);
    assert.deepEqual(results.map((result) => result.action).sort(), ['running', 'started']);
    assert.equal(herdr.typed.length, 1, 'one session was started');
    assert.equal(herdr.calls.filter((call) => call.startsWith('close ')).length, 1, 'the other tab was closed');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const typed = inert('PR #12 asks: run `rm -rf x`; then $(id) > /tmp/f && echo "done" | tee (y)\nnext !! ^a^b \u001b[201~\u0015echo X');
  assert.doesNotMatch(typed, /[;&|`'"$<>()\\!^\u0000-\u001f\u007f-\u009f]/);
  assert.match(typed, /^PR #12 asks: run ’rm -rf x’, then ＄\[id\] › \/tmp\/f \+\+ echo ”done” \/ tee \[y\]/);
});

test('notices are never typed into a shell, and a long batch leaves whole notices for the next message', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'operator-root-'));
  try {
    const manifest = manifestIn(dir);
    const docs = createFileBackend(join(dir, '.state'), manifest.state.namespace).docs;
    const herdr = fakeHerdr();
    const deps = { manifest, docs, herdr, host: 'host-a', log };
    await docs.replace(ROOT_SESSIONS_COLLECTION, 'communication', { host: 'host-a', workspaceId: 'w1', tabId: 't1', paneId: 'p7', sessionId: 's', startedAt: '2026-12-15T10:00:00Z' });
    for (let index = 1; index <= 5; index += 1) await postInbox(docs, `m:j${index}:1`, `${index}${'x'.repeat(378)};echo SHELL`, new Date(Date.parse('2026-12-15T10:00:00Z') + index * 1000));
    const quiet: { idleSince?: number } = {};
    const at = (seconds: number): Date => new Date(Date.parse('2026-12-15T10:01:00Z') + seconds * 1000);
    herdr.status = 'done';
    herdr.shell = true;
    await deliverInbox(deps, quiet, at(0));
    assert.equal(await deliverInbox(deps, quiet, at(70)), 0, 'the agent exited: its last status is left, the shell holds the pane');
    assert.deepEqual(herdr.typed, []);
    herdr.shell = false;
    const first = await deliverInbox(deps, quiet, at(80));
    assert.ok(first > 0 && first < 5, `a message under the limit takes whole notices (${first})`);
    assert.ok((herdr.typed[0] ?? '').length <= 'p7: '.length + 1_500);
    assert.doesNotMatch(herdr.typed[0] ?? '', /…/, 'no notice is cut');
    await deliverInbox(deps, quiet, at(90));
    assert.equal(await deliverInbox(deps, quiet, at(160)), 5 - first, 'the rest come in the next message');
    assert.ok((await docs.list<InboxItem>(ROOT_INBOX_COLLECTION)).every((item) => item.value.deliveredAt));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an event queues one monitor run per id, and none without a monitor', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'operator-root-'));
  try {
    const manifest = manifestIn(dir);
    const jobs = new JobStore(createFileBackend(join(dir, '.state'), manifest.state.namespace).docs, manifest.runtime.retentionMs);
    const event = { name: 'failed', id: 'failed:j1:2', subject: 'task-a', detail: { job: { id: 'j1' } } };
    const raised = await raiseEvent(jobs, manifest, event);
    assert.equal(raised?.created, true);
    assert.equal((await raiseEvent(jobs, manifest, event))?.created, false);
    const job = await jobs.get(raised?.id ?? '');
    assert.equal(job?.workflow, 'root');
    assert.equal(job?.operation, 'monitor');
    assert.equal(job?.trigger.kind, 'event');
    assert.deepEqual(job?.input, { event: 'failed', job: { id: 'j1' } });
    assert.equal(await raiseEvent(jobs, manifestIn(dir, 'root: { monitor: false }'), { ...event, id: 'other' }), undefined);
    // The monitor's job record expires long before a job stuck for weeks: the event still is not raised again.
    await jobs.docs.delete('jobs', raised?.id ?? '');
    assert.deepEqual(await raiseEvent(jobs, manifest, event), { id: raised?.id, created: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an event asked for a worker goes to that worker\'s monitor; the primary\'s, an undeclared host\'s and a one-host project\'s stay unpinned', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'operator-root-'));
  try {
    const hosted = parseManifest(`
contract: 1
project: acme
state: { provider: file, dir: ${join(dir, '.state')} }
runtime: { stateDir: ${join(dir, '.runtime')} }
primary: host-a
herdr: { workspace: acme }
root: { monitor: { stuckAfter: 1h } }
pools:
  slot: { workspaces: { w1: { cwd: ., host: host-a }, w2: { cwd: ., host: host-b } } }
workflows:
  tasks: { operations: { discover: { kind: script, command: 'true' } } }
`, join(dir, 'operator.yaml')).manifest;
    assert.equal(monitorHost(hosted, 'host-b'), 'host-b');
    assert.equal(monitorHost(hosted, 'host-a'), undefined);
    assert.equal(monitorHost(hosted, 'host-z'), undefined);
    assert.deepEqual(knownHosts(hosted), ['host-a', 'host-b']);
    const jobs = new JobStore(createFileBackend(join(dir, '.state'), hosted.state.namespace).docs, hosted.runtime.retentionMs);
    const pinned = await jobs.get((await raiseEvent(jobs, hosted, { name: 'disk-low', id: 'e1', subject: 'host-host-b', detail: { host: 'host-b', runsOn: 'forged' }, host: 'host-b' }))?.id ?? '');
    assert.equal(pinned?.host, 'host-b');
    assert.deepEqual(pinned?.input, { event: 'disk-low', host: 'host-b', runsOn: 'host-b' }, 'the input cannot name another host to run on');
    const primary = await jobs.get((await raiseEvent(jobs, hosted, { name: 'check', id: 'e2', subject: '', detail: {}, host: 'host-a' }))?.id ?? '');
    assert.equal(primary?.host, undefined);
    assert.equal(primary?.input['runsOn'], 'host-a');
    const stray = await jobs.get((await raiseEvent(jobs, hosted, { name: 'check', id: 'e3', subject: '', detail: {}, host: 'host-z' }))?.id ?? '');
    assert.equal(stray?.host, undefined, 'a host the manifest does not declare runs no monitor');
    const single = manifestIn(dir, 'root: { monitor: { stuckAfter: 1h } }');
    const alone = await jobs.get((await raiseEvent(jobs, single, { name: 'check', id: 'e4', subject: '', detail: {}, host: 'host-b' }))?.id ?? '');
    assert.equal(alone?.host, undefined);
    assert.equal(alone?.input['runsOn'], undefined, 'one host needs no name for where the monitor runs');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
