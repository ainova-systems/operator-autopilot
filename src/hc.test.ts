import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { APP_LAYOUT_DOC, appSpace, createHc, defaultHcDocReader, defaultHcDocs, hcRefusal, hcStatus, listHcPanes, nameAppSpace, nameAppTab, nameAppTabOnce, type HcDocs, type HcExec } from './hc.ts';
import { createLogger } from './log.ts';
import { HerdrRefusal } from './herdr.ts';
import { createTerminal } from './terminal.ts';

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

test('a job\'s terminal carries its project id, workflow and subject, a root session its project id, beside the labels it always had', async () => {
  const calls: string[][] = [];
  const exec: HcExec = async (args) => { calls.push(args); return args[0] === 'run' ? JSON.stringify({ address: 't7', state: 'live' }) : '{}'; };
  const hc = createHc('demo', exec, async () => undefined);
  const labelsOf = (args: string[] | undefined): string[] => (args ?? []).filter((_, index, all) => all[index - 1] === '--label');
  await hc.createTab('demo', '/repo', 'item-1 op:work', { projectId: 'p0123456789abcdef', workflow: 'tasks', subject: 'item-1' });
  assert.deepEqual(labelsOf(calls[0]).slice(2), ['operator.project=demo', 'operator.workspace=demo', 'operator.title=item-1 op:work', 'where=demo / item-1 op:work', 'operator.projectId=p0123456789abcdef', 'operator.workflow=tasks', 'operator.subject=item-1']);
  await hc.createWorkspace?.('/repo', 'demo', { projectId: 'p0123456789abcdef' });
  assert.deepEqual(labelsOf(calls[1]).slice(2), ['operator.project=demo', 'operator.workspace=demo', 'operator.title=demo', 'where=demo / demo', 'operator.projectId=p0123456789abcdef']);
  await hc.createTab('demo', '/repo', 'discover', { projectId: 'p0123456789abcdef', workflow: 'tasks', subject: '' });
  assert.ok(!labelsOf(calls[2]).some((label) => label.startsWith('operator.subject=')), 'an empty subject is left out');
  await hc.setTags?.('t7', { subject: 'item-2' });
  assert.deepEqual(calls.at(-1), ['label', 't7', 'operator.subject=item-2']);
});

