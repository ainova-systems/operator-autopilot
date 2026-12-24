import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RUNTIME_VERSION } from './version.ts';
import { fakeHerdrApp, fakeNodeOptions, pathFirst } from '../herdr/testing/fake-herdr-app.mjs';
import { writeStock } from '../herdr/testing/stock-standin.mjs';

const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));
const mods = ['operator-panel', 'task-board'];

function profile(t: TestContext) {
  // The real path: the fake Herdr compares its working directory, which macOS reports past the /var symlink.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'operator desktop-')));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const home = join(dir, 'profile');
  const log = join(dir, 'checks');
  const marker = join(home, '.operator-herdr.json');
  const panel = join(home, 'mods', 'operator-panel', 'main.js');
  const tasks = join(home, 'mods', 'task-board', 'main.js');
  // Simulate the editor files Desktop adds when validating a mod.
  fakeHerdrApp(dir, `
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
const same = (a, b) => process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
const [command, mod] = process.argv.slice(2);
const home = process.env.HOME;
if (command !== 'check' || !same(process.env.HERDR_APP_HOME, process.cwd()) || same(process.cwd(), join(home, 'profile'))
  || !existsSync(join(mod, 'mod.json')) || !existsSync(join(mod, 'main.js'))) process.exit(1);
appendFileSync(join(home, 'checks'), mod + '\\n');
writeFileSync(join(mod, 'jsconfig.json'), '');
if (existsSync(join(home, 'fail')) && mod === 'mods/task-board') process.exitCode = 1;
`);
  function run(action: string, failure = false, overrides: NodeJS.ProcessEnv = {}) {
    const env = { ...process.env, HOME: dir, HERDR_APP_HOME: home, ...pathFirst(dir), ...overrides };
    const result = spawnSync(process.execPath, [cli, 'herdr', action], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(result.status, failure ? 1 : 0, result.stderr || result.stdout);
    return failure ? result.stderr : result.stdout;
  }
  return { dir, home, log, marker, panel, tasks, run };
}

test('a clean workstation installs both palette overlays, repeats and removes without touching settings', t => {
  const { home, log, panel, tasks, run } = profile(t);
  assert.match(run('status'), /not installed/);
  assert.match(run('remove'), /not installed/);
  assert.ok(!existsSync(home));
  mkdirSync(join(home, 'layouts', 'custom'), { recursive: true });
  const settings = [join(home, 'layouts', 'custom', 'layout.json'), join(home, 'operator-links.json')];
  for (const file of settings) writeFileSync(file, 'local');
  run('install');
  assert.match(run('status'), /current/);
  for (const id of mods) {
    const folder = join(home, 'mods', id);
    const mod = JSON.parse(readFileSync(join(folder, 'mod.json'), 'utf8'));
    assert.equal(mod.place, 'none');
    assert.ok(readdirSync(folder).every(name => name === 'mod.json' || name.endsWith('.js')));
    assert.ok(mod.overlay);
    assert.equal(mod.palette[0].command, 'mod.open');
    assert.equal(mod.palette[0].args.name, id);
    assert.ok(readdirSync(folder).every(name => name === 'mod.json' || name.endsWith('.js')));
  }
  settings.push(join(home, 'mods', 'operator-panel', 'local.json'));
  writeFileSync(settings[2]!, 'local');
  run('install');
  run('update');
  assert.equal(readFileSync(log, 'utf8'), 'mods/operator-panel\nmods/task-board\n');
  run('remove');
  run('remove');
  assert.ok(!existsSync(panel) && !existsSync(tasks));
  for (const file of settings) assert.equal(readFileSync(file, 'utf8'), 'local');
});

test('default profile honors HOME and validation failure publishes neither mod', t => {
  const { dir, run } = profile(t);
  const env = { HERDR_APP_HOME: undefined, USERPROFILE: dir };
  const path = join(dir, '.config', 'herdr-app', 'mods');
  writeFileSync(join(dir, 'fail'), '');
  assert.match(run('install', true, env), /check failed for task-board/);
  assert.ok(!existsSync(path));
  unlinkSync(join(dir, 'fail'));
  run('install', false, env);
  assert.deepEqual(readdirSync(path).sort(), mods);
});

test('empty or redirected profiles and interrupted operations fail closed', t => {
  const { dir, home, run } = profile(t);
  assert.match(run('install', true, { HERDR_APP_HOME: '' }), /must not be empty/);
  assert.ok(!existsSync(join(dir, '.config')));
  symlinkSync(dir, home);
  assert.match(run('install', true), /refusing links/);
  assert.ok(!existsSync(join(dir, 'mods')));
  unlinkSync(home);
  mkdirSync(join(home, '.operator-herdr-stage'), { recursive: true });
  assert.match(run('install', true), /interrupted/);
  assert.ok(!existsSync(join(home, 'mods')));
});

test('only install or update can adopt complete, byte-identical copies', t => {
  const { home, panel, tasks, marker, run } = profile(t);
  run('install');
  unlinkSync(marker);
  assert.match(run('status'), /unmanaged/);
  assert.match(run('remove', true), /unmanaged/);
  const foreign = join(tasks, '..', 'extra.js');
  writeFileSync(foreign, 'other');
  assert.match(run('install', true), /unowned/);
  unlinkSync(foreign);
  run('install');
  assert.ok(existsSync(marker));
  unlinkSync(marker);
  unlinkSync(tasks);
  assert.match(run('install', true), /incomplete/);
  writeFileSync(tasks, 'local');
  assert.match(run('install', true), /unowned/);
  assert.equal(readFileSync(tasks, 'utf8'), 'local');
  assert.ok(existsSync(panel) && !existsSync(marker));
  rmSync(join(home, 'mods', 'operator-panel'), { recursive: true });
  run('install', true);
  assert.ok(!existsSync(panel));
});

test('refuse edits, missing files, unsafe receipts and redirected paths', t => {
  const { home, panel, tasks, marker, run } = profile(t);
  run('install');
  const original = readFileSync(marker, 'utf8');
  const unsafe = JSON.parse(original);
  unsafe.files['operator-panel/../../local.js'] = '0'.repeat(64);
  writeFileSync(marker, JSON.stringify(unsafe));
  assert.match(run('remove', true), /invalid extension receipt/);
  writeFileSync(marker, original);
  writeFileSync(tasks, 'edited');
  for (const action of ['install', 'status', 'update', 'remove']) {
    assert.match(run(action, true), /modified or missing/);
  }
  assert.equal(readFileSync(tasks, 'utf8'), 'edited');
  assert.equal(readFileSync(marker, 'utf8'), original);
  unlinkSync(tasks);
  run('update', true);
  symlinkSync(panel, tasks);
  assert.match(run('update', true), /regular file/);
  rmSync(join(home, 'mods', 'task-board'), { recursive: true });
  symlinkSync(home, join(home, 'mods', 'task-board'));
  assert.match(run('remove', true), /refusing links/);
  assert.ok(existsSync(panel));
});

test('update and pinned rollback replace only owned files and retire old modules after both checks pass', t => {
  const { dir, panel, tasks, marker, run } = profile(t);
  run('install');
  const current = readFileSync(panel, 'utf8');
  const installed = JSON.parse(readFileSync(marker, 'utf8'));
  installed.version = '1.2.3';
  const retired = join(panel, '..', 'retired.js');
  writeFileSync(retired, 'retired');
  writeFileSync(panel, 'previous');
  installed.files['operator-panel/main.js'] = createHash('sha256').update('previous').digest('hex');
  installed.files['operator-panel/retired.js'] = createHash('sha256').update('retired').digest('hex');
  writeFileSync(marker, JSON.stringify(installed));
  writeFileSync(join(dir, 'fail'), '');
  run('update', true);
  assert.equal(readFileSync(panel, 'utf8'), 'previous');
  assert.ok(existsSync(retired));
  assert.match(run('status'), /installed 1\.2\.3/);
  unlinkSync(join(dir, 'fail'));
  // Fail the last publish, after replacing code and retiring a file. Real file operations
  // must unwind in reverse order, including the previous receipt.
  const fault = join(dir, 'fault.mjs');
  writeFileSync(fault, `
    import * as module from 'node:module';
    const fs = module.createRequire(import.meta.url)('node:fs');
    const link = fs.linkSync;
    fs.linkSync = (src, dest) => {
      if (src.replaceAll('\\\\', '/').endsWith('/.operator-herdr-stage/.operator-herdr.json')) throw Error('publish failed');
      link(src, dest);
    };
    module.syncBuiltinESMExports();
  `);
  assert.match(run('update', true, { NODE_OPTIONS: (fakeNodeOptions + ' --import=' + pathToFileURL(fault).href).trim() }), /publish failed/);
  assert.equal(readFileSync(panel, 'utf8'), 'previous');
  assert.equal(readFileSync(retired, 'utf8'), 'retired');
  assert.equal(readFileSync(marker, 'utf8'), JSON.stringify(installed));
  run('update');
  assert.ok(!existsSync(retired) && existsSync(tasks));
  assert.equal(readFileSync(panel, 'utf8'), current);
  assert.equal(JSON.parse(readFileSync(marker, 'utf8')).version, RUNTIME_VERSION);
});

// The buttons: install and update place them, uninstall takes them away.
function desktop(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'operator buttons-')));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const home = join(dir, 'profile');
  writeStock(home);
  writeFileSync(join(home, 'shared.json'), '{"layout":"main"}');
  writeFileSync(join(dir, 'mode'), 'closed');
  // A stand-in for herdr-app: check passes, and the file "mode" says whether a window is open.
  fakeHerdrApp(dir, `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const mode = readFileSync(join(process.env.HOME, 'mode'), 'utf8').trim();
if (args[0] === 'check') process.exitCode = existsSync(join(args[1], 'mod.json')) && existsSync(join(args[1], 'main.js')) ? 0 : 1;
else if (args[0] === '--version') console.log('herdr-app 0.1.21');
else if (args[0] === 'status') {
  if (mode === 'closed') { console.error('herdr-app: no Herdr window at x'); process.exitCode = 2; }
  else if (mode === 'open') console.log('{}');
  else { console.error('EACCES'); process.exitCode = 1; }
} else if (args[0] === 'do') writeFileSync(join(process.env.HERDR_APP_HOME, 'shared.json'), JSON.stringify({ layout: args[3] }));
`);
  function run(action: string, failure = false) {
    const env = { ...process.env, HOME: dir, HERDR_APP_HOME: home, ...pathFirst(dir) };
    const result = spawnSync(process.execPath, [cli, 'herdr', action], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(result.status, failure ? 1 : 0, result.stderr || result.stdout);
    return failure ? result.stderr : result.stdout;
  }
  const read = (name: string) => existsSync(join(home, name)) ? readFileSync(join(home, name), 'utf8') : undefined;
  const active = () => JSON.parse(read('shared.json') ?? '{}').layout;
  return { dir, home, run, read, active, mode: (value: string) => writeFileSync(join(dir, 'mode'), value) };
}

