import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { appSpace, createHc, hcRefusal, hcStatus, listHcPanes, type HcExec } from './hc.ts';
import { HerdrRefusal } from './herdr.ts';

const terminal = (fields: Record<string, unknown>): string => JSON.stringify({ address: 't7', state: 'live', pid: 100, cwd: '/repo', labels: { 'operator.workspace': 'demo' }, foreground: { pid: 100, cwd: '/repo' }, status: null, ...fields });

test('the hc adapter starts a kept shell terminal Herdr App shows, in the space named after its workspace, and types the wrapper into it', async () => {
  const calls: string[][] = [];
  const exec: HcExec = async (args) => {
    calls.push(args);
    if (args[0] === 'run') return JSON.stringify({ address: 't7', state: 'live' });
    if (args[0] === 'get') return terminal({});
    return '{}';
  };
  const docs: string[] = [];
  const hc = createHc('demo', exec, async (name) => { docs.push(name); return { spaces: [{ id: 'spOther', name: 'other' }, { id: 'spDemo', name: 'demo' }] }; });
  assert.equal(await hc.findWorkspace('demo'), 'demo', 'a workspace is a label, so every name exists');
  assert.deepEqual(await hc.createTab('demo', '/repo', 'pr-7 op:review'), { tabId: 't7', paneId: 't7', workspaceId: 'demo' });
  assert.deepEqual(docs, ['herdr-app'], 'the App layout is read, never written');
  const [run] = calls;
  assert.deepEqual(run?.slice(0, 8), ['run', '--bg', '--no-parent', '--no-notify', '--outlive-parent', '--keep', '--cwd', '/repo']);
  const labels = (run ?? []).filter((_, index, all) => all[index - 1] === '--label');
  assert.equal(labels[0], 'herdr.space=spDemo');
  assert.match(labels[1] ?? '', /^herdr\.tab=tb[0-9a-f]{32}$/);
  assert.deepEqual(labels.slice(2), ['operator.project=demo', 'operator.workspace=demo', 'operator.title=pr-7 op:review', 'where=demo / pr-7 op:review']);
  await hc.createTab('demo', '/repo', 'pr-8 op:review');
  assert.notEqual(calls[1]?.[11], labels[1], 'each terminal is a tab of its own');
  await hc.runInPane('t7', "node cli.ts job-exec '/runs/a 1'");
  assert.deepEqual(calls[2], ['send', 't7', "node cli.ts job-exec '/runs/a 1'"]);
  await hc.setTitle('t7', 'pr-7 op:fix');
  assert.deepEqual(calls.at(-1), ['label', 't7', 'operator.title=pr-7 op:fix', 'where=demo / pr-7 op:fix']);
  assert.deepEqual(await hc.createWorkspace?.('/repo', 'demo'), { tabId: 't7', paneId: 't7', workspaceId: 'demo' });
});

test('a terminal reads in herdr\'s words: its own status, unknown when it reports none, error as blocked', async () => {
  assert.equal(hcStatus({ address: 't1', status: null }), 'unknown');
  assert.equal(hcStatus({ address: 't1', status: { state: 'working' } }), 'working');
  assert.equal(hcStatus({ address: 't1', status: { state: 'done' } }), 'done');
  assert.equal(hcStatus({ address: 't1', status: { state: 'blocked' } }), 'blocked');
  assert.equal(hcStatus({ address: 't1', status: { state: 'error' } }), 'blocked');
  let answer = terminal({ status: { state: 'idle', app: 'claude-code' } });
  const hc = createHc('demo', async () => answer);
  assert.equal(await hc.agentStatus('t7'), 'idle');
  assert.equal(await hc.agentSession('t7'), undefined, 'Core names no session, so a busy terminal is never taken over');
  answer = terminal({ state: 'finished' });
  await assert.rejects(hc.agentStatus('t7'), (error: unknown) => error instanceof HerdrRefusal && error.reason === 'pane_not_found');
});

