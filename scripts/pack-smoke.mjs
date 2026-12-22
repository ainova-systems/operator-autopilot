// Packs the package, installs the tarball into an empty directory with no workspace around it,
// and runs the installed CLI: --version, --help, an offline validate of the demo fixture, and one of a
// manifest with root sessions, whose monitor instructions ship in templates/.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const work = mkdtempSync(join(tmpdir(), 'operator-pack-'));
const run = (command, args, cwd) => execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
try {
  const packed = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', work], root));
  const tarball = join(work, packed[0].filename);
  const files = packed[0].files.map((file) => file.path);
  const extension = ['operator-panel', 'task-board'].flatMap(id =>
    readdirSync(join(root, 'herdr', 'mods', id)).filter(name => name === 'mod.json' || name.endsWith('.js'))
      .map(name => 'herdr/mods/' + id + '/' + name)).concat('herdr/layout/herdr-layout.js');
  assert.deepEqual(files.filter(path => path.startsWith('herdr/')).sort(), extension.sort());
  const unexpected = files.filter((path) => (!extension.includes(path) && !/^(dist\/|templates\/|README\.md$|LICENSE$|package\.json$)/.test(path)) || path.includes('.test.') || path.includes('test-support'));
  if (unexpected.length > 0) throw new Error(`the tarball carries files it should not: ${unexpected.join(', ')}`);
  const app = join(work, 'app');
  run('mkdir', ['-p', app]);
  writeFileSync(join(app, 'package.json'), '{"name":"pack-smoke","private":true}');
  run('npm', ['install', '--no-audit', '--no-fund', tarball], app);
  const bin = join(app, 'node_modules', '.bin', 'operator');
  const version = run(bin, ['--version'], app).trim();
  run(bin, ['--help'], app);
  // CI has no Desktop. Exercise the installed CLI with a checker on PATH in an empty profile.
  const profile = join(work, 'profile');
  writeFileSync(join(work, 'herdr-app'), '#!/bin/sh\ntest "$1" = check && test -f "$2/mod.json" && test -f "$2/main.js"\n', { mode: 0o755 });
  const desktop = action => execFileSync(bin, ['herdr', action], {
    cwd: app, encoding: 'utf8', env: { ...process.env, PATH: work + ':' + process.env.PATH, HERDR_APP_HOME: profile },
  });
  assert.match(desktop('install'), /installed/);
  assert.match(desktop('update'), /already installed/);
  assert.match(desktop('status'), /current/);
  assert.deepEqual(readdirSync(join(profile, 'mods')).sort(), ['operator-panel', 'task-board']);
  assert.match(desktop('remove'), /removed/);
  assert.deepEqual(readdirSync(join(profile, 'mods')), []);
  const validated = run(bin, ['validate', '--offline', '--manifest', join(root, 'fixtures', 'demo', 'operator.yaml')], app);
  for (const template of ['templates/root/communication.md', 'templates/root/monitor.md', 'templates/root/setup.md', 'templates/init/operator.yaml', 'templates/init/discover.mjs', 'templates/init/root.md']) {
    if (!files.includes(template)) throw new Error(`the tarball lacks ${template}`);
  }
  const rooted = join(work, 'rooted');
  mkdirSync(join(rooted, 'operator'), { recursive: true });
  writeFileSync(join(rooted, 'operator', 'root.md'), '# instructions\n');
  writeFileSync(join(rooted, 'operator.yaml'), "contract: 1\nproject: rooted\nstate: { provider: file }\nroot: { instructions: operator/root.md }\nworkflows:\n  tasks: { operations: { discover: { kind: script, command: 'true' } } }\n");
  const described = JSON.parse(run(bin, ['validate', '--offline', '--json', '--manifest', join(rooted, 'operator.yaml')], app));
  if (described.problems?.length) throw new Error(`a manifest with root sessions does not validate: ${described.problems.join('; ')}`);
  console.log(`pack smoke ok: ${packed[0].filename} (${files.length} files), operator ${version}`);
  console.log(validated.trim().split('\n').at(-1));
} finally {
  rmSync(work, { recursive: true, force: true });
}