test('install shows Operator and Tasks buttons in its own copy, a repeat keeps them, status reports them', t => {
  const d = desktop(t);
  assert.match(d.run('install'), /Buttons: added Operator and Tasks to the tab row and showed the "Herdr \+ Operator" layout/);
  assert.equal(d.active(), 'operator-main');
  assert.match(d.read('layouts/operator-main.json') ?? '', /"mod": "operator-sheet-tabs"/);
  assert.match(d.run('install'), /already installed[^]*Buttons: Operator and Tasks are in the tab row of the "Herdr \+ Operator" layout/);
  assert.match(d.run('status'), /Buttons: Operator and Tasks at the right end of the tab row in the "Herdr \+ Operator" layout, shown/);
  // After a Herdr update the copy is older than the installed tab row: status says so, update fixes it.
  const row = join(d.home, 'mods', 'sheet-tabs', 'main.js');
  writeFileSync(row, readFileSync(row, 'utf8') + '// a newer Herdr\n');
  assert.match(d.run('status'), /the Operator tab row copy is older than the tab row of the installed Herdr; run herdr update/);
  assert.match(d.run('update'), /Layout: brought the Operator tab row copy up to the installed Herdr/);
  assert.doesNotMatch(d.run('status'), /is older than/);
});

// What the previous published release left on a workstation: its two mods, their receipt, and a
// layout of an earlier version with its own receipt, shown in the window.
function previousRelease(d: ReturnType<typeof desktop>) {
  d.run('install');
  d.run('uninstall');
  const files: Record<string, string> = {
    'layouts/herdr-extensions.json': '{\n  "id": "root"\n}\n',
    'mods/herdr-extensions-tabs/main.js': 'export default 1;\n',
    'mods/herdr-extensions-tabs/mod.json': '{}\n',
  };
  const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
  for (const [name, text] of Object.entries(files)) { mkdirSync(join(d.home, name, '..'), { recursive: true }); writeFileSync(join(d.home, name), text); }
  writeFileSync(join(d.home, '.herdr-extensions-layout.json'), JSON.stringify({ schema: 1, files: Object.fromEntries(Object.entries(files).map(([n, t]) => [n, hash(t)])), show: 'done' }));
  const bundle = fileURLToPath(new URL('../herdr/mods/', import.meta.url));
  const old: Record<string, string> = {};
  for (const id of ['operator-panel', 'task-board']) {
    mkdirSync(join(d.home, 'mods', id), { recursive: true });
    for (const name of readdirSync(join(bundle, id)).filter(n => n === 'mod.json' || n.endsWith('.js'))) {
      const text = readFileSync(join(bundle, id, name));
      writeFileSync(join(d.home, 'mods', id, name), text);
      old[id + '/' + name] = hash(text);
    }
  }
  writeFileSync(join(d.home, '.operator-herdr.json'), JSON.stringify({ schema: 1, version: '0.0.1', files: old }, null, 2) + '\n');
  writeFileSync(join(d.home, 'shared.json'), JSON.stringify({ layout: basename(Object.keys(files)[0]!, '.json') }));
}

