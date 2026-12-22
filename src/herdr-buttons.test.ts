// Tests for the Operator and Tasks buttons in Herdr Desktop, on stand-ins for Herdr's stock files.
// "sample-*" names stand for another mod's block and folder: unknown content this package must keep.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { addButtons, buttonsStatus, COPY_LAYOUT, placeButtons, removeButtons, unplaceButtons, windowState } from './herdr-buttons.ts';
import { fakeHerdrApp } from '../herdr/testing/fake-herdr-app.mjs';
import { stockLayout, stockTabs } from '../herdr/testing/stock-standin.mjs';

const format = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const main = format(JSON.parse(stockLayout));

function profile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'operator buttons-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'profile');
  // A stand-in for herdr-app. The file "mode" says what it answers: open, closed, stuck
  // (open, but a switch has no effect) or anything else (an answer that cannot be read).
  const herdrApp = fakeHerdrApp(dir, `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const home = process.env.HERDR_APP_HOME, args = process.argv.slice(2);
const mode = readFileSync(join(home, '..', 'mode'), 'utf8').trim();
if (args[0] === '--version') console.log('herdr-app 0.1.21');
else if (args[0] === 'status') {
  if (mode === 'open' || mode === 'stuck') console.log('{}');
  else if (mode === 'closed') { console.error('herdr-app: no Herdr window at x: Connection refused'); process.exitCode = 2; }
  else { console.error('connect EACCES'); process.exitCode = 1; }
} else if (args[0] === 'do') {
  appendFileSync(join(home, '..', 'calls'), args.join(' ') + '\\n');
  if (mode === 'open') writeFileSync(join(home, 'shared.json'), JSON.stringify({ layout: args[3] }));
}
`);
  writeFileSync(join(dir, 'mode'), 'closed');
  const put = (name: string, text: string) => { mkdirSync(join(home, name, '..'), { recursive: true }); writeFileSync(join(home, name), text); };
  put('layouts/main.json', main);
  for (const [name, text] of Object.entries(stockTabs)) put('mods/sheet-tabs/' + name, text);
  put('shared.json', '{"layout":"main","other":1}');
  put('settings.json', JSON.stringify({ zoom: 1, layouts: { main: { pane_gaps: '8' } } }));
  // A mod in the profile this package did not install and nothing placed.
  put('mods/sample-widget/mod.json', '{}');
  put('mods/sample-widget/main.js', '');
  const read = (name: string) => existsSync(join(home, name)) ? readFileSync(join(home, name), 'utf8') : undefined;
  return {
    home, herdrApp, put, read,
    place: () => placeButtons(home, herdrApp),
    unplace: () => unplaceButtons(home, herdrApp),
    mode: (value: string) => writeFileSync(join(dir, 'mode'), value),
    calls: () => existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : '',
    active: () => JSON.parse(read('shared.json')!).layout,
  };
}

type Node = { id?: string; type?: string; size?: unknown; content?: { mod?: string }; children?: Node[] };
const nodes = (root: Node, out: Node[] = []) => { out.push(root); for (const child of root.children ?? []) nodes(child, out); return out; };

/** Adds or takes out another mod's block beside the tab row, wrapped in a row that is not this package's. */
function sampleAdd(text: string): string {
  const root = JSON.parse(text);
  const visit = (node: Node): void => {
    if (!Array.isArray(node.children)) return;
    node.children = node.children.map(child => child.content?.mod === 'sheet-tabs'
      ? { id: 'sample-row', type: 'row', ...(child.size ? { size: child.size } : {}), children: [{ ...child, size: { weight: 1 } }, { id: 'sample-node', type: 'block', size: { px: 80 }, content: { mod: 'sample-widget' } }] }
      : child);
    node.children.filter(child => child.id !== 'sample-row').forEach(visit);
  };
  visit(root);
  return format(root);
}
function sampleRemove(text: string): string {
  const root = JSON.parse(text);
  const visit = (node: Node): void => {
    if (!Array.isArray(node.children)) return;
    node.children = node.children.map(child => {
      if (child.id !== 'sample-row') return child;
      const inner: Node = { ...child.children![0]! };
      if (child.size === undefined) delete inner.size; else inner.size = child.size;
      return inner;
    });
    node.children.forEach(visit);
  };
  visit(root);
  return format(root);
}