test('a terminal reads in herdr\'s words: its own status, unknown when it reports none, error as blocked unless asked for it', async () => {
  assert.equal(hcStatus({ address: 't1', status: null }), 'unknown');
  assert.equal(hcStatus({ address: 't1', status: { state: 'working' } }), 'working');
  assert.equal(hcStatus({ address: 't1', status: { state: 'done' } }), 'done');
  assert.equal(hcStatus({ address: 't1', status: { state: 'blocked' } }), 'blocked');
  assert.equal(hcStatus({ address: 't1', status: { state: 'error' } }), 'blocked');
  assert.equal(hcStatus({ address: 't1', status: { state: 'error' } }, { error: true }), 'error');
  assert.equal(hcStatus({ address: 't1', status: { state: 'blocked' } }, { error: true }), 'blocked', 'a dialog stays blocked');
  let answer = terminal({ status: { state: 'idle', app: 'claude-code' } });
  const hc = createHc('demo', async () => answer);
  assert.equal(await hc.agentStatus('t7'), 'idle');
  answer = terminal({ status: { state: 'error', app: 'claude-code', msg: 'API Error' } });
  assert.equal(await hc.agentStatus('t7'), 'blocked', 'an erroring terminal is never closed or reused');
  assert.equal(await hc.agentStatus('t7', { error: true }), 'error');
  answer = terminal({ status: { state: 'idle', app: 'claude-code' } });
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
  // For a caller to whom a missing terminal means a closed one, a read that fails is no answer.
  assert.deepEqual((await listHcPanes(exec, { complete: true }))?.map((pane) => pane.paneId), ['t1']);
  const flaky: HcExec = async (args) => { if (args[1] === 't3') throw new Error('timed out'); return exec(args); };
  assert.equal((await listHcPanes(flaky))?.length, 1);
  assert.equal(await createHc('demo', flaky).listPanes?.(), undefined);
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

/** A Core document store with versions, writing only at the version read, as Core's doc.set does. */
function fakeDocs(initial: unknown): HcDocs & { value: unknown; version: number; writes: number; beforeSet?: (() => void) | undefined } {
  const store = {
    value: structuredClone(initial) as unknown,
    version: 7,
    writes: 0,
    beforeSet: undefined as (() => void) | undefined,
    async get(name: string) { return name === APP_LAYOUT_DOC ? { value: structuredClone(store.value), version: store.version } : undefined; },
    async set(name: string, value: unknown, version: number) {
      store.beforeSet?.();
      if (name !== APP_LAYOUT_DOC || version !== store.version) return 'conflict' as const;
      store.value = structuredClone(value);
      store.version += 1;
      store.writes += 1;
      return 'ok' as const;
    },
  };
  return store;
}

/** The App's layout as Core holds it: a person's space and tab next to the tab the runtime's terminal stands in. */
function layout(runtimeTab: { id: string; name: string } | undefined): { spaces: unknown[] } {
  return {
    spaces: [
      { id: 'spMine', name: 'notes', folder: '/home/demo', tabs: [{ id: 'tbPerson', name: 'scratch', root: { type: 'row', id: 'r1', children: [{ type: 'block', id: 'adopt:p:t2', content: { terminal: 't2' } }] } }] },
      { id: 'spDemo', name: 'demo', folder: '/work/demo', tabs: [
        { id: 'tbOther', name: '', root: { type: 'row', id: 'r2', children: [{ type: 'block', id: 'adopt:p:t3', content: { terminal: 't3' } }] } },
        ...(runtimeTab ? [{ ...runtimeTab, root: { type: 'row', id: 'r3', children: [{ type: 'block', id: 'adopt:p:t7', content: { terminal: 't7' } }] } }] : []),
      ] },
    ],
  };
}

/** An hc whose `run` answers t7 and whose `get` shows the labels it was given; `tab` is the App tab id it chose. */
function namingHc(docs: HcDocs, options: { windowMs?: number; retryMs?: number; project?: string } = {}): { hc: ReturnType<typeof createHc>; lines: string[]; tab: () => string } {
  let labels: Record<string, string> = {};
  const exec: HcExec = async (args) => {
    if (args[0] === 'run') {
      labels = Object.fromEntries(args.filter((_, index, all) => all[index - 1] === '--label').map((label) => [label.slice(0, label.indexOf('=')), label.slice(label.indexOf('=') + 1)]));
      if (options.project) labels['operator.project'] = options.project;
      return JSON.stringify({ address: 't7', state: 'live' });
    }
    if (args[0] === 'get') return terminal({ labels });
    if (args[0] === 'label') { for (const label of args.slice(2)) labels[label.slice(0, label.indexOf('='))] = label.slice(label.indexOf('=') + 1); }
    return '{}';
  };
  const lines: string[] = [];
  const log = createLogger({ write: (line) => { lines.push(line); } });
  const hc = createHc('demo', exec, async () => undefined, { docs, log, windowMs: options.windowMs ?? 5_000, retryMs: options.retryMs ?? 20 });
  return { hc, lines, tab: () => labels['herdr.tab'] ?? '' };
}

async function until(done: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const tabsOf = (value: unknown): { id: string; name: string }[] => ((value as { spaces: { tabs: { id: string; name: string }[] }[] }).spaces).flatMap((space) => space.tabs);

test('the App tab of a terminal the runtime opened is named after its title, and nothing else in the layout changes', async () => {
  const docs = fakeDocs(layout(undefined));
  const { hc, lines, tab } = namingHc(docs);
  await hc.createTab('demo', '/work/demo', 'item-1 op:plan');
  // The App adopts the terminal into the tab its label names, with no name.
  docs.value = layout({ id: tab(), name: '' });
  const before = structuredClone(docs.value) as { spaces: unknown[] };
  await until(() => tabsOf(docs.value).some((entry) => entry.id === tab() && entry.name === 'item-1 op:plan'));
  const expected = structuredClone(before) as { spaces: { tabs: { id: string; name: string }[] }[] };
  const target = expected.spaces[1]?.tabs.find((entry) => entry.id === tab());
  if (target) target.name = 'item-1 op:plan';
  assert.equal(JSON.stringify(docs.value), JSON.stringify(expected), 'every other byte of the layout is as it was');
  assert.equal(docs.writes, 1);
  assert.equal(lines.filter((line) => line.includes('named the Herdr App tab')).length, 1);
  assert.match(lines.join('\n'), /INFO  named the Herdr App tab of a terminal terminal=t7 tab=tb[0-9a-f]{32} title="item-1 op:plan"/);
  // A new title replaces the name the runtime gave; the other tabs keep theirs.
  await hc.setTitle('t7', 'item-1 op:fix');
  await until(() => tabsOf(docs.value).some((entry) => entry.name === 'item-1 op:fix'));
  assert.deepEqual(tabsOf(docs.value).map((entry) => entry.name), ['scratch', '', 'item-1 op:fix']);
});

test('a layout someone wrote between the read and the write is read again and the name written on the new version', async () => {
  const docs = fakeDocs(layout(undefined));
  const { hc, tab } = namingHc(docs);
  let raced = 0;
  docs.beforeSet = () => {
    // The App writes its own change first, twice: each write of the runtime meets a newer version.
    if (raced >= 2) return;
    raced += 1;
    const value = docs.value as { spaces: { name: string }[] };
    if (value.spaces[0]) value.spaces[0].name = `notes ${raced}`;
    docs.version += 1;
  };
  docs.value = layout({ id: 'pending', name: '' });
  await hc.createTab('demo', '/work/demo', 'item-1 op:plan');
  (docs.value as { spaces: { tabs: { id: string }[] }[] }).spaces[1]!.tabs[1]!.id = tab();
  await until(() => tabsOf(docs.value).some((entry) => entry.name === 'item-1 op:plan'));
  assert.equal(raced, 2);
  assert.equal((docs.value as { spaces: { name: string }[] }).spaces[0]?.name, 'notes 2', 'the App\'s own change is kept');
});

test('a tab the App has not adopted yet is named once it appears, and given up on with one line after the window', async () => {
  const docs = fakeDocs(layout(undefined));
  const { hc, tab } = namingHc(docs, { retryMs: 20 });
  await hc.createTab('demo', '/work/demo', 'item-1 op:plan');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(docs.writes, 0, 'nothing is written while the tab is not there');
  docs.value = layout({ id: tab(), name: '' });
  await until(() => docs.writes === 1);
  assert.equal(tabsOf(docs.value).find((entry) => entry.id === tab())?.name, 'item-1 op:plan');

  const never = fakeDocs(layout(undefined));
  const late = namingHc(never, { windowMs: 80, retryMs: 20 });
  await late.hc.createTab('demo', '/work/demo', 'item-2 op:plan');
  await until(() => late.lines.some((line) => line.includes('gave up naming')));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(late.lines.filter((line) => line.includes('gave up naming')).length, 1);
  assert.match(late.lines.join('\n'), /INFO  gave up naming the Herdr App tab of a terminal; it keeps the App's own name .*why="Herdr App has not shown the terminal as a tab"/);
  assert.equal(never.writes, 0);
});

test('a name a person gave the tab is never replaced, nor a tab the runtime did not label', async () => {
  const docs = fakeDocs(layout(undefined));
  const { hc, lines, tab } = namingHc(docs);
  docs.value = layout({ id: 'pending', name: '' });
  await hc.createTab('demo', '/work/demo', 'item-1 op:plan');
  (docs.value as { spaces: { tabs: { id: string; name: string }[] }[] }).spaces[1]!.tabs[1] = { ...(docs.value as { spaces: { tabs: { id: string; name: string }[] }[] }).spaces[1]!.tabs[1]!, id: tab(), name: 'my review' };
  await until(() => lines.some((line) => line.includes('a person named')));
  await hc.setTitle('t7', 'item-1 op:fix');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(docs.writes, 0);
  assert.deepEqual(tabsOf(docs.value).map((entry) => entry.name), ['scratch', '', 'my review']);

  // A terminal another project's runtime labelled is retitled, but its tab is not this runtime's to name.
  const foreign = fakeDocs(layout(undefined));
  const other = namingHc(foreign, { project: 'other' });
  await other.hc.createTab('demo', '/work/demo', 'item-1 op:plan');
  foreign.value = layout({ id: 'unrelated', name: '' });
  await other.hc.setTitle('t7', 'item-1 op:fix');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(foreign.writes, 0);
});

test('a space the runtime made is named after the workspace with its tab, and a space a person named keeps its name', async () => {
  const ours = appSpace(undefined, 'demo', 'demo');
  // The App creates the runtime's space for its first terminal, named after that terminal's folder.
  const withSpace = (name: string, tabId: string): { spaces: unknown[] } => ({
    spaces: [
      { id: 'spMine', name: 'notes', tabs: [{ id: 'tbPerson', name: 'scratch' }] },
      { id: ours, name, tabs: [{ id: tabId, name: '' }] },
    ],
  });
  const docs = fakeDocs({ spaces: [{ id: 'spMine', name: 'notes', tabs: [{ id: 'tbPerson', name: 'scratch' }] }] });
  const { hc, lines, tab } = namingHc(docs);
  await hc.createTab('demo', '/work/demo_checkout', 'operator: root');
  docs.value = withSpace('demo_checkout', tab());
  await until(() => tabsOf(docs.value).some((entry) => entry.name === 'operator: root'));
  const spaces = (docs.value as { spaces: { id: string; name: string }[] }).spaces;
  assert.deepEqual(spaces.map((space) => space.name), ['notes', 'demo'], 'the runtime\'s space carries the workspace name; the person\'s keeps its own');
  assert.equal(docs.writes, 1, 'the tab and its space are named in one write');
  assert.equal(lines.filter((line) => line.includes('named the Herdr App tab')).length, 1);

  // A name a person gave the runtime's space is left as it is.
  const renamed = fakeDocs({ spaces: [{ id: 'spMine', name: 'notes', tabs: [{ id: 'tbPerson', name: 'scratch' }] }] });
  const second = namingHc(renamed);
  await second.hc.createTab('demo', '/work/demo_checkout', 'operator: root');
  renamed.value = withSpace('my project', second.tab());
  await until(() => tabsOf(renamed.value).some((entry) => entry.name === 'operator: root'));
  assert.deepEqual((renamed.value as { spaces: { name: string }[] }).spaces.map((space) => space.name), ['notes', 'my project']);
});

test('nameAppSpace names an unnamed space or one named after a folder, and answers why any other keeps its name', () => {
  const value = { spaces: [{ id: 'spA', name: 'repo_dir', tabs: [] }, { id: 'spB', name: '', tabs: [] }] };
  const folders = new Set(['repo_dir']);
  const named = nameAppSpace(value, 'spA', 'demo', folders);
  assert.ok(typeof named === 'object');
  assert.deepEqual((named.layout as typeof value).spaces.map((space) => space.name), ['demo', '']);
  assert.deepEqual(value.spaces.map((space) => space.name), ['repo_dir', ''], 'the layout read is not changed in place');
  assert.ok(typeof nameAppSpace(value, 'spB', 'demo', folders) === 'object');
  assert.equal(nameAppSpace({ spaces: [{ id: 'spA', name: 'demo' }] }, 'spA', 'demo', folders), 'named');
  assert.equal(nameAppSpace({ spaces: [{ id: 'spA', name: 'my project' }] }, 'spA', 'demo', folders), 'person');
  assert.equal(nameAppSpace(value, 'spMissing', 'demo', folders), 'absent');
  assert.equal(nameAppSpace(undefined, 'spA', 'demo', folders), 'absent');
});

test('nameAppTab answers why a tab keeps its name and changes only that tab\'s name', () => {
  const value = layout({ id: 'tbRun', name: '' });
  const named = nameAppTab(value, 'tbRun', 'item-1 op:plan', new Set());
  assert.ok(typeof named === 'object');
  assert.deepEqual(tabsOf(named.layout).map((entry) => entry.name), ['scratch', '', 'item-1 op:plan']);
  assert.deepEqual(tabsOf(value).map((entry) => entry.name), ['scratch', '', ''], 'the layout read is not changed in place');
  assert.equal(nameAppTab(value, 'tbMissing', 'x', new Set()), 'absent');
  assert.equal(nameAppTab(undefined, 'tbRun', 'x', new Set()), 'absent');
  assert.equal(nameAppTab(layout({ id: 'tbRun', name: 'item-1 op:plan' }), 'tbRun', 'item-1 op:plan', new Set()), 'named');
  assert.equal(nameAppTab(layout({ id: 'tbRun', name: 'mine' }), 'tbRun', 'item-1 op:fix', new Set()), 'person');
  assert.ok(typeof nameAppTab(layout({ id: 'tbRun', name: 'item-1 op:plan' }), 'tbRun', 'item-1 op:fix', new Set(['item-1 op:plan'])) === 'object');
});

test('one naming try gives up after a few lost races and says so, and reports a Core that does not answer', async () => {
  const docs = fakeDocs(layout({ id: 'tbRun', name: '' }));
  docs.beforeSet = () => { docs.version += 1; };
  assert.equal(await nameAppTabOnce(docs, 'tbRun', 'item-1 op:plan', new Set()), 'conflict');
  const silent: HcDocs = { get: async () => undefined, set: async () => 'failure' };
  assert.equal(await nameAppTabOnce(silent, 'tbRun', 'item-1 op:plan', new Set()), 'failure');
});

test('an attempt queued while another is in flight leaves one retry chain per terminal', async () => {
  const docs = fakeDocs(layout(undefined));
  const reads: number[] = [];
  // Each read takes a moment, as a real `hc connect` does, so the second attempt is queued while the first is in flight.
  const counted: HcDocs = { get: async (name) => { reads.push(Date.now()); await new Promise((resolve) => setTimeout(resolve, 20)); return docs.get(name); }, set: (name, value, version) => docs.set(name, value, version) };
  const retryMs = 80;
  const { hc } = namingHc(counted, { retryMs, windowMs: 5_000 });
  // As the daemon does for every run: open the tab, then title it, back to back.
  const tab = await hc.createTab('demo', '/work/demo', 'item-1 op:plan');
  await hc.setTitle(tab.paneId, 'item-1 op:plan');
  await new Promise((resolve) => setTimeout(resolve, retryMs * 6));
  await hc.closeTab(tab.tabId);
  const gaps = reads.slice(2).map((at, index) => at - (reads[index + 1] ?? at));
  assert.ok(reads.length >= 4, 'the tab not yet adopted is tried again');
  assert.ok(gaps.every((gap) => gap >= retryMs / 2), `one try per retry interval, not two chains polling side by side: gaps ${gaps.join(',')}`);
});

/** A fake `hc` on PATH answering what the runtime calls - run, get, label, kill, and doc.get / doc.set over `hc connect` - from a store in its folder. */
async function withFakeHc<T>(store: { docs: Record<string, { value: unknown; version: number }>; adopt?: boolean }, body: (read: () => Promise<{ docs: Record<string, { value: unknown; version: number }>; calls: string[] }>) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'operator-hc-'));
  const path = process.env['PATH'];
  try {
    await writeFile(join(dir, 'store.json'), JSON.stringify({ calls: [], terminals: {}, ...store }));
    await writeFile(join(dir, 'hc'), FAKE_HC, { mode: 0o755 });
    process.env['PATH'] = `${dir}${delimiter}${path ?? ''}`;
    return await body(async () => JSON.parse(await readFile(join(dir, 'store.json'), 'utf8')) as { docs: Record<string, { value: unknown; version: number }>; calls: string[] });
  } finally {
    process.env['PATH'] = path;
    await rm(dir, { recursive: true, force: true });
  }
}

test('Core documents are read and written over hc connect, compare-and-set, and a stale version reads as a conflict', async () => {
  await withFakeHc({ docs: { [APP_LAYOUT_DOC]: { value: { spaces: [] }, version: 4 } } }, async (read) => {
    assert.deepEqual(await defaultHcDocs.get(APP_LAYOUT_DOC), { value: { spaces: [] }, version: 4 });
    assert.deepEqual(await defaultHcDocReader(APP_LAYOUT_DOC), { spaces: [] });
    assert.equal(await defaultHcDocs.get('missing'), undefined);
    assert.equal(await defaultHcDocs.set(APP_LAYOUT_DOC, { spaces: [{ id: 'sp1' }] }, 4), 'ok');
    assert.equal(await defaultHcDocs.set(APP_LAYOUT_DOC, { spaces: [] }, 4), 'conflict', 'someone wrote since version 4');
    const stored = await read();
    assert.deepEqual(stored.docs[APP_LAYOUT_DOC], { value: { spaces: [{ id: 'sp1' }] }, version: 5 });
    assert.equal(stored.calls.filter((call) => call === 'connect').length, 5, 'one hc connect per call');
  });
  await withFakeHc({ docs: {} }, async () => {
    process.env['PATH'] = '';
    assert.equal(await defaultHcDocs.get(APP_LAYOUT_DOC), undefined, 'no hc at all: nothing read');
    assert.equal(await defaultHcDocs.set(APP_LAYOUT_DOC, {}, 1), 'failure');
  });
});

test('the terminal a manifest names hc opens through the real hc calls and names its App tab', async () => {
  const person = { id: 'tbPerson', name: 'my notes' };
  await withFakeHc({ adopt: true, docs: { [APP_LAYOUT_DOC]: { value: { spaces: [{ id: 'spDemo', name: 'demo', tabs: [person] }] }, version: 1 } } }, async (read) => {
    const lines: string[] = [];
    const hc = createTerminal('hc', 'demo', createLogger({ write: (line) => { lines.push(line); } }));
    const tab = await hc.createTab('demo', '/work/demo', 'item-1 op:plan');
    await hc.setTitle(tab.paneId, 'item-1 op:plan');
    await until(() => lines.some((line) => line.includes('named the Herdr App tab')), 10_000);
    const stored = await read();
    const tabs = tabsOf(stored.docs[APP_LAYOUT_DOC]?.value);
    assert.deepEqual(tabs.map((each) => each.name), ['my notes', 'item-1 op:plan'], 'the new tab carries the run, the person\'s tab keeps its name');
    assert.ok(stored.calls.some((call) => call.startsWith('run --bg ') && call.includes('--label herdr.space=spDemo')), 'placed in the space named after the workspace');
    assert.equal(await hc.closeTab(tab.tabId), 'closed');
  });
});

/** The fake `hc` itself: a node script that keeps its terminals and documents in store.json beside it. */
const FAKE_HC = String.raw`#!/usr/bin/env node
// A stand-in for Herdr Core's hc: terminals and documents in store.json next to this file.
// The runtime calls it concurrently (the tab namer's hc connect beside get, label and kill), so a
// write lands whole through a rename and every read-modify-write holds a lock: no call reads a
// half-written store or overwrites what another call wrote meanwhile.
const fs = require('node:fs');
const path = require('node:path');
const file = path.join(__dirname, 'store.json');
const lock = file + '.lock';
const load = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const save = (store) => {
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(store));
  fs.renameSync(temp, file);
};
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const update = (change) => {
  for (let tries = 0; ; tries += 1) {
    try { fs.mkdirSync(lock); break; } catch (error) { if (error.code !== 'EEXIST' || tries >= 2000) throw error; pause(5); }
  }
  try {
    const store = load();
    const answer = change(store);
    save(store);
    return answer;
  } finally {
    fs.rmdirSync(lock);
  }
};
const args = process.argv.slice(2).filter((arg) => arg !== '--json');
update((store) => { store.calls.push(args.join(' ')); });
if (args[0] === 'connect') {
  let input = '';
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    // Core greets a connection before it answers; the client reads past what is not its reply.
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'hello', params: {} }) + '\n');
    for (const line of input.split('\n').filter(Boolean)) {
      const request = JSON.parse(line);
      const reply = update((current) => {
        const doc = current.docs[request.params.name];
        if (request.method === 'doc.get') return doc ? { result: { name: request.params.name, value: doc.value, version: doc.version } } : { error: { code: -32004, message: 'no such document', data: { kind: 'not_found' } } };
        if (request.method === 'doc.set' && request.params.version !== (doc ? doc.version : 0)) return { error: { code: -32009, message: 'version conflict', data: { kind: 'conflict' } } };
        if (request.method === 'doc.set') {
          current.docs[request.params.name] = { value: request.params.value, version: (doc ? doc.version : 0) + 1 };
          return { result: { version: current.docs[request.params.name].version } };
        }
        return { error: { code: -32601, message: 'method not found' } };
      });
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...reply }) + '\n');
    }
  });
} else if (args[0] === 'run') {
  const labels = {};
  args.forEach((arg, index) => { if (args[index - 1] === '--label') labels[arg.slice(0, arg.indexOf('='))] = arg.slice(arg.indexOf('=') + 1); });
  update((store) => {
    store.terminals.t7 = labels;
    // The App adopts the terminal into the tab its labels name, with no name of its own.
    const layout = store.docs['herdr-app'];
    if (store.adopt && layout) {
      let space = layout.value.spaces.find((each) => each.id === labels['herdr.space']);
      if (!space) { space = { id: labels['herdr.space'], name: 'demo', tabs: [] }; layout.value.spaces.push(space); }
      space.tabs.push({ id: labels['herdr.tab'], name: '' });
      layout.version += 1;
    }
  });
  process.stdout.write(JSON.stringify({ address: 't7', state: 'live' }) + '\n');
} else if (args[0] === 'get') {
  process.stdout.write(JSON.stringify({ address: args[1], state: 'live', labels: load().terminals[args[1]] ?? {} }) + '\n');
} else if (args[0] === 'label') {
  update((store) => { for (const label of args.slice(2)) store.terminals[args[1]][label.slice(0, label.indexOf('='))] = label.slice(label.indexOf('=') + 1); });
  process.stdout.write('{}\n');
} else {
  process.stdout.write('{}\n');
}
`;