test('update from the previous release retires its layout and places only its own buttons', t => {
  const d = desktop(t);
  mkdirSync(join(d.home, 'mods', 'sample-widget'), { recursive: true });
  for (const name of ['main.js', 'mod.json']) writeFileSync(join(d.home, 'mods', 'sample-widget', name), '{}');
  previousRelease(d);
  d.mode('open');
  assert.match(d.run('status'), /package differs[^]*Buttons: not placed/);
  const out = d.run('update');
  assert.match(out, /installed [^]*Buttons: added Operator and Tasks[^]*Layout: retired the layout of an earlier version/);
  assert.doesNotMatch(out, /sample/);
  assert.equal(d.active(), 'operator-main');
  assert.equal(d.read('layouts/herdr-extensions.json'), undefined);
  assert.ok(existsSync(join(d.home, 'mods', 'sample-widget', 'main.js')));
  assert.doesNotMatch(d.read('layouts/operator-main.json') ?? '', /sample/);
});

test('uninstall after the previous release, with the window open or closed, leaves only what is not its own', t => {
  for (const mode of ['open', 'closed']) {
    const d = desktop(t);
    writeFileSync(join(d.home, 'settings.json'), '{"zoom":1.25}');
    previousRelease(d);
    d.mode(mode);
    const out = d.run('uninstall');
    assert.match(out, /uninstalled[^]*retired the layout of an earlier version[^]*Kept: your Herdr settings in settings\.json/);
    assert.equal(d.active(), 'main');
    for (const name of ['layouts/herdr-extensions.json', '.herdr-extensions-layout.json', '.operator-herdr.json', '.operator-herdr-layout.json']) assert.equal(d.read(name), undefined);
    for (const id of mods) assert.ok(!existsSync(join(d.home, 'mods', id)));
    assert.equal(d.read('settings.json'), '{"zoom":1.25}');
    assert.match(d.run('uninstall'), /not installed, nothing to uninstall/);
  }
});