test('adds the block before the tab row in a row of its own and takes it out byte for byte', () => {
  const added = addButtons(main);
  assert.equal(added.ok, true);
  if (!added.ok) return;
  const all = nodes(JSON.parse(added.text));
  const row = all.find(n => n.id === 'operator-tab-row')!;
  assert.deepEqual(row.size, { px: 46 });
  assert.deepEqual(row.children!.map(c => c.id), ['operator-buttons', 'tabs']);
  assert.equal(row.children![0]!.content!.mod, 'operator-buttons');
  assert.deepEqual(row.children![1]!.size, { weight: 1 });
  const removed = removeButtons(added.text);
  assert.ok(removed.ok && removed.found);
  if (removed.ok) assert.equal(removed.text, main);
  // A second add is refused rather than doubled.
  assert.equal(addButtons(added.text).ok, false);
});

test('leaves a layout alone when an edit could move anything else in it', () => {
  assert.match((addButtons(JSON.stringify(JSON.parse(main))) as { reason: string }).reason, /form Herdr writes/);
  assert.match((addButtons(format({ id: 'root', type: 'row', children: [] })) as { reason: string }).reason, /exactly one Herdr tab row/);
  assert.equal(addButtons('{').ok, false);
});

test('install on main makes its own copy, shows it, and uninstall returns to main with nothing left', async t => {
  const p = profile(t);
  const placed = p.place();
  assert.equal(placed.state, 'placed');
  assert.match(placed.message, /added Operator and Tasks/);
  assert.equal(p.active(), COPY_LAYOUT);
  assert.equal(JSON.parse(p.read('shared.json')!).other, 1);
  assert.deepEqual(JSON.parse(p.read('settings.json')!).layouts[COPY_LAYOUT], { pane_gaps: '8' });
  assert.equal(p.read('layouts/main.json'), main);
  assert.equal(p.place().state, 'unchanged');
  assert.deepEqual(buttonsStatus(p.home), { placed: true, copy: true, shown: true });
  const removed = p.unplace();
  assert.equal(removed.state, 'removed');
  assert.equal(p.active(), 'main');
  assert.equal(p.read('layouts/' + COPY_LAYOUT + '.json'), undefined);
  assert.equal(p.read('.operator-herdr-layout.json'), undefined);
  assert.equal(JSON.parse(p.read('settings.json')!).layouts[COPY_LAYOUT], undefined);
  assert.equal(p.unplace().state, 'unchanged');
});

test('a mod this package did not install gets no button and no mention', async t => {
  const p = profile(t);
  const placed = p.place();
  const text = p.read('layouts/' + COPY_LAYOUT + '.json')!;
  assert.doesNotMatch(text, /sample/);
  assert.doesNotMatch(JSON.stringify(placed), /sample/);
  assert.doesNotMatch(JSON.stringify(buttonsStatus(p.home)), /sample/);
  assert.ok(p.read('mods/sample-widget/main.js') !== undefined);
  p.unplace();
  assert.ok(p.read('mods/sample-widget/main.js') !== undefined);
});

test('on a personal layout only the own node is added and removed; every other node survives', async t => {
  const p = profile(t);
  const mine = sampleAdd(format({ ...JSON.parse(main), title: 'Mine' }));
  p.put('layouts/mine.json', mine);
  p.put('shared.json', '{"layout":"mine"}');
  assert.equal(p.place().state, 'placed');
  const withButtons = p.read('layouts/mine.json')!;
  assert.ok(nodes(JSON.parse(withButtons)).some(n => n.id === 'sample-node'));
  assert.equal(p.active(), 'mine');
  // An update run changes nothing.
  assert.equal(p.place().state, 'unchanged');
  assert.equal(p.read('layouts/mine.json'), withButtons);
  assert.equal(p.unplace().state, 'removed');
  assert.equal(p.read('layouts/mine.json'), mine);
  assert.equal(p.active(), 'mine');
});