test('a terminal is at its shell only while the shell is its foreground program', async () => {
  let answer = terminal({});
  const hc = createHc('demo', async () => answer);
  assert.equal(await hc.atShell('t7'), true);
  answer = terminal({ foreground: { pid: 140, cwd: '/repo' } });
  assert.equal(await hc.atShell('t7'), false);
  answer = terminal({ foreground: null });
  assert.equal(await hc.atShell('t7'), undefined);
});

test('closing ends the terminal and removes it; one hc no longer has counts as gone', async () => {
  const calls: string[][] = [];
  const closing = createHc('demo', async (args) => { calls.push(args); return '{}'; });
  assert.equal(await closing.closeTab('t7'), 'closed');
  assert.deepEqual(calls, [['kill', 't7'], ['rm', 't7']]);
  const refusing = (reason: string) => createHc('demo', async (args) => { if (args[0] === 'kill') throw new HerdrRefusal(reason, 'refused: ' + reason); return '{}'; });
  assert.equal(await refusing('pane_not_found').closeTab('t9'), 'gone');
  assert.equal(await refusing('finished').closeTab('t9'), 'closed', 'a terminal that ended by itself is still removed');
  await assert.rejects(refusing('usage').closeTab('t9'), /refused: usage/);
});

test('hc being absent reads as unavailable, and its refusals carry their kind', async () => {
  assert.equal(await createHc('demo', async () => { throw new Error('spawn hc ENOENT'); }).available(), false);
  const missing = hcRefusal({ stdout: '{"error":{"hint":"see hc ls --all","kind":"not_found","message":"no terminal \\"t9\\""}}', stderr: '' }, ['get', 't9']);
  assert.equal(missing?.reason, 'pane_not_found');
  assert.match(missing?.message ?? '', /hc get t9: no terminal "t9"/);
  assert.equal(hcRefusal({ stdout: '', stderr: '{"error":{"kind":"blocked","message":"it is blocked"}}' })?.reason, 'blocked');
  assert.equal(hcRefusal({ stdout: 'not json', stderr: '' }), undefined);
  await createHc('demo', async () => '{}').notify('title', 'body');
});

test('every live terminal is listed in herdr\'s pane shape, with its own status', async () => {
  const exec: HcExec = async (args) => {
    if (args[0] === 'ls') return JSON.stringify({ terminals: [{ address: 't1', state: 'live' }, { address: 't2', state: 'finished' }, { address: 't3', state: 'live' }] });
    if (args[1] === 't3') throw new HerdrRefusal('pane_not_found', 'gone meanwhile');
    return terminal({ address: 't1', status: { state: 'working', app: 'codex' }, labels: { 'operator.title': 'pr-7 op:review' } });
  };
  assert.deepEqual(await listHcPanes(exec), [{ paneId: 't1', tabId: 't1', cwd: '/repo', foregroundCwd: '/repo', agent: 'codex', status: 'working', title: 'pr-7 op:review' }]);
  assert.equal(await listHcPanes(async () => { throw new Error('spawn hc ENOENT'); }), undefined);
});

test('without a space named after the workspace, its terminals share a space of their own, the same on every start', () => {
  const own = appSpace({ spaces: [{ id: 'spX', name: 'other' }] }, 'demo', 'demo');
  assert.match(own, /^sp[0-9a-f]{32}$/);
  assert.equal(appSpace(undefined, 'demo', 'demo'), own, 'an App layout Core could not give leads to the same space');
  assert.notEqual(appSpace(undefined, 'demo', 'slot-a'), own);
  assert.notEqual(appSpace(undefined, 'other', 'demo'), own);
});

test('what a blocked agent asks is read from its own status report', async () => {
  let answer = terminal({ status: { state: 'blocked', kind: 'permission', msg: 'trust this folder', app: 'claude-code' } });
  const hc = createHc('demo', async () => answer, async () => undefined);
  assert.equal(await hc.agentStatus('t7'), 'blocked');
  assert.equal(await hc.agentDetail?.('t7'), 'permission: trust this folder');
  answer = terminal({ status: { state: 'working' } });
  assert.equal(await hc.agentDetail?.('t7'), undefined);
});
