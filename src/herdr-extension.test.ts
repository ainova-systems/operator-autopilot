import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RUNTIME_VERSION } from './version.ts';
import { fakeHerdrApp, fakeNodeOptions, pathFirst } from '../herdr/layout/fake-herdr-app.mjs';
import { writeStock } from '../herdr/layout/stock-standin.mjs';

const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));
const mods = ['operator-panel', 'task-board'];

function profile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'operator desktop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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

// The buttons: install and update place them through the shared layout helper.
function desktop(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'operator buttons-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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

test('install shows Operator and Tasks buttons, a repeat keeps them, status reports them', t => {
  const d = desktop(t);
  assert.match(d.run('install'), /Buttons: showed the managed layout "Herdr \+ extensions" with operator/);
  assert.equal(d.active(), 'herdr-extensions');
  assert.match(d.read('mods/herdr-extensions-tabs/main.js') ?? '', /"open":"task-board"/);
  assert.match(d.run('install'), /already installed[^]*Buttons: managed layout is current/);
  assert.match(d.run('status'), /Buttons: operator in the "Herdr \+ extensions" layout, shown/);
});

test('update repairs a palette-only install from 0.25.0 and places the buttons', t => {
  const d = desktop(t);
  d.run('install');
  // Back to what 0.25.0 left: its receipt and the same mods, no layout, the window on main.
  // The receipt names an older release than this package, whatever this package's version is.
  const path = join(d.home, '.operator-herdr.json');
  writeFileSync(path, readFileSync(path, 'utf8').replace(/"version": "[^"]+"/, '"version": "0.0.1"'));
  for (const name of ['layouts/herdr-extensions.json', '.herdr-extensions-layout.json']) unlinkSync(join(d.home, name));
  rmSync(join(d.home, 'mods', 'herdr-extensions-tabs'), { recursive: true });
  writeFileSync(join(d.home, 'shared.json'), '{"layout":"main"}');
  assert.match(d.run('status'), /package differs[^]*Buttons: not placed/);
  assert.match(d.run('update'), /installed [^]*Buttons: showed the managed layout/);
  assert.equal(d.active(), 'herdr-extensions');
});

test('a layout step that fails rolls the mods back', t => {
  const d = desktop(t);
  mkdirSync(join(d.home, '.herdr-extensions-stage'));
  assert.match(d.run('install', true), /in progress or was interrupted/);
  assert.equal(existsSync(join(d.home, 'mods', 'operator-panel', 'main.js')), false);
  assert.equal(existsSync(join(d.home, '.operator-herdr.json')), false);
  assert.equal(d.active(), 'main');
});

test('removal takes the buttons away before the mods, keeps another extension and is refused when unsafe', t => {
  const d = desktop(t);
  mkdirSync(join(d.home, 'mods', 'herdr-code'), { recursive: true });
  for (const name of ['main.js', 'mod.json']) writeFileSync(join(d.home, 'mods', 'herdr-code', name), '{}');
  d.mode('open');
  d.run('install');
  assert.equal(d.active(), 'herdr-extensions');
  d.mode('unknown');
  d.run('remove');
  // Code stays: its button needs no window answer to stay in place.
  assert.doesNotMatch(d.read('mods/herdr-extensions-tabs/main.js') ?? '', /task-board/);
  assert.match(d.read('mods/herdr-extensions-tabs/main.js') ?? '', /herdr-code/);
  d.mode('open');
  d.run('install');
  rmSync(join(d.home, 'mods', 'herdr-code'), { recursive: true });
  d.mode('unknown');
  assert.match(d.run('remove', true), /nothing was removed/);
  assert.ok(existsSync(join(d.home, 'mods', 'operator-panel', 'main.js')));
  d.mode('open');
  assert.match(d.run('remove'), /removed[^]*Buttons: removed the managed layout and showed main again/);
  assert.equal(d.active(), 'main');
  assert.equal(d.read('layouts/herdr-extensions.json'), undefined);
});

test('removal goes ahead without a managed layout while the window shows a layout of the person', t => {
  const d = desktop(t);
  mkdirSync(join(d.home, 'mods', 'herdr-code'), { recursive: true });
  for (const name of ['main.js', 'mod.json']) writeFileSync(join(d.home, 'mods', 'herdr-code', name), '{}');
  writeFileSync(join(d.home, 'shared.json'), '{"layout":"mine"}');
  assert.match(d.run('install'), /installed [^]*Buttons: [^]*"mine"/);
  // The editor files Herdr Desktop adds to a mod folder leave with the mod.
  for (const name of ['gpui-kit.d.ts', 'jsconfig.json']) writeFileSync(join(d.home, 'mods', 'task-board', name), '');
  assert.match(d.run('remove'), /removed[^]*Buttons: no managed layout/);
  assert.ok(!existsSync(join(d.home, 'mods', 'task-board')) && !existsSync(join(d.home, 'mods', 'operator-panel')));
  assert.ok(existsSync(join(d.home, 'mods', 'herdr-code', 'main.js')));
  assert.equal(d.active(), 'mine');
});

test('a rollback that fails after a layout failure names that failure', t => {
  const d = desktop(t);
  mkdirSync(join(d.home, '.herdr-extensions-stage'));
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
  assert.match(result.stderr, /incomplete rollback after: [^;]*in progress or was interrupted/);
});