for (const order of ['buttons first', 'other block first']) {
  test('beside another mod\'s block, ' + order + ', in both removal orders', async t => {
    for (const removeFirst of ['operator', 'other']) {
      const p = profile(t);
      p.mode('open');
      const sample = () => {
        // The other block goes into the shown layout; on main into a copy that is not this package's.
        const shown = p.active();
        if (shown === 'main') { p.put('layouts/sample-main.json', sampleAdd(main)); p.put('shared.json', '{"layout":"sample-main"}'); }
        else p.put('layouts/' + shown + '.json', sampleAdd(p.read('layouts/' + shown + '.json')!));
      };
      if (order === 'buttons first') { p.place(); sample(); } else { sample(); p.place(); }
      const shown = p.active();
      const both = nodes(JSON.parse(p.read('layouts/' + shown + '.json')!));
      assert.ok(both.some(n => n.id === 'sample-node') && both.some(n => n.id === 'operator-buttons'));
      const tabs = () => nodes(JSON.parse(p.read('layouts/' + shown + '.json')!)).filter(n => n.content?.mod === 'sheet-tabs');
      assert.equal(tabs().length, 1);
      if (removeFirst === 'operator') {
        assert.equal(p.unplace().state, 'removed');
        // A layout that holds another mod's block is never deleted.
        const left = p.read('layouts/' + shown + '.json')!;
        assert.ok(nodes(JSON.parse(left)).some(n => n.id === 'sample-node'));
        assert.ok(!nodes(JSON.parse(left)).some(n => n.id?.startsWith('operator-')));
        p.put('layouts/' + shown + '.json', sampleRemove(left));
      } else {
        p.put('layouts/' + shown + '.json', sampleRemove(p.read('layouts/' + shown + '.json')!));
        assert.equal(p.unplace().state, 'removed');
      }
      const final = p.read('layouts/' + shown + '.json');
      if (shown === COPY_LAYOUT && removeFirst === 'other') assert.equal(final, undefined);
      else {
        const stripped = JSON.parse(final!);
        assert.equal(nodes(stripped).filter(n => n.content?.mod === 'sheet-tabs').length, 1);
        assert.deepEqual(nodes(stripped).find(n => n.content?.mod === 'sheet-tabs')!.size, { px: 46 });
        assert.ok(!nodes(stripped).some(n => n.id?.startsWith('operator-') || n.id?.startsWith('sample-')));
      }
      assert.equal(p.read('layouts/main.json'), main);
    }
  });
}

test('a copy another mod\'s block was added to stays on uninstall, without the buttons', async t => {
  const p = profile(t);
  p.place();
  const path = 'layouts/' + COPY_LAYOUT + '.json';
  p.put(path, sampleAdd(p.read(path)!));
  assert.equal(p.unplace().state, 'removed');
  assert.ok(p.read(path)!.includes('sample-node'));
  assert.ok(!p.read(path)!.includes('operator-buttons'));
  assert.equal(p.active(), COPY_LAYOUT);
});

test('Herdr layouts without a tab row and layouts in another form get the manual step and no change', async t => {
  const p = profile(t);
  p.put('shared.json', '{"layout":"terminals"}');
  const shipped = p.place();
  assert.equal(shipped.state, 'manual');
  assert.match(shipped.manual!, /palette/);
  p.put('layouts/mine.json', JSON.stringify(JSON.parse(main)));
  p.put('shared.json', '{"layout":"mine"}');
  assert.equal(p.place().state, 'manual');
  assert.equal(p.read('layouts/mine.json'), JSON.stringify(JSON.parse(main)));
  assert.equal(p.read('.operator-herdr-layout.json'), undefined);
});

