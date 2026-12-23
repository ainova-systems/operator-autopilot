// Tests for the Operator and Tasks buttons in Herdr Desktop, on stand-ins for Herdr's stock files.
// "sample-*" names stand for another mod: its folder, its copy of the tab row, its line and its layout,
// all unknown content this package must keep byte for byte.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ANCHOR, buttonsStatus, COPY_LAYOUT, editLayout, insertLines, MARK, ownHead, placeButtons, removeLines, TABS_MOD, takeLines, unplaceButtons, windowState } from './herdr-buttons.ts';
import { fakeHerdrApp } from '../herdr/testing/fake-herdr-app.mjs';
import { stockLayout, stockMain, stockTabs } from '../herdr/testing/stock-standin.mjs';

const format = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const main = format(JSON.parse(stockLayout));
const COPY = 'layouts/' + COPY_LAYOUT + '.json';
const TABS = 'mods/' + TABS_MOD + '/main.js';

function profile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'operator buttons-'));
  // Windows can hold a file of the stand-in a moment after it exits; retry rather than fail the test.
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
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
const find = (text: string, id: string) => nodes(JSON.parse(text)).find(n => n.id === id);

// Another mod that follows the same rules: one marked line of its own right before Herdr's Files button.
const SAMPLE = '        // sample-tool line\n        .when(true, el => el)\n';
const sampleInsert = (text: string) => { const at = text.lastIndexOf('\n', text.indexOf(ANCHOR)) + 1; return text.slice(0, at) + SAMPLE + text.slice(at); };
const sampleRemove = (text: string) => text.replace(SAMPLE, '');
/** The other mod's own copy of the tab row and a layout of its own that uses it, shown in the window. */
function sampleCopy(p: ReturnType<typeof profile>) {
  for (const [name, text] of Object.entries(stockTabs)) p.put('mods/sample-tabs/' + name, name === 'main.js' ? sampleInsert(text.replace('mod: "sheet-tabs"', 'mod: "sample-tabs"')) : text);
  const layout = JSON.parse(main);
  find(format(layout), 'tabs');
  for (const n of nodes(layout)) if (n.content?.mod === 'sheet-tabs') n.content = { mod: 'sample-tabs' };
  p.put('layouts/sample-desk.json', format({ ...layout, title: 'Sample desk' }));
  p.put('shared.json', '{"layout":"sample-desk"}');
}