test('a layout step that fails rolls the mods back', t => {
  const d = desktop(t);
  // Herdr's main layout is not a file: the buttons cannot be placed, and the mods go back out.
  rmSync(join(d.home, 'layouts', 'main.json'));
  mkdirSync(join(d.home, 'layouts', 'main.json'));
  assert.match(d.run('install', true), /expected a regular file/);
  assert.equal(existsSync(join(d.home, 'mods', 'operator-panel', 'main.js')), false);
  assert.equal(existsSync(join(d.home, '.operator-herdr.json')), false);
  assert.equal(d.active(), 'main');
});

test('uninstall takes the buttons away before the mods, keeps another mod\'s block, and is refused when unsafe', t => {
  const d = desktop(t);
  d.mode('open');
  d.run('install');
  // Another mod's block added to the copy later stays, with the copy.
  const path = join(d.home, 'layouts', 'operator-main.json');
  const copy = JSON.parse(readFileSync(path, 'utf8'));
  copy.children.push({ id: 'sample-node', type: 'block', content: { mod: 'sample-widget' } });
  writeFileSync(path, JSON.stringify(copy, null, 2) + '\n');
  assert.match(d.run('remove'), /uninstalled[^]*stays because it holds or serves something that is not this package's/);
  assert.match(d.read('layouts/operator-main.json') ?? '', /sample-node/);
  assert.doesNotMatch(d.read('layouts/operator-main.json') ?? '', /operator-sheet-tabs|"operator-panel"/);
  assert.ok(!existsSync(join(d.home, 'mods', 'operator-sheet-tabs')));
  const left = JSON.parse(readFileSync(path, 'utf8'));
  left.children.pop();
  writeFileSync(path, JSON.stringify(left, null, 2) + '\n');
  d.run('install');
  d.mode('unknown');
  assert.match(d.run('uninstall', true), /the mods were not removed/);
  assert.ok(existsSync(join(d.home, 'mods', 'operator-panel', 'main.js')));
  d.mode('open');
  assert.match(d.run('uninstall'), /uninstalled[^]*Buttons: removed Operator and Tasks and the "Herdr \+ Operator" layout, Herdr's main layout is shown again/);
  assert.equal(d.active(), 'main');
  assert.equal(d.read('layouts/operator-main.json'), undefined);
});

test('uninstall goes ahead on a layout of the person and keeps every other node there', t => {
  const d = desktop(t);
  const mine = readFileSync(join(d.home, 'layouts', 'main.json'), 'utf8');
  const parsed = JSON.parse(mine);
  writeFileSync(join(d.home, 'layouts', 'mine.json'), JSON.stringify({ ...parsed, title: 'Mine' }, null, 2) + '\n');
  const before = d.read('layouts/mine.json');
  writeFileSync(join(d.home, 'shared.json'), '{"layout":"mine"}');
  assert.match(d.run('install'), /installed [^]*Buttons: added Operator and Tasks to the tab row of the layout your window shows/);
  // The editor files Herdr Desktop adds to a mod folder leave with the mod.
  for (const name of ['gpui-kit.d.ts', 'jsconfig.json']) writeFileSync(join(d.home, 'mods', 'task-board', name), '');
  assert.match(d.run('uninstall'), /uninstalled[^]*Buttons: removed Operator and Tasks from the layout your window showed/);
  assert.ok(!existsSync(join(d.home, 'mods', 'task-board')) && !existsSync(join(d.home, 'mods', 'operator-panel')));
  assert.equal(d.read('layouts/mine.json'), before);
  assert.equal(d.active(), 'mine');
});

test('remove still works as the earlier name of uninstall, and the usage names uninstall', t => {
  const d = desktop(t);
  d.run('install');
  assert.match(d.run('remove'), /uninstalled/);
  assert.match(d.run('remove'), /not installed, nothing to uninstall/);
  const env = { ...process.env, HOME: d.dir, HERDR_APP_HOME: d.home, ...pathFirst(d.dir) };
  const wrong = spawnSync(process.execPath, [cli, 'herdr', 'wipe'], { cwd: d.dir, env, encoding: 'utf8' });
  assert.match(wrong.stderr, /usage: operator herdr install\|update\|status\|uninstall/);
  assert.match(spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' }).stdout, /herdr install\|update\|status\|uninstall/);
});

test('a rollback that fails after a layout failure names that failure', t => {
  const d = desktop(t);
  rmSync(join(d.home, 'layouts', 'main.json'));
  mkdirSync(join(d.home, 'layouts', 'main.json'));
  const fault = join(d.dir, 'fault.mjs');
  writeFileSync(fault, `
    import * as module from 'node:module';
    const fs = module.createRequire(import.meta.url)('node:fs');
    const unlink = fs.unlinkSync;
    fs.unlinkSync = path => {
      if (String(path).replaceAll('\\\\', '/').endsWith('/mods/task-board/main.js')) throw Error('unlink failed');
      unlink(path);
    };
    module.syncBuiltinESMExports();
  `);
  const env = { ...process.env, HOME: d.dir, HERDR_APP_HOME: d.home, ...pathFirst(d.dir), NODE_OPTIONS: (fakeNodeOptions + ' --import=' + pathToFileURL(fault).href).trim() };
  const result = spawnSync(process.execPath, [cli, 'herdr', 'install'], { cwd: d.dir, env, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /incomplete rollback after: [^;]*expected a regular file/);
});

test('uninstall after the mods are gone still cleans a kept copy, and leaves no folder with only editor files', t => {
  const d = desktop(t);
  d.mode('open');
  d.run('install');
  const path = join(d.home, 'layouts', 'operator-main.json');
  const copy = JSON.parse(readFileSync(path, 'utf8'));
  copy.children.push({ id: 'sample-node', type: 'block', content: { mod: 'sample-widget' } });
  writeFileSync(path, JSON.stringify(copy, null, 2) + '\n');
  for (const id of mods) for (const name of ['gpui-kit.d.ts', 'jsconfig.json']) writeFileSync(join(d.home, 'mods', id, name), '');
  assert.match(d.run('uninstall'), /stays because it holds or serves something that is not this package's/);
  for (const id of mods) assert.ok(!existsSync(join(d.home, 'mods', id)), id);
  // Herdr writes its editor files into a folder again after the mod went: the next uninstall sweeps them.
  mkdirSync(join(d.home, 'mods', 'operator-buttons'));
  writeFileSync(join(d.home, 'mods', 'operator-buttons', 'jsconfig.json'), '');
  const kept = JSON.parse(readFileSync(path, 'utf8'));
  assert.doesNotMatch(JSON.stringify(kept), /operator-sheet-tabs|"operator-panel"/);
  kept.children.pop();
  writeFileSync(path, JSON.stringify(kept, null, 2) + '\n');
  assert.match(d.run('uninstall'), /not installed, nothing to uninstall[^]*removed the "Herdr \+ Operator" layout, Herdr's main layout is shown again/);
  assert.ok(!existsSync(join(d.home, 'mods', 'operator-buttons')));
  assert.ok(!existsSync(path));
  assert.equal(d.active(), 'main');
  assert.match(d.run('uninstall'), /^[^\n]*not installed, nothing to uninstall\n$/);
});

test('status reports an unreadable buttons receipt instead of failing', t => {
  const d = desktop(t);
  d.run('install');
  writeFileSync(join(d.home, '.operator-herdr-layout.json'), '{');
  assert.match(d.run('status'), /Buttons: invalid buttons receipt/);
});

test('an uninstall of leftover buttons that cannot switch the window back is refused, not reported as done', t => {
  const d = desktop(t);
  d.mode('open');
  d.run('install');
  // The mods and their receipt are gone; the buttons in the shown copy are left.
  rmSync(join(d.home, '.operator-herdr.json'));
  for (const id of mods) rmSync(join(d.home, 'mods', id), { recursive: true });
  d.mode('unknown');
  assert.match(d.run('uninstall', true), /could not be switched back to main/);
  assert.ok(existsSync(join(d.home, 'layouts', 'operator-main.json')));
  d.mode('open');
  assert.match(d.run('uninstall'), /not installed, nothing to uninstall[^]*removed Operator and Tasks and the "Herdr \+ Operator" layout/);
  assert.equal(d.active(), 'main');
});

// What the released version with the buttons at the start of the tab row left: its three mods with
// their receipt, and its block docked before the tab row of its own copy of main, shown.
function leftBlockRelease(d: ReturnType<typeof desktop>) {
  const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
  const bundle = fileURLToPath(new URL('../herdr/mods/', import.meta.url));
  const files: Record<string, string> = {};
  const put = (name: string, text: string | Buffer) => { mkdirSync(join(d.home, 'mods', name, '..'), { recursive: true }); writeFileSync(join(d.home, 'mods', name), text); files[name] = hash(text); };
  for (const id of mods) for (const name of readdirSync(join(bundle, id)).filter(n => n === 'mod.json' || n.endsWith('.js'))) put(id + '/' + name, readFileSync(join(bundle, id, name)));
  put('operator-buttons/main.js', 'export default class OperatorButtons {}\n');
  put('operator-buttons/mod.json', '{ "place": "none" }\n');
  writeFileSync(join(d.home, 'mods', 'operator-buttons', 'jsconfig.json'), '');
  writeFileSync(join(d.home, '.operator-herdr.json'), JSON.stringify({ schema: 1, version: '0.0.2', files }, null, 2) + '\n');
  const root = JSON.parse(readFileSync(join(d.home, 'layouts', 'main.json'), 'utf8'));
  const { id, type, title: _t, cloned_from: _c, ...rest } = root;
  const base = JSON.stringify({ id, type, title: 'Herdr + Operator', cloned_from: { name: 'main', version: '0.1.21' }, ...rest }, null, 2) + '\n';
  const copy = JSON.parse(base);
  const work = copy.children.find((c: { id: string }) => c.id === 'work');
  const tabs = work.children[0];
  work.children[0] = { id: 'operator-tab-row', type: 'row', size: tabs.size, resizable: false, children: [
    { id: 'operator-buttons', type: 'block', size: { px: 190 }, window_drag: true, content: { mod: 'operator-buttons' } }, { ...tabs, size: { weight: 1 } }] };
  writeFileSync(join(d.home, 'layouts', 'operator-main.json'), JSON.stringify(copy, null, 2) + '\n');
  writeFileSync(join(d.home, '.operator-herdr-layout.json'), JSON.stringify({ schema: 1, layout: 'operator-main', copy: true, base: hash(base), show: 'done' }));
  writeFileSync(join(d.home, 'shared.json'), '{"layout":"operator-main"}');
}

test('update from the release with the buttons at the start of the tab row moves them to its right end, with no leftovers', t => {
  for (const mode of ['open', 'closed']) {
    const d = desktop(t);
    leftBlockRelease(d);
    d.mode(mode);
    assert.match(d.run('status'), /Buttons: at the start of the tab row, where an earlier version put them; herdr update moves them to its right end/);
    const out = d.run('update');
    assert.match(out, /installed [^]*Buttons: added Operator and Tasks to the tab row of the "Herdr \+ Operator" layout[^]*took the buttons of an earlier version out of the start of the tab row/);
    assert.ok(!existsSync(join(d.home, 'mods', 'operator-buttons')));
    const copy = d.read('layouts/operator-main.json')!;
    assert.doesNotMatch(copy, /operator-buttons|operator-tab-row/);
    assert.match(copy, /"mod": "operator-sheet-tabs"/);
    assert.equal(d.active(), 'operator-main');
    assert.match(d.run('uninstall'), /removed Operator and Tasks and the "Herdr \+ Operator" layout/);
    for (const name of ['layouts/operator-main.json', '.operator-herdr.json', '.operator-herdr-layout.json']) assert.equal(d.read(name), undefined);
    assert.deepEqual(readdirSync(join(d.home, 'mods')).filter(n => n.startsWith('operator') || n === 'task-board'), []);
    assert.equal(d.active(), 'main');
  }
});

test('uninstall straight after the release with the buttons at the start of the tab row leaves nothing of either', t => {
  for (const mode of ['open', 'closed']) {
    const d = desktop(t);
    leftBlockRelease(d);
    d.mode(mode);
    assert.match(d.run('uninstall'), /uninstalled[^]*took the buttons of an earlier version out of the start of the tab row/);
    for (const name of ['layouts/operator-main.json', '.operator-herdr.json', '.operator-herdr-layout.json']) assert.equal(d.read(name), undefined);
    assert.deepEqual(readdirSync(join(d.home, 'mods')).filter(n => n.startsWith('operator') || n === 'task-board'), []);
    assert.equal(d.active(), 'main');
    assert.match(d.run('uninstall'), /not installed, nothing to uninstall/);
  }
});

test('uninstall and update take away the data folders Herdr keeps for this package\'s mods', t => {
  const d = desktop(t);
  previousRelease(d);
  const data = (id: string) => join(d.home, 'data', id);
  for (const id of ['operator-buttons', 'operator-panel']) mkdirSync(data(id), { recursive: true });
  d.run('update');
  assert.equal(existsSync(data('operator-buttons')), false);
  assert.ok(existsSync(data('operator-panel')));
  for (const id of ['operator-panel', 'task-board', 'operator-sheet-tabs']) mkdirSync(data(id), { recursive: true });
  writeFileSync(join(data('task-board'), 'store.json'), '{}');
  mkdirSync(data('sample-widget'), { recursive: true });
  writeFileSync(join(data('sample-widget'), 'store.json'), '{}');
  d.run('uninstall');
  for (const id of ['operator-panel', 'operator-sheet-tabs']) assert.equal(existsSync(data(id)), false, id);
  assert.equal(existsSync(data('task-board')), false);
  assert.ok(existsSync(data('sample-widget')));
});