test('a window that cannot be asked keeps the files placed and a later run shows them', async t => {
  const p = profile(t);
  p.mode('unreadable');
  assert.equal(windowState(p.home, p.herdrApp), 'unknown');
  const first = p.place();
  assert.equal(first.state, 'manual');
  assert.equal(p.active(), 'main');
  assert.ok(p.read('layouts/' + COPY_LAYOUT + '.json'));
  p.mode('open');
  assert.equal(p.place().state, 'placed');
  assert.match(p.calls(), /do layout\.switch --name operator-main/);
  assert.equal(p.active(), COPY_LAYOUT);
  // A window that cannot be switched back keeps everything on uninstall.
  p.mode('stuck');
  assert.equal(p.unplace().state, 'manual');
  assert.ok(p.read('layouts/' + COPY_LAYOUT + '.json'));
});

test('a person who took the block out or chose another layout is respected', async t => {
  const p = profile(t);
  p.place();
  p.put('shared.json', '{"layout":"main"}');
  assert.match(p.place().message, /choose "Herdr \+ Operator"/);
  assert.equal(p.active(), 'main');
});

function earlier(p: ReturnType<typeof profile>, edited = false) {
  // What an earlier version left: its layout, tab row copy and receipt.
  const files: Record<string, string> = {
    'layouts/herdr-extensions.json': format({ id: 'root', type: 'row', title: 'old', children: [] }),
    'mods/herdr-extensions-tabs/main.js': 'export default 1;\n',
    'mods/herdr-extensions-tabs/mod.json': '{}\n',
  };
  for (const [name, text] of Object.entries(files)) p.put(name, text);
  p.put('mods/herdr-extensions-tabs/jsconfig.json', '');
  p.put('.herdr-extensions-layout.json', JSON.stringify({ schema: 1, files: Object.fromEntries(Object.entries(files).map(([n, t]) => [n, sha(t)])), show: 'done' }));
  p.put('shared.json', '{"layout":"herdr-extensions","other":1}');
  p.put('settings.json', JSON.stringify({ zoom: 1, layouts: { main: { pane_gaps: '8' }, 'herdr-extensions': { pane_gaps: '8' } } }));
  if (edited) p.put('layouts/herdr-extensions.json', files['layouts/herdr-extensions.json']!.replace('old', 'mine'));
}

test('install retires the layout of an earlier version and places only its own buttons', async t => {
  const p = profile(t);
  earlier(p);
  p.mode('open');
  const placed = p.place();
  assert.equal(placed.state, 'placed');
  assert.match(placed.notes.join(), /retired the layout of an earlier version/);
  for (const name of ['layouts/herdr-extensions.json', '.herdr-extensions-layout.json', 'mods/herdr-extensions-tabs/main.js']) assert.equal(p.read(name), undefined);
  assert.equal(existsSync(join(p.home, 'mods', 'herdr-extensions-tabs')), false);
  assert.equal(p.active(), COPY_LAYOUT);
  assert.doesNotMatch(p.read('layouts/' + COPY_LAYOUT + '.json')!, /sample|herdr-extensions/);
  assert.ok(p.read('mods/sample-widget/main.js') !== undefined);
  assert.equal(JSON.parse(p.read('settings.json')!).zoom, 1);
});

test('an earlier version\'s layout changed by hand is kept and reported', async t => {
  const p = profile(t);
  earlier(p, true);
  const placed = p.place();
  assert.match(placed.notes.join(), /kept the layout of an earlier version, it was changed by hand: layouts\/herdr-extensions\.json/);
  assert.match(p.read('layouts/herdr-extensions.json')!, /mine/);
  assert.ok(p.read('.herdr-extensions-layout.json'));
});

