// Tests for the shared layout helper. The stock files here are small stand-ins written for
// these tests that carry only the anchors the helper edits; Herdr's own sources are not copied.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { composeLayout, detectExtensions, failLayoutWritesForTest, LAYOUT_HELPER_VERSION, layoutStatus, MANAGED_LAYOUT, MANAGED_TABS, syncLayout, windowState } from './herdr-layout.js';

const stockLayout = JSON.stringify({
  id: 'root', type: 'row', options: { pane_gaps: { kind: 'choice', default: 'off', choices: [] } },
  children: [
    { id: 'sidebar', type: 'column', children: [] },
    { id: 'work', type: 'column', children: [
      { id: 'tabs', type: 'block', content: { mod: 'sheet-tabs' } },
      { id: 'sheet', type: 'row', children: [
        { id: 'main', type: 'block', content: { tab: 'active' } },
        { id: 'panel', type: 'column', hidden: true, children: [
          { id: 'panel-body', type: 'stack', active: 'files', children: [
            { id: 'files', type: 'block', content: { mod: 'files' } },
            { id: 'changes', type: 'block', content: { mod: 'changes' } },
          ] },
        ] },
      ] },
    ] },
  ],
});
const stockMain = [
  'import { View, svg } from "gpui-kit";',
  'import { h_flex } from "gpui-base";',
  'import { run, shared, openOverlay } from "herdr";',
  'import { helper } from "./sidebar.js";',
  'export default class Tabs extends View {',
  '  render() {',
  '    const enabled = shared("workspace.panels") ?? ["files", "changes"];',
  '    const panelWidths = (enabled.includes("files") ? 64 : 0) + (enabled.includes("changes") ? 86 : 0);',
  '    const iconWidths = enabled.filter(panel => panel === "files" || panel === "changes").length * 32;',
  '    const more = () => openOverlay({ mod: "sheet-tabs", kind: "popup", width: 220 });',
  '    return h_flex()',
  '        .when(panelIcons && enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))',
  '        .when(panelIcons && enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")));',
  '  }',
  '}',
  '',
].join('\n');
const stockTabs = { 'main.js': stockMain, 'mod.json': '{ "place": "none", "title": "Sheet tabs" }', 'sidebar.js': 'export const helper = 1;\n' };

function profile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'herdr layout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'profile');
  // A stand-in for herdr-app. The file "mode" says what it answers: open, closed, stuck
  // (open, but a switch has no effect) or anything else (an answer the helper cannot read).
  writeFileSync(join(dir, 'herdr-app'), [
    '#!/bin/sh',
    'mode=$(cat "$HERDR_APP_HOME/../mode")',
    'case "$1" in',
    '  --version) echo "herdr-app 0.1.21" ;;',
    '  status) case "$mode" in',
    '      open|stuck) echo "{}" ;;',
    '      closed) echo "herdr-app: no Herdr window at $HERDR_APP_HOME/herdr-app.sock: Connection refused" >&2; exit 2 ;;',
    '      *) echo "connect EACCES" >&2; exit 1 ;;',
    '    esac ;;',
    '  do) echo "$*" >> "$HERDR_APP_HOME/../calls"',
    '    if [ "$mode" = open ]; then printf \'{"layout":"%s"}\' "$4" > "$HERDR_APP_HOME/shared.json"; fi ;;',
    'esac',
  ].join('\n') + '\n', { mode: 0o755 });
  writeFileSync(join(dir, 'mode'), 'closed');
  const put = (name, text) => { mkdirSync(join(home, name, '..'), { recursive: true }); writeFileSync(join(home, name), text); };
  put('layouts/main.json', stockLayout);
  for (const [name, text] of Object.entries(stockTabs)) put('mods/sheet-tabs/' + name, text);
  put('shared.json', '{"layout":"main","other":1}');
  put('settings.json', JSON.stringify({ zoom: 1, layouts: { main: { pane_gaps: '8' } } }));
  const mod = id => { put('mods/' + id + '/mod.json', '{}'); put('mods/' + id + '/main.js', ''); };
  const unmod = id => rmSync(join(home, 'mods', id), { recursive: true });
  const read = name => existsSync(join(home, name)) ? readFileSync(join(home, name), 'utf8') : undefined;
  // No Desktop runs in these tests: a missing program, and no window socket.
  const sync = (options = {}) => syncLayout({ home, herdrApp: join(dir, 'herdr-app'), ...options });
  const mode = value => writeFileSync(join(dir, 'mode'), value);
  const calls = () => existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : '';
  return { home, put, mod, unmod, read, sync, mode, calls, active: () => JSON.parse(read('shared.json')).layout };
}