test('the lines go right before the Files button and come out byte for byte', () => {
  const added = insertLines(stockMain);
  assert.ok(added.ok);
  if (!added.ok) return;
  assert.ok(added.text.indexOf(MARK) < added.text.indexOf(ANCHOR));
  assert.equal(added.text.slice(added.text.indexOf(added.lines) + added.lines.length).trimStart().startsWith(ANCHOR), true);
  assert.ok(added.text.startsWith(added.head) && added.head === ownHead());
  assert.equal(takeLines(added.text, added.lines, added.head), stockMain);
  assert.equal(removeLines(added.text, added.lines), added.head + stockMain);
  // Operator before Tasks, both under the row's own room check, neither tied to Files or Changes.
  assert.ok(added.lines.indexOf('"Operator"') < added.lines.indexOf('"Tasks"'));
  const [, take, ...buttons] = added.lines.split('\n').slice(0, -1);
  assert.match(take!, /^\s+\.map\(el => \{ if \(!this\.operatorWaits && !checking\(\)\)/);
  for (const line of buttons) assert.match(line, /^\s+\.when\(panelIcons && tabRoom >= 110 \+ \(panelLabels \? panelWidths \+ \d+ : iconWidths \+ \d+\), /);
  // The count: accent badge after the label only with room for it, a dot as icons, nothing at 0.
  assert.match(buttons[0]!, /waits > 0 && panelLabels && roomy, el => el\.child\(h_flex\(\)[^]*\.bg\(t\.accent\)\.text_color\(t\.accent_foreground\)/);
  assert.match(buttons[0]!, /waits > 0 && !panelLabels, el => el\.relative\(\)\.child\(div\(\)\.absolute\(\)\.top\(5\)\.right\(5\)\.size\(6\)/);
  assert.doesNotMatch(added.lines, /enabled|workspace\.panels|files|changes/);
  // Windows line endings stay Windows line endings.
  const crlf = stockMain.replaceAll('\n', '\r\n');
  const added2 = insertLines(crlf);
  assert.ok(added2.ok && !added2.text.replaceAll('\r\n', '').includes('\n'));
});

test('a tab row without the Files button line exactly once is left alone', () => {
  for (const text of [stockMain.replace(ANCHOR, '.when(true'), stockMain.replace(ANCHOR, ANCHOR + ', x).when(panelIcons && enabled.includes("files")'), 'export default 1;\n']) {
    const added = insertLines(text);
    assert.equal(added.ok, false);
  }
});

test('install on main makes the own copy, its own tab row and the side panel node, and shows it', async t => {
  for (const mode of ['open', 'closed']) {
    const p = profile(t);
    p.mode(mode);
    const sharedBefore = p.read('shared.json');
    const placed = p.place();
    assert.equal(placed.state, 'placed', placed.manual);
    assert.equal(p.active(), COPY_LAYOUT);
    const copy = p.read(COPY)!;
    assert.equal(find(copy, 'tabs')!.content!.mod, TABS_MOD);
    assert.deepEqual(find(copy, 'panel-body')!.children!.map(c => c.id), ['files', 'changes', 'operator-panel']);
    const row = p.read(TABS)!;
    assert.ok(row.includes(MARK) && row.includes('mod: "' + TABS_MOD + '", kind: "popup"') && !row.includes('mod: "sheet-tabs"'));
    assert.equal(p.read('mods/' + TABS_MOD + '/sidebar.js'), stockTabs['sidebar.js']);
    // Herdr's own files are untouched, and so is the panels setting.
    assert.equal(p.read('mods/sheet-tabs/main.js'), stockMain);
    assert.equal(p.read('layouts/main.json'), main);
    // The stand-in window rewrites shared state itself when open; closed, only the shown layout changes.
    if (mode === 'closed') assert.deepEqual({ ...JSON.parse(p.read('shared.json')!), layout: undefined }, { ...JSON.parse(sharedBefore!), layout: undefined });
    assert.deepEqual(buttonsStatus(p.home), { placed: true, copy: true, shown: true, stale: false });
    assert.equal(p.place().state, 'unchanged');
    const removed = p.unplace();
    assert.equal(removed.state, 'removed');
    assert.match(removed.message, /removed Operator and Tasks and the "Herdr \+ Operator" layout/);
    assert.equal(p.active(), 'main');
    for (const name of [COPY, TABS, '.operator-herdr-layout.json']) assert.equal(p.read(name), undefined);
    assert.equal(existsSync(join(p.home, 'mods', TABS_MOD)), false);
    assert.equal(p.unplace().message, 'not placed');
  }
});

test('the panels setting is never read as an error and never changed', async t => {
  for (const panels of [[], ['files'], ['changes'], ['files', 'changes'], undefined]) {
    const p = profile(t);
    const shared = JSON.stringify({ layout: 'main', ...(panels ? { 'workspace.panels': panels } : {}) });
    p.put('shared.json', shared);
    assert.equal(p.place().state, 'placed');
    assert.deepEqual(JSON.parse(p.read('shared.json')!)['workspace.panels'], panels);
    p.unplace();
    assert.equal(p.read('shared.json'), shared);
  }
});

test('a layout of the person\'s own gets its tab row pointed at the copy, and is given back byte for byte', async t => {
  for (const mode of ['open', 'closed']) {
    const p = profile(t);
    p.mode(mode);
    const mine = format({ ...JSON.parse(main), title: 'Mine' });
    p.put('layouts/mine.json', mine);
    p.put('shared.json', '{"layout":"mine"}');
    const placed = p.place();
    assert.equal(placed.message, 'added Operator and Tasks to the tab row of the layout your window shows');
    assert.equal(find(p.read('layouts/mine.json')!, 'tabs')!.content!.mod, TABS_MOD);
    assert.equal(p.read(COPY), undefined);
    assert.match(buttonsStatus(p.home).copy ? 'copy' : 'own', /own/);
    const removed = p.unplace();
    assert.equal(removed.message, 'removed Operator and Tasks from the layout your window showed');
    assert.equal(p.read('layouts/mine.json'), mine);
    assert.equal(existsSync(join(p.home, 'mods', TABS_MOD)), false);
    assert.equal(p.active(), 'mine');
  }
});

test('a layout that already uses another mod\'s copy of the tab row gets only the lines, taken out in either order', async t => {
  for (const order of ['buttons out first', 'other mod out first']) {
    const p = profile(t);
    sampleCopy(p);
    const desk = p.read('layouts/sample-desk.json')!, row = p.read('mods/sample-tabs/main.js')!;
    assert.equal(p.place().state, 'placed');
    const withBoth = p.read('mods/sample-tabs/main.js')!;
    assert.ok(withBoth.includes(MARK) && withBoth.includes(SAMPLE));
    assert.equal(p.read(TABS), undefined, 'no tab row copy of its own is needed');
    assert.equal(find(p.read('layouts/sample-desk.json')!, 'tabs')!.content!.mod, 'sample-tabs');
    if (order === 'buttons out first') {
      p.unplace();
      assert.equal(p.read('mods/sample-tabs/main.js'), row);
      assert.equal(p.read('layouts/sample-desk.json'), desk);
    } else {
      p.put('mods/sample-tabs/main.js', sampleRemove(withBoth));
      p.unplace();
      assert.equal(p.read('mods/sample-tabs/main.js'), sampleRemove(row));
      assert.equal(p.read('layouts/sample-desk.json'), desk);
    }
    assert.equal(p.read('.operator-herdr-layout.json'), undefined);
  }
});

test('another mod\'s line in the own tab row copy: uninstall keeps the copy working, and a later one cleans up', async t => {
  for (const order of ['buttons out first', 'other mod out first']) {
    const p = profile(t);
    p.mode('open');
    p.place();
    p.put(TABS, sampleInsert(p.read(TABS)!));
    if (order === 'other mod out first') {
      p.put(TABS, sampleRemove(p.read(TABS)!));
      assert.equal(p.unplace().state, 'removed');
      assert.equal(p.read(COPY), undefined);
      continue;
    }
    const removed = p.unplace();
    assert.match(removed.message, /stays because it holds or serves something that is not this package's/);
    // The window keeps a working tab row: the layout still names the copy, which still has the other line.
    const row = p.read(TABS)!;
    assert.ok(row.includes(SAMPLE) && !row.includes(MARK));
    assert.equal(find(p.read(COPY)!, 'tabs')!.content!.mod, TABS_MOD);
    assert.equal(find(p.read(COPY)!, 'operator-panel'), undefined);
    assert.equal(p.active(), COPY_LAYOUT);
    // A new install reuses both; then the other line goes and uninstall removes everything.
    assert.equal(p.place().state, 'placed');
    assert.ok(p.read(TABS)!.includes(MARK));
    p.unplace();
    p.put(TABS, sampleRemove(p.read(TABS)!));
    assert.equal(p.unplace().state, 'removed');
    for (const name of [COPY, TABS, '.operator-herdr-layout.json']) assert.equal(p.read(name), undefined);
    assert.equal(p.active(), 'main');
  }
});

test('a tab row Herdr changed since install: status says so, update brings an untouched copy up to it', async t => {
  const p = profile(t);
  p.place();
  const changed = stockMain.replace('const t = theme();', 'const t = theme(); // new in this Herdr');
  p.put('mods/sheet-tabs/main.js', changed);
  assert.equal(buttonsStatus(p.home).stale, true);
  const updated = p.place();
  assert.match(updated.notes.join(), /brought the Operator tab row copy up to the installed Herdr/);
  assert.ok(p.read(TABS)!.includes('new in this Herdr') && p.read(TABS)!.includes(MARK));
  assert.equal(buttonsStatus(p.home).stale, false);
  // With another mod's line in the copy it is not rewritten, and status keeps saying it is older.
  p.put(TABS, sampleInsert(p.read(TABS)!));
  p.put('mods/sheet-tabs/main.js', changed + '// newer\n');
  const kept = p.place();
  assert.match(kept.notes.join(), /holds changes that are not this package's/);
  assert.ok(p.read(TABS)!.includes(SAMPLE));
  assert.equal(buttonsStatus(p.home).stale, true);
});

test('a tab row without the anchor, a shipped layout or an unknown window change nothing and give the manual step', async t => {
  const p = profile(t);
  p.put('mods/sheet-tabs/main.js', 'export default 1;\n');
  const before = p.read('shared.json');
  const result = p.place();
  assert.equal(result.state, 'manual');
  assert.match(result.manual!, /Nothing in the layout was changed/);
  assert.equal(p.read(COPY), undefined);
  assert.equal(existsSync(join(p.home, 'mods', TABS_MOD)), false);
  assert.equal(p.read('shared.json'), before);
  const q = profile(t);
  q.put('shared.json', '{"layout":"terminals"}');
  assert.equal(q.place().state, 'manual');
  const w = profile(t);
  w.mode('unknown');
  assert.equal(windowState(w.home, w.herdrApp), 'unknown');
  const r = w.place();
  assert.equal(r.state, 'manual');
  assert.ok(w.read(COPY), 'placed in the copy, the window is only asked to show it');
  assert.equal(w.active(), 'main');
});

test('messages name only the own copy, never a layout or mod the package did not make', async t => {
  const p = profile(t);
  sampleCopy(p);
  const results = [p.place(), p.place(), p.unplace(), p.unplace()];
  for (const result of results) assert.doesNotMatch(JSON.stringify(result), /sample/i);
});

test('the side panel node is refused when the layout has none to add it to', () => {
  const layout = JSON.parse(main);
  for (const n of nodes(layout)) if (n.children) n.children = n.children.filter(c => c.id !== 'panel');
  const edited = editLayout(format(layout));
  assert.equal(edited.ok, false);
});

/** What the released version with the buttons at the start of the tab row left in a profile. */
function leftBlock(p: ReturnType<typeof profile>, mode: 'copy' | 'mine') {
  const wrap = (text: string) => {
    const root = JSON.parse(text);
    for (const n of nodes(root)) {
      const at = (n.children ?? []).findIndex(c => c.content?.mod === 'sheet-tabs');
      if (at < 0) continue;
      const row = n.children![at]!;
      n.children![at] = { id: 'operator-tab-row', type: 'row', size: row.size, resizable: false, children: [
        { id: 'operator-buttons', type: 'block', size: { px: 190 }, window_drag: true, content: { mod: 'operator-buttons' } }, { ...row, size: { weight: 1 } }] } as Node;
    }
    return format(root);
  };
  if (mode === 'copy') {
    const { id, type, title: _t, cloned_from: _c, ...rest } = JSON.parse(main);
    const base = format({ id, type, title: 'Herdr + Operator', cloned_from: { name: 'main', version: '0.1.21' }, ...rest });
    p.put(COPY, wrap(base));
    p.put('.operator-herdr-layout.json', JSON.stringify({ schema: 1, layout: COPY_LAYOUT, copy: true, base: sha(base), show: 'done' }));
    p.put('shared.json', JSON.stringify({ layout: COPY_LAYOUT }));
    return base;
  }
  const mine = format({ ...JSON.parse(main), title: 'Mine' });
  p.put('layouts/mine.json', wrap(mine));
  p.put('.operator-herdr-layout.json', JSON.stringify({ schema: 1, layout: 'mine', copy: false, show: 'done' }));
  p.put('shared.json', JSON.stringify({ layout: 'mine' }));
  return mine;
}

test('install and uninstall move the buttons of the released version out of the start of the tab row', async t => {
  for (const mode of ['copy', 'mine'] as const) {
    for (const action of ['install', 'uninstall']) {
      const p = profile(t);
      p.mode('open');
      const base = leftBlock(p, mode);
      const result = action === 'install' ? p.place() : p.unplace();
      assert.match(result.notes.join(), /took the buttons of an earlier version out of the start of the tab row/);
      const layout = mode === 'copy' ? COPY : 'layouts/mine.json';
      if (action === 'install') {
        assert.equal(result.state, 'placed', result.manual);
        const text = p.read(layout)!;
        assert.doesNotMatch(text, /operator-buttons|operator-tab-row/);
        assert.equal(find(text, 'tabs')!.content!.mod, TABS_MOD);
        p.unplace();
      }
      assert.equal(result.state === 'manual', false);
      if (mode === 'copy') assert.equal(p.read(COPY), undefined); else assert.equal(p.read('layouts/mine.json'), base);
      assert.equal(p.read('.operator-herdr-layout.json'), undefined);
    }
  }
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
  assert.doesNotMatch(p.read(COPY)!, /sample|herdr-extensions/);
  assert.ok(p.read('mods/sample-widget/main.js') !== undefined);
});

test('an earlier version\'s layout changed by hand is kept and reported', async t => {
  const p = profile(t);
  earlier(p, true);
  const placed = p.place();
  assert.match(placed.notes.join(), /kept the layout of an earlier version, it was changed by hand: layouts\/herdr-extensions\.json/);
  assert.match(p.read('layouts/herdr-extensions.json')!, /mine/);
});

test('uninstall also retires the layout of an earlier version, with the window open or closed', async t => {
  for (const mode of ['open', 'closed']) {
    const p = profile(t);
    earlier(p);
    p.mode(mode);
    const result = p.unplace();
    assert.match(result.notes.join(), /retired/);
    assert.equal(p.active(), 'main');
    assert.equal(p.read('layouts/herdr-extensions.json'), undefined);
  }
});

test('a window that cannot be switched back keeps everything on uninstall', async t => {
  const p = profile(t);
  p.mode('open');
  p.place();
  p.mode('stuck');
  const result = p.unplace();
  assert.equal(result.state, 'manual');
  assert.ok(p.read(COPY) && p.read(TABS)!.includes(MARK));
  p.mode('open');
  assert.equal(p.unplace().state, 'removed');
  assert.equal(p.active(), 'main');
});

test('parts taken out by hand are respected and the rest is placed again', async t => {
  const p = profile(t);
  p.place();
  const row = p.read(TABS)!;
  const marked = row.slice(row.lastIndexOf(MARK) - 8);
  p.put(TABS, row.replace(marked.slice(0, marked.indexOf(ANCHOR) - 8), ''));
  assert.equal(buttonsStatus(p.home).placed, false);
  assert.equal(p.place().state, 'placed');
  assert.equal(p.read(TABS)!.split(MARK).length, 3);
  assert.equal(p.unplace().state, 'removed');
  assert.equal(p.read(COPY), undefined);
});

test('Herdr\'s own tab row is never edited, even beside a copy in one layout', async t => {
  const p = profile(t);
  const layout = JSON.parse(main);
  const work = nodes(layout).find(n => n.id === 'work')!;
  work.children!.push({ id: 'tabs-2', type: 'block', content: { mod: TABS_MOD } });
  p.put('layouts/two.json', format(layout));
  p.put('shared.json', '{"layout":"two"}');
  assert.equal(p.place().state, 'manual');
  assert.equal(p.read('mods/sheet-tabs/main.js'), stockMain);
  assert.equal(p.read('.operator-herdr-layout.json'), undefined);
});

test('lines changed by hand in another mod\'s copy stay recorded until they are taken out', async t => {
  const p = profile(t);
  sampleCopy(p);
  p.place();
  const path = 'mods/sample-tabs/main.js';
  p.put(path, p.read(path)!.replace('accessibility_label("Tasks")', 'accessibility_label("Tasks" )'));
  const result = p.unplace();
  assert.equal(result.state, 'manual');
  assert.match(result.manual!, /Nothing was removed/);
  assert.ok(p.read('.operator-herdr-layout.json'));
  const text = p.read(path)!;
  const from = text.lastIndexOf('\n', text.lastIndexOf(MARK)) + 1, to = text.lastIndexOf('\n', text.indexOf(ANCHOR)) + 1;
  p.put(path, text.slice(0, from) + text.slice(to));
  assert.equal(p.unplace().state, 'removed');
  assert.equal(p.read('.operator-herdr-layout.json'), undefined);
});

test('a layout the person cloned from the copy keeps a working tab row after uninstall', async t => {
  const p = profile(t);
  p.mode('open');
  p.place();
  p.put('layouts/my-clone.json', p.read(COPY)!.replace('Herdr + Operator', 'My clone'));
  const result = p.unplace();
  assert.match(result.notes.join(), /stays because a layout this package did not change uses it/);
  assert.ok(existsSync(join(p.home, 'mods', TABS_MOD, 'main.js')));
  assert.ok(!p.read(TABS)!.includes(MARK));
  rmSync(join(p.home, 'layouts', 'my-clone.json'));
  assert.equal(p.unplace().state, 'removed');
  assert.equal(existsSync(join(p.home, 'mods', TABS_MOD)), false);
  assert.equal(p.read(COPY), undefined);
});

test('the panel state Herdr keeps for a layout this package deletes goes with it', async t => {
  const p = profile(t);
  p.mode('open');
  p.place();
  p.put('layouts/.state/operator-main.json', '{"panel":{"hidden":false}}');
  p.put('layouts/.state/main.json', '{"panel":{"hidden":true}}');
  assert.equal(p.unplace().state, 'removed');
  assert.equal(p.read('layouts/.state/operator-main.json'), undefined);
  assert.equal(p.read('layouts/.state/main.json'), '{"panel":{"hidden":true}}');
});

// The lines 0.26.2 inserted, kept literally: an update is tested against what that version wrote.
const released = (indent: string) => [
  MARK,
  '.when(panelIcons && tabRoom >= 110 + (panelLabels ? panelWidths + 161 : iconWidths + 64), el => el.child(panelButton("operator-panel", "Operator", "mods/workspace-chrome/server.svg")))',
  '.when(panelIcons && tabRoom >= 110 + (panelLabels ? panelWidths + 161 : iconWidths + 64), el => el.child(h_flex().id("operator-tasks").h(28).px(9).gap(6).flex_none().items_center().rounded(7).accessibility_label("Tasks").when(!panelLabels, el => el.tooltip("Tasks")).text_size(12.5).text_color(t.muted).hover(s => s.bg(t.hover)).on_mouse_down("left", stop).on_click(() => run("mod.open", { name: "task-board" })).child(svg("mods/workspace-chrome/circle-check.svg").size(14)).when(panelLabels, el => el.child("Tasks"))))',
].map(line => indent + line + '\n').join('');

/** Turns a placement made now into the one 0.26.2 made: its lines, no head, no counting block, a panel node without a target. */
function asReleased(p: ReturnType<typeof profile>, codePath: string) {
  const receipt = JSON.parse(p.read('.operator-herdr-layout.json')!);
  const rec = receipt.lines ?? receipt.tabs;
  const lines: string = rec.text ?? rec.lines, head: string = rec.head;
  const old = released(/^[ \t]*/.exec(lines)![0]);
  p.put(codePath, p.read(codePath)!.replace(lines, old).replace(head, ''));
  if (receipt.lines) receipt.lines.text = old; else receipt.tabs.lines = old;
  delete rec.head;
  p.put('.operator-herdr-layout.json', JSON.stringify(receipt, null, 2) + '\n');
  const layoutFile = 'layouts/' + receipt.layout + '.json';
  const layout = JSON.parse(p.read(layoutFile)!);
  const strip = (node: Node) => {
    if (node.children) node.children = node.children.filter(child => child.id !== 'operator-waits');
    if (node.id === 'operator-panel') node.content = { mod: 'operator-panel' };
    node.children?.forEach(strip);
  };
  strip(layout);
  p.put(layoutFile, format(layout));
}

test('the counting block sits right after the tab row and both copies of the panel send to that row', async t => {
  const p = profile(t);
  p.place();
  const copy = JSON.parse(p.read(COPY)!);
  const work = nodes(copy).find(n => n.id === 'work')!;
  const at = work.children!.findIndex(n => n.id === 'tabs');
  assert.deepEqual(work.children![at + 1], { id: 'operator-waits', type: 'block', size: { px: 0 }, content: { mod: 'operator-panel', props: { background: true, badgeTarget: TABS_MOD } } });
  assert.deepEqual(find(p.read(COPY)!, 'operator-panel')!.content, { mod: 'operator-panel', props: { badgeTarget: TABS_MOD } });
  const q = profile(t);
  sampleCopy(q);
  q.place();
  const desk = q.read('layouts/sample-desk.json')!;
  assert.deepEqual((find(desk, 'operator-waits')!.content as { props: unknown }).props, { background: true, badgeTarget: 'sample-tabs' });
  assert.deepEqual((find(desk, 'operator-panel')!.content as { props: unknown }).props, { badgeTarget: 'sample-tabs' });
});

test('update brings the lines of 0.26.2 to the counting form in place, beside another mod\'s lines, and uninstall gives every byte back', async t => {
  for (const where of ['own copy', 'another mod\'s copy']) {
    for (const order of ['buttons out first', 'other mod out first']) {
      const p = profile(t);
      const codePath = where === 'own copy' ? TABS : 'mods/sample-tabs/main.js';
      const layoutPath = where === 'own copy' ? COPY : 'layouts/sample-desk.json';
      if (where !== 'own copy') sampleCopy(p);
      const row = p.read(codePath), desk = p.read(layoutPath);
      p.place();
      if (where === 'own copy') p.put(TABS, sampleInsert(p.read(TABS)!));
      // Another mod's line at the very start too, right where the head goes.
      p.put(codePath, '// sample-top\n' + p.read(codePath)!);
      const current = p.read(codePath)!, currentLayout = p.read(layoutPath)!;
      asReleased(p, codePath);
      assert.notEqual(p.read(codePath), current);
      const result = p.place();
      assert.ok(result.notes.includes('added the question count to the Operator button'), result.notes.join());
      // The same lines as a placement made now, where the earlier ones stood; the head goes at the start.
      assert.equal(p.read(codePath), ownHead() + current.replace(ownHead(), ''));
      assert.equal(p.read(layoutPath), currentLayout);
      assert.equal(p.place().state, 'unchanged');
      const others = (text: string) => text.replace(SAMPLE, '').replace('// sample-top\n', '');
      if (order === 'other mod out first') p.put(codePath, others(p.read(codePath)!));
      p.unplace();
      if (where === 'own copy') {
        if (order === 'other mod out first') assert.equal(p.read(TABS), undefined);
        else assert.equal(p.read(TABS)!.includes(MARK), false);
      } else {
        assert.equal(p.read(codePath), order === 'other mod out first' ? sampleRemove(row!) : '// sample-top\n' + row);
        assert.equal(p.read(layoutPath), desk);
      }
    }
  }
});

test('an Operator panel node the person placed by hand stays theirs: not changed, not recorded, kept on uninstall', async t => {
  const p = profile(t);
  const layout = JSON.parse(main);
  nodes(layout).find(n => n.id === 'panel-body')!.children!.push({ id: 'operator-panel', type: 'block', content: { mod: 'operator-panel' } });
  const mine = format({ ...layout, title: 'Mine' });
  p.put('layouts/mine.json', mine);
  p.put('shared.json', '{"layout":"mine"}');
  assert.equal(p.place().state, 'placed');
  assert.deepEqual(find(p.read('layouts/mine.json')!, 'operator-panel')!.content, { mod: 'operator-panel' });
  const receipt = JSON.parse(p.read('.operator-herdr-layout.json')!);
  assert.deepEqual(receipt.panels, []);
  assert.deepEqual(receipt.waits, ['mine']);
  p.unplace();
  assert.equal(p.read('layouts/mine.json'), mine);
});