test('uninstall also retires the layout of an earlier version, with the window open or closed', async t => {
  for (const mode of ['open', 'closed']) {
    const p = profile(t);
    earlier(p);
    p.mode(mode);
    const result = p.unplace();
    assert.equal(result.state, 'unchanged');
    assert.match(result.notes.join(), /retired/);
    assert.equal(p.active(), 'main');
    assert.equal(p.read('layouts/herdr-extensions.json'), undefined);
  }
});

test('messages name only the own copy, never a layout the package did not make', async t => {
  const p = profile(t);
  p.put('layouts/sample-desk.json', format({ ...JSON.parse(main), title: 'Sample desk' }));
  p.put('shared.json', '{"layout":"sample-desk"}');
  const results = [p.place(), p.place(), p.unplace(), p.unplace()];
  assert.match(results[0]!.message, /the layout your window shows/);
  for (const result of results) assert.doesNotMatch(JSON.stringify(result), /sample/i);
});

test('the tab row is found under a column or beside another mod\'s block in a row, and comes back byte for byte', async t => {
  const row = (tabs: unknown) => ({ id: 'top', type: 'row', size: { px: 46 }, children: [tabs, { id: 'sample-block', type: 'block', size: { px: 120 }, content: { mod: 'sample-widget' } }] });
  const base = JSON.parse(main);
  const work = base.children.find((n: Node) => n.id === 'work');
  const tabs = work.children[0];
  const beside = format({ ...base, children: base.children.map((n: Node) => n.id !== 'work' ? n : { ...n, children: [row({ ...tabs, size: { weight: 1 } }), ...(n.children ?? []).slice(1)] }) });
  for (const [name, text] of [['column', main], ['row', beside]] as const) {
    const p = profile(t);
    p.put('layouts/desk.json', text);
    p.put('shared.json', '{"layout":"desk"}');
    assert.equal(p.place().state, 'placed', name);
    const placed = JSON.parse(p.read('layouts/desk.json')!);
    const wrapper = nodes(placed).find(n => n.id === 'operator-tab-row')!;
    assert.deepEqual(wrapper.children!.map(c => c.id), ['operator-buttons', 'tabs']);
    if (name === 'row') assert.deepEqual((nodes(placed).find(n => n.id === 'top')?.children ?? []).map(c => c.id), ['operator-tab-row', 'sample-block']);
    assert.equal(p.unplace().state, 'removed');
    assert.equal(p.read('layouts/desk.json'), text, name);
  }
});