function nodes(root, out = []) {
  out.push(root);
  for (const child of root.children ?? []) nodes(child, out);
  return out;
}

test('composes Operator and Tasks after Changes and Code before Files from the stock files', () => {
  const both = composeLayout({ stockLayout, stockTabs, extensions: ['operator', 'code'], appVersion: '0.1.21' });
  assert.equal(both.ok, true);
  const layout = JSON.parse(both.layout);
  assert.deepEqual(layout.cloned_from, { name: 'main', version: '0.1.21' });
  const all = nodes(layout);
  assert.equal(all.find(n => n.id === 'tabs').content.mod, MANAGED_TABS);
  assert.deepEqual(all.find(n => n.id === 'panel-body').children.map(c => c.id), ['files', 'changes', 'operator-panel']);
  assert.equal(all.find(n => n.id === 'operator-panel').content.mod, 'operator-panel');
  const main = both.tabs['main.js'];
  const at = text => main.indexOf(text);
  assert.ok(at('extensionButtons("before-files"') < at('panelButton("files"'));
  assert.ok(at('panelButton("changes"') < at('extensionButtons("after-changes"'));
  assert.match(main, /"id":"code".*"open":"herdr-code","context":\{"props":\{"settings":true\},"width":390\}/);
  assert.match(main, /on_mouse_down\("right"[^]*openOverlay\(\{ mod: b\.open, kind: "dialog", width: b\.context\.width, props: b\.context\.props \}\)/);
  assert.match(main, /"id":"tasks".*"open":"task-board"/);
  assert.match(main, /EXTENSION_PANELS = \["operator-panel"\]/);
  assert.match(main, new RegExp('mod: "' + MANAGED_TABS + '", kind: "popup"'));
  assert.equal(both.tabs['sidebar.js'], stockTabs['sidebar.js']);

  const code = composeLayout({ stockLayout, stockTabs, extensions: ['code'] });
  assert.deepEqual(nodes(JSON.parse(code.layout)).find(n => n.id === 'panel-body').children.map(c => c.id), ['files', 'changes']);
  assert.doesNotMatch(code.tabs['main.js'], /task-board/);
});

test('refuses to compose when the stock tab row or layout changed shape', () => {
  const tabs = { ...stockTabs, 'main.js': stockMain.replace('"Changes"', '"Diff"') };
  assert.match(composeLayout({ stockLayout, stockTabs: tabs, extensions: ['operator'] }).reason, /changed shape/);
  const twice = { ...stockTabs, 'main.js': stockMain + '\nexport default class Tabs extends View {' };
  assert.equal(composeLayout({ stockLayout, stockTabs: twice, extensions: ['operator'] }).ok, false);
  const noPanel = stockLayout.replace('"panel-body"', '"panel-other"');
  assert.match(composeLayout({ stockLayout: noPanel, stockTabs, extensions: ['operator'] }).reason, /side panel/);
  assert.equal(composeLayout({ stockLayout: '{', stockTabs, extensions: ['operator'] }).ok, false);
  assert.equal(composeLayout({ stockLayout, stockTabs, extensions: [] }).ok, false);
});

for (const order of [['operator', 'code'], ['code', 'operator']]) {
  test('installs and removes in the order ' + order.join(' then ') + ', from main and back', async t => {
    const p = profile(t);
    const mods = { operator: ['operator-panel', 'task-board'], code: ['herdr-code'] };
    assert.equal((await p.sync()).state, 'unchanged');
    for (const id of mods[order[0]]) p.mod(id);
    assert.equal((await p.sync()).state, 'placed');
    assert.equal(p.active(), MANAGED_LAYOUT);
    assert.equal(JSON.parse(p.read('shared.json')).other, 1);
    assert.deepEqual(JSON.parse(p.read('settings.json')).layouts[MANAGED_LAYOUT], { pane_gaps: '8' });
    assert.equal((await p.sync()).state, 'unchanged');
    for (const id of mods[order[1]]) p.mod(id);
    assert.equal((await p.sync()).state, 'updated');
    const main = p.read('mods/' + MANAGED_TABS + '/main.js');
    assert.match(main, /herdr-code/);
    assert.match(main, /task-board/);
    assert.deepEqual(layoutStatus(p.home).extensions, ['code', 'operator']);
    // Desktop's editor files in the managed folder are not ownership conflicts.
    p.put('mods/' + MANAGED_TABS + '/jsconfig.json', '{}');
    for (const id of mods[order[0]]) p.unmod(id);
    assert.equal((await p.sync()).state, 'updated');
    assert.deepEqual(layoutStatus(p.home).extensions, [order[1]]);
    for (const id of mods[order[1]]) p.unmod(id);
    assert.equal((await p.sync()).state, 'removed');
    assert.equal(p.active(), 'main');
    assert.equal(p.read('layouts/' + MANAGED_LAYOUT + '.json'), undefined);
    assert.equal(existsSync(join(p.home, 'mods', MANAGED_TABS)), false);
    assert.equal(p.read('.herdr-extensions-layout.json'), undefined);
    assert.equal(p.read('layouts/main.json'), stockLayout);
    assert.equal(p.read('mods/sheet-tabs/main.js'), stockMain);
    assert.equal((await p.sync()).state, 'unchanged');
  });
}

test('a person on their own layout gets the manual step and no change', async t => {
  const p = profile(t);
  p.put('shared.json', '{"layout":"mine"}');
  p.mod('operator-panel'); p.mod('task-board');
  const result = await p.sync();
  assert.equal(result.state, 'manual');
  assert.match(result.manual, /"mine"/);
  assert.equal(p.read('layouts/' + MANAGED_LAYOUT + '.json'), undefined);
  assert.equal(p.active(), 'mine');
});

test('a placed layout is refreshed but not shown when the person switched away', async t => {
  const p = profile(t);
  p.mod('operator-panel'); p.mod('task-board');
  await p.sync();
  p.put('shared.json', '{"layout":"mine"}');
  p.mod('herdr-code');
  const result = await p.sync();
  assert.equal(result.state, 'updated');
  assert.match(result.message, /choose/);
  assert.equal(p.active(), 'mine');
});

test('hand edits and unowned files stop the change and keep the files', async t => {
  const p = profile(t);
  p.mod('operator-panel'); p.mod('task-board');
  await p.sync();
  const path = 'layouts/' + MANAGED_LAYOUT + '.json';
  p.put(path, p.read(path).replace('Herdr + extensions', 'Mine'));
  p.mod('herdr-code');
  const result = await p.sync();
  assert.equal(result.state, 'manual');
  assert.match(p.read(path), /Mine/);
  assert.deepEqual(layoutStatus(p.home).modified, [path]);

  const q = profile(t);
  q.put(path, '{}');
  q.mod('operator-panel'); q.mod('task-board');
  assert.equal((await q.sync()).state, 'manual');
  assert.equal(q.read(path), '{}');
  assert.equal(q.active(), 'main');
});

test('a stock tab row of another shape is reported, not patched', async t => {
  const p = profile(t);
  p.put('mods/sheet-tabs/main.js', 'export default class Tabs extends View {}');
  p.mod('operator-panel'); p.mod('task-board');
  const result = await p.sync();
  assert.equal(result.state, 'manual');
  assert.match(result.manual, /not supported/);
  assert.equal(p.read('layouts/' + MANAGED_LAYOUT + '.json'), undefined);
});

test('detects an extension only when all of its mods are present', t => {
  const p = profile(t);
  p.mod('operator-panel');
  assert.deepEqual(detectExtensions(p.home), []);
  p.mod('task-board'); p.mod('herdr-code');
  assert.deepEqual(detectExtensions(p.home), ['code', 'operator']);
});

test('a window answer the helper cannot read never writes shared state, and a later run shows the layout', async t => {
  const p = profile(t);
  p.mod('operator-panel'); p.mod('task-board');
  // As on Windows when the socket cannot be probed: herdr-app gives an unexpected answer.
  p.mode('unreadable');
  assert.equal(windowState(p.home, join(p.home, '..', 'herdr-app')), 'unknown');
  assert.equal(windowState(p.home, join(p.home, 'missing-herdr-app')), 'unknown');
  const first = await p.sync();
  assert.equal(first.state, 'manual');
  assert.equal(p.read('shared.json'), '{"layout":"main","other":1}');
  assert.ok(p.read('layouts/' + MANAGED_LAYOUT + '.json'));
  // The retry shows it through the open window, without writing shared state itself.
  p.mode('open');
  const second = await p.sync();
  assert.equal(second.state, 'updated');
  assert.match(p.calls(), /do layout\.switch --name herdr-extensions/);
  assert.equal(p.active(), MANAGED_LAYOUT);
  assert.equal((await p.sync()).state, 'unchanged');
});

test('a window that does not switch is reported, retried, and a layout the person chose is kept', async t => {
  const p = profile(t);
  p.mod('operator-panel'); p.mod('task-board');
  p.mode('stuck');
  assert.equal((await p.sync()).state, 'manual');
  assert.equal(p.active(), 'main');
  assert.equal((await p.sync()).state, 'manual');
  p.put('shared.json', '{"layout":"mine"}');
  assert.equal((await p.sync()).state, 'unchanged');
  p.put('shared.json', '{"layout":"main"}');
  p.mode('open');
  assert.equal((await p.sync()).state, 'unchanged');
  assert.equal(p.active(), 'main');
});

test('removal leaves out the extension before its mods go and switches back through the window', async t => {
  const p = profile(t);
  p.mode('open');
  for (const id of ['operator-panel', 'task-board', 'herdr-code']) p.mod(id);
  assert.equal((await p.sync()).state, 'placed');
  assert.equal((await p.sync({ exclude: ['operator'] })).state, 'updated');
  assert.doesNotMatch(p.read('mods/' + MANAGED_TABS + '/main.js'), /task-board/);
  p.unmod('operator-panel'); p.unmod('task-board');
  assert.equal((await p.sync()).state, 'unchanged');
  assert.equal((await p.sync({ exclude: ['code'] })).state, 'removed');
  assert.equal(p.active(), 'main');
  assert.equal(p.read('layouts/' + MANAGED_LAYOUT + '.json'), undefined);
  // Removing the last extension while the window cannot be asked changes nothing.
  p.unmod('herdr-code');
  p.mod('task-board'); p.mod('operator-panel');
  p.mode('open');
  await p.sync();
  p.mode('unreadable');
  p.unmod('operator-panel');
  const stuck = await p.sync();
  assert.equal(stuck.state, 'manual');
  assert.ok(p.read('layouts/' + MANAGED_LAYOUT + '.json'));
});

test('a failure while writing rolls back the files and the receipt together', async t => {
  const p = profile(t);
  p.mod('operator-panel'); p.mod('task-board');
  failLayoutWritesForTest(() => { throw new Error('disk full'); });
  try { await assert.rejects(p.sync(), /disk full/); } finally { failLayoutWritesForTest(undefined); }
  assert.equal(p.read('layouts/' + MANAGED_LAYOUT + '.json'), undefined);
  assert.equal(p.read('.herdr-extensions-layout.json'), undefined);
  assert.equal(existsSync(join(p.home, 'mods', MANAGED_TABS, 'main.js')), false);
  assert.equal(p.active(), 'main');
  assert.equal((await p.sync()).state, 'placed');

  p.mod('herdr-code');
  const before = p.read('mods/' + MANAGED_TABS + '/main.js');
  const receipt = p.read('.herdr-extensions-layout.json');
  failLayoutWritesForTest(() => { throw new Error('disk full'); });
  try { await assert.rejects(p.sync(), /disk full/); } finally { failLayoutWritesForTest(undefined); }
  assert.equal(p.read('mods/' + MANAGED_TABS + '/main.js'), before);
  assert.equal(p.read('.herdr-extensions-layout.json'), receipt);
  assert.equal((await p.sync()).state, 'updated');
});

test('an older helper never rewrites files a newer helper wrote', async t => {
  const p = profile(t);
  p.mod('operator-panel'); p.mod('task-board');
  await p.sync();
  const path = '.herdr-extensions-layout.json';
  p.put(path, p.read(path).replace('"helper": ' + LAYOUT_HELPER_VERSION, '"helper": ' + (LAYOUT_HELPER_VERSION + 1)));
  const layout = p.read('layouts/' + MANAGED_LAYOUT + '.json');
  assert.equal((await p.sync()).state, 'unchanged');
  p.mod('herdr-code');
  const result = await p.sync();
  assert.equal(result.state, 'manual');
  assert.match(result.manual, /newer/);
  assert.equal(p.read('layouts/' + MANAGED_LAYOUT + '.json'), layout);
  // Removing everything needs no composition, so any version may do it.
  for (const id of ['operator-panel', 'task-board', 'herdr-code']) p.unmod(id);
  assert.equal((await p.sync()).state, 'removed');
});
