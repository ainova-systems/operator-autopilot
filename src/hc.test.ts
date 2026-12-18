import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { APP_LAYOUT_DOC, appSpace, createHc, hcRefusal, hcStatus, listHcPanes, nameAppTab, nameAppTabOnce, type HcDocs, type HcExec } from './hc.ts';
import { createLogger } from './log.ts';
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