test('an own copy kept for another mod\'s block stays recorded and goes on a later uninstall', async t => {
  const p = profile(t);
  p.mode('open');
  p.place();
  const path = 'layouts/' + COPY_LAYOUT + '.json';
  p.put(path, sampleAdd(p.read(path)!));
  const kept = p.unplace();
  assert.match(kept.message, /stays because it holds another mod's block/);
  assert.ok(p.read('.operator-herdr-layout.json'));
  assert.equal(buttonsStatus(p.home).placed, false);
  // Still something else in it: a repeat keeps it and says so.
  assert.match(p.unplace().message, /^the "Herdr \+ Operator" layout stays/);
  // Once it is gone, the next uninstall deletes the copy and shows main.
  p.put(path, sampleRemove(p.read(path)!));
  const gone = p.unplace();
  assert.equal(gone.state, 'removed');
  assert.equal(p.read(path), undefined);
  assert.equal(p.read('.operator-herdr-layout.json'), undefined);
  assert.equal(p.active(), 'main');
});

test('install puts the buttons back into a kept own copy instead of making another', async t => {
  const p = profile(t);
  p.mode('open');
  p.place();
  const path = 'layouts/' + COPY_LAYOUT + '.json';
  p.put(path, sampleAdd(p.read(path)!));
  p.unplace();
  p.put('shared.json', '{"layout":"main"}');
  const again = p.place();
  assert.equal(again.state, 'placed');
  assert.equal(p.active(), COPY_LAYOUT);
  const all = nodes(JSON.parse(p.read(path)!));
  assert.ok(all.some(n => n.id === 'operator-buttons') && all.some(n => n.id === 'sample-node'));
});

// Another mod's block put into the own row beside the tab row, as a tool editing the shown layout may do.
function intoOwnRow(text: string, add: boolean): string {
  const root = JSON.parse(text);
  const row = nodes(root).find(n => n.id === 'operator-tab-row')!;
  if (add) row.children!.push({ id: 'sample-block', type: 'block', size: { px: 80 }, content: { mod: 'sample-widget' } });
  else row.children = row.children!.filter(c => c.id !== 'sample-block');
  return format(root);
}

test('an own row kept for another mod\'s block is reused by the next install and goes once that block is gone', async t => {
  const p = profile(t);
  p.mode('open');
  p.place();
  const path = 'layouts/' + COPY_LAYOUT + '.json';
  p.put(path, intoOwnRow(p.read(path)!, true));
  assert.match(p.unplace().message, /stays because it holds another mod's block/);
  assert.deepEqual(nodes(JSON.parse(p.read(path)!)).find(n => n.id === 'operator-tab-row')!.children!.map(c => c.id), ['tabs', 'sample-block']);
  // The install after it does not trip over its own row: the block goes back in.
  p.put('shared.json', '{"layout":"main"}');
  assert.equal(p.place().state, 'placed');
  assert.deepEqual(nodes(JSON.parse(p.read(path)!)).find(n => n.id === 'operator-tab-row')!.children!.map(c => c.id), ['operator-buttons', 'tabs', 'sample-block']);
  assert.equal(p.unplace().state, 'removed');
  // The other block leaves; the next uninstall unwraps the row, deletes the copy and shows main.
  p.put(path, intoOwnRow(p.read(path)!, false));
  const gone = p.unplace();
  assert.equal(gone.state, 'removed');
  assert.equal(p.read(path), undefined);
  assert.equal(p.read('.operator-herdr-layout.json'), undefined);
  assert.equal(p.active(), 'main');
  assert.equal(p.unplace().state, 'unchanged');
});

test('a kept own copy stays recorded while the buttons sit in another layout, and is cleaned and reused later', async t => {
  const p = profile(t);
  p.mode('open');
  p.place();
  const path = 'layouts/' + COPY_LAYOUT + '.json';
  p.put(path, sampleAdd(p.read(path)!));
  p.unplace();
  // The person moves to a layout of their own and installs there.
  p.put('layouts/mine.json', format({ ...JSON.parse(main), title: 'Mine' }));
  p.put('shared.json', '{"layout":"mine"}');
  assert.equal(p.place().state, 'placed');
  const removed = p.unplace();
  assert.match(removed.message, /removed Operator and Tasks from the layout your window showed; the "Herdr \+ Operator" layout stays/);
  // Once the other block is gone, uninstall deletes the copy; install on main then makes a fresh one.
  p.put(path, sampleRemove(p.read(path)!));
  assert.equal(p.unplace().state, 'removed');
  assert.equal(p.read(path), undefined);
  p.put('shared.json', '{"layout":"main"}');
  assert.equal(p.place().state, 'placed');
  assert.equal(p.active(), COPY_LAYOUT);

  // The same with the copy still holding the other block: install on main puts the buttons back into it.
  p.put(path, sampleAdd(p.read(path)!));
  p.unplace();
  p.put('shared.json', '{"layout":"mine"}');
  p.place();
  p.put('shared.json', '{"layout":"main"}');
  // The buttons are in "mine": the run says where they are and makes no second copy.
  const back = p.place();
  assert.equal(back.state, 'unchanged');
  assert.match(back.message, /switch back to the layout they were added to/);
  assert.ok(p.read(path)!.includes('sample-node'));
  assert.match(p.unplace().message, /removed Operator and Tasks from the layout your window showed; the "Herdr \+ Operator" layout stays/);
});

test('an install that stops at a manual step keeps a kept own copy recorded', async t => {
  for (const shown of ['terminals', 'odd']) {
    const p = profile(t);
    p.mode('open');
    p.place();
    const path = 'layouts/' + COPY_LAYOUT + '.json';
    p.put(path, sampleAdd(p.read(path)!));
    p.unplace();
    if (shown === 'odd') p.put('layouts/odd.json', JSON.stringify(JSON.parse(main)));
    p.put('shared.json', JSON.stringify({ layout: shown }));
    assert.equal(p.place().state, 'manual');
    assert.ok(p.read('.operator-herdr-layout.json'), shown);
    // Back on main the copy is reused, and uninstall after the other block is gone deletes it.
    p.put('shared.json', '{"layout":"main"}');
    assert.equal(p.place().state, 'placed');
    p.put(path, sampleRemove(p.read(path)!));
    assert.equal(p.unplace().state, 'removed');
    assert.equal(p.read(path), undefined);
  }
});

test('a kept own copy stays recorded when the buttons left a personal layout and the next install stops at a manual step', async t => {
  const p = profile(t);
  p.mode('open');
  p.place();
  const path = 'layouts/' + COPY_LAYOUT + '.json';
  p.put(path, sampleAdd(p.read(path)!));
  p.unplace();
  p.put('layouts/mine.json', format({ ...JSON.parse(main), title: 'Mine' }));
  p.put('shared.json', '{"layout":"mine"}');
  assert.equal(p.place().state, 'placed');
  // The person takes the block out of their layout, then installs on a layout without a tab row.
  const mine = removeButtons(p.read('layouts/mine.json')!);
  assert.ok(mine.ok);
  if (mine.ok) p.put('layouts/mine.json', mine.text);
  p.put('shared.json', '{"layout":"terminals"}');
  assert.equal(p.place().state, 'manual');
  assert.match(p.read('.operator-herdr-layout.json')!, /"copy": true/);
  p.put('shared.json', '{"layout":"main"}');
  assert.equal(p.place().state, 'placed');
  assert.equal(p.active(), COPY_LAYOUT);
  p.put(path, sampleRemove(p.read(path)!));
  assert.equal(p.unplace().state, 'removed');
  assert.equal(p.read(path), undefined);
  assert.equal(p.read('.operator-herdr-layout.json'), undefined);
});

test('a manual uninstall step keeps the record, so the run after the hand edit still ends a kept own copy', async t => {
  const p = profile(t);
  p.mode('open');
  p.place();
  const path = 'layouts/' + COPY_LAYOUT + '.json';
  p.put(path, sampleAdd(p.read(path)!));
  p.unplace();
  p.put('layouts/mine.json', format({ ...JSON.parse(main), title: 'Mine' }));
  p.put('shared.json', '{"layout":"mine"}');
  p.place();
  // An editor rewrote the person's layout in another form.
  p.put('layouts/mine.json', JSON.stringify(JSON.parse(p.read('layouts/mine.json')!)));
  const first = p.unplace();
  assert.equal(first.state, 'manual');
  assert.doesNotMatch(first.manual!, /delete/);
  assert.ok(p.read('.operator-herdr-layout.json'));
  // The person takes the block out by hand, keeping their own form; the other block leaves the copy.
  const fixed = removeButtons(format(JSON.parse(p.read('layouts/mine.json')!)));
  assert.ok(fixed.ok);
  if (fixed.ok) p.put('layouts/mine.json', JSON.stringify(JSON.parse(fixed.text)));
  const mineAfter = p.read('layouts/mine.json');
  p.put(path, sampleRemove(p.read(path)!));
  assert.equal(p.unplace().state, 'removed');
  assert.equal(p.read(path), undefined);
  assert.equal(p.read('.operator-herdr-layout.json'), undefined);
  assert.equal(p.read('layouts/mine.json'), mineAfter);
});
