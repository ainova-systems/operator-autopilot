import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createHc, hcRefusal, hcStatus, listHcPanes, type HcExec } from './hc.ts';
import { HerdrRefusal } from './herdr.ts';

const terminal = (fields: Record<string, unknown>): string => JSON.stringify({ address: 't7', state: 'live', pid: 100, cwd: '/repo', labels: { 'operator.workspace': 'demo' }, foreground: { pid: 100, cwd: '/repo' }, status: null, ...fields });

test('the hc adapter starts a labelled shell terminal of its own and types the wrapper into it', async () => {
  const calls: string[][] = [];
  const exec: HcExec = async (args) => {
    calls.push(args);
    if (args[0] === 'run') return JSON.stringify({ address: 't7', state: 'live' });
    if (args[0] === 'get') return terminal({});
    return '{}';
  };
  const hc = createHc('demo', exec);
  assert.equal(await hc.findWorkspace('demo'), 'demo', 'a workspace is a label, so every name exists');
  assert.deepEqual(await hc.createTab('demo', '/repo', 'pr-7 op:review'), { tabId: 't7', paneId: 't7', workspaceId: 'demo' });
  assert.deepEqual(calls[0], ['run', '--bg', '--no-parent', '--no-notify', '--outlive-parent', '--cwd', '/repo',
    '--label', 'operator.project=demo', '--label', 'operator.workspace=demo', '--label', 'operator.title=pr-7 op:review', '--label', 'where=demo / pr-7 op:review']);
  await hc.runInPane('t7', "node cli.ts job-exec '/runs/a 1'");
  assert.deepEqual(calls[1], ['send', 't7', "node cli.ts job-exec '/runs/a 1'"]);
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
