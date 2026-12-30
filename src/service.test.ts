import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { credentialsPath, installService, launchdPlist, loginShellPath, pathProblems, servicePath, systemHost, moveSecretsAdvice, secretsIn, SERVICE_UNIT, servicePaths, serviceStatus, uninstallService, type CommandResult, type ServiceHost } from './service.ts';

const root = mkdtempSync(join(tmpdir(), 'operator-service-'));
after(() => rmSync(root, { recursive: true, force: true }));
let counter = 0;

interface FakeHost extends ServiceHost { calls: string[] }

function fakeHost(overrides: Partial<ServiceHost> = {}, answers: Record<string, CommandResult> = {}): FakeHost {
  const home = join(root, `home-${counter++}`);
  mkdirSync(join(home, 'opt-bin'), { recursive: true });
  const calls: string[] = [];
  return {
    platform: 'linux',
    home,
    path: `${join(home, 'opt-bin')}:/usr/bin`,
    loginPath: () => undefined,
    nodeDir: '/usr/bin',
    user: 'me',
    uid: 501,
    calls,
    run: (command, args) => {
      const line = [command, ...args].join(' ');
      calls.push(line);
      return answers[line] ?? { code: 0, stdout: '', stderr: '' };
    },
    ...overrides,
  };
}

function manifestIn(dir: string): string {
  const file = join(dir, 'operator.yaml');
  writeFileSync(file, 'project: demo\n');
  return file;
}

const unitPath = (host: ServiceHost) => join(host.home, '.config', 'systemd', 'user', 'operator@.service');
const envPath = (host: ServiceHost, project: string) => join(host.home, '.config', 'operator', `${project}.env`);

test('install writes the unit and a private env file, then enables and starts the instance', () => {
  const host = fakeHost({}, { 'loginctl show-user me --property=Linger': { code: 0, stdout: 'Linger=yes\n', stderr: '' } });
  const manifest = manifestIn(host.home);
  const report = installService({ project: 'demo', manifest, start: true }, host);
  assert.deepEqual(report, { instance: 'operator@demo.service', unit: 'written', env: 'written', envPath: envPath(host, 'demo'), pathProblems: [], pathFrom: 'calling-shell', secrets: [], started: true, linger: true, manager: 'systemd' });
  assert.doesNotMatch(readFileSync(envPath(host, 'demo'), 'utf8'), /KEY|TOKEN|SECRET/, 'the env file it writes holds settings only');
  assert.equal(readFileSync(unitPath(host), 'utf8'), SERVICE_UNIT);
  assert.equal(readFileSync(envPath(host, 'demo'), 'utf8'), `OPERATOR_MANIFEST=${manifest}\nPATH=${join(host.home, 'opt-bin')}:/usr/bin\n`);
  assert.equal(statSync(envPath(host, 'demo')).mode & 0o777, 0o600);
  assert.deepEqual(host.calls.filter((call) => call.startsWith('systemctl')), [
    'systemctl --user show-environment',
    'systemctl --user daemon-reload',
    'systemctl --user enable --now operator@demo.service',
  ]);
});

test('install keeps an existing env file, names a secrets file, and can enable without starting', () => {
  const host = fakeHost();
  const manifest = manifestIn(host.home);
  mkdirSync(join(host.home, '.config', 'operator'), { recursive: true });
  writeFileSync(envPath(host, 'demo'), 'OPERATOR_MANIFEST=/elsewhere.yaml\nEXTRA=kept\n');
  const secrets = join(host.home, 'secrets.env');
  writeFileSync(secrets, 'KEY=x\n');
  const first = installService({ project: 'demo', manifest, envFile: secrets, start: false }, host);
  assert.equal(first.env, 'kept');
  assert.equal(first.linger, false);
  assert.equal(readFileSync(envPath(host, 'demo'), 'utf8'), 'OPERATOR_MANIFEST=/elsewhere.yaml\nEXTRA=kept\n');
  assert.ok(host.calls.includes('systemctl --user enable operator@demo.service'));

  // A PATH no env file can hold leaves a kept file alone instead of refusing the install.
  const again = installService({ project: 'demo', manifest, start: false }, { ...host, path: "/home/o'brien/bin:/usr/bin" });
  assert.equal(again.env, 'kept');

  const other = fakeHost();
  installService({ project: 'other', manifest: manifestIn(other.home), envFile: secrets, start: true }, other);
  assert.match(readFileSync(envPath(other, 'other'), 'utf8'), new RegExp(`^OPERATOR_ENV_FILE=${secrets}$`, 'm'));
});

test('install reports an unchanged unit and replaces a drifted one', () => {
  const host = fakeHost();
  const manifest = manifestIn(host.home);
  installService({ project: 'demo', manifest, start: true }, host);
  assert.equal(installService({ project: 'demo', manifest, start: true }, host).unit, 'unchanged');
  writeFileSync(unitPath(host), '[Unit]\nDescription=old\n');
  assert.equal(installService({ project: 'demo', manifest, start: true }, host).unit, 'updated');
  assert.equal(readFileSync(unitPath(host), 'utf8'), SERVICE_UNIT);
});

test('a host without systemd or launchd fails before anything is written', () => {
  const mac = fakeHost({ platform: 'win32' });
  assert.throws(() => installService({ project: 'demo', manifest: manifestIn(mac.home), start: true }, mac), (error: Error & { code?: string }) => error.code === 'SERVICE_UNSUPPORTED' && /systemd on Linux and launchd on macOS, and this is win32/.test(error.message));
  assert.equal(mac.calls.length, 0);

  const container = fakeHost({}, { 'systemctl --user show-environment': { code: 1, stdout: '', stderr: 'Failed to connect to bus' } });
  assert.throws(() => installService({ project: 'demo', manifest: manifestIn(container.home), start: true }, container), /no systemd user manager is reachable \(systemctl --user: Failed to connect to bus\)/);
  assert.throws(() => uninstallService('demo', container), /SERVICE_UNSUPPORTED|no systemd user manager/);
  assert.throws(() => serviceStatus('demo', container), /no systemd user manager/);
  for (const host of [mac, container]) {
    assert.equal(existsSync(unitPath(host)), false);
    assert.equal(existsSync(envPath(host, 'demo')), false);
  }
});

test('install refuses a bad project name, a missing manifest and a missing secrets file', () => {
  const host = fakeHost();
  const manifest = manifestIn(host.home);
  assert.throws(() => installService({ project: 'Bad Name', manifest, start: true }, host), /project name/);
  assert.throws(() => installService({ project: 'demo', manifest: join(host.home, 'none.yaml'), start: true }, host), /no manifest at/);
  assert.throws(() => installService({ project: 'demo', manifest, envFile: join(host.home, 'none.env'), start: true }, host), /no env file at/);
  assert.equal(host.calls.length, 0);
});

test('a failing systemctl step is reported with its output', () => {
  const host = fakeHost({}, { 'systemctl --user enable --now operator@demo.service': { code: 1, stdout: '', stderr: 'Unit not found' } });
  assert.throws(() => installService({ project: 'demo', manifest: manifestIn(host.home), start: true }, host), /systemctl --user enable --now operator@demo.service failed: Unit not found/);
});

test('uninstall disables the instance, keeps the env file, and removes the unit only when no other project uses it', () => {
  const host = fakeHost();
  const manifest = manifestIn(host.home);
  installService({ project: 'demo', manifest, start: true }, host);
  const wants = join(host.home, '.config', 'systemd', 'user', 'default.target.wants');
  mkdirSync(wants, { recursive: true });
  symlinkSync(unitPath(host), join(wants, 'operator@other.service'));

  const shared = uninstallService('demo', host);
  assert.deepEqual(shared, { instance: 'operator@demo.service', unitRemoved: false, envPath: envPath(host, 'demo'), manager: 'systemd' });
  assert.ok(host.calls.includes('systemctl --user disable --now operator@demo.service'));
  assert.ok(existsSync(unitPath(host)));

  rmSync(join(wants, 'operator@other.service'));
  assert.equal(uninstallService('demo', host).unitRemoved, true);
  assert.equal(existsSync(unitPath(host)), false);
  assert.ok(existsSync(envPath(host, 'demo')));
});

test('status reports what systemd says about the instance', () => {
  const host = fakeHost({}, {
    'systemctl --user is-enabled operator@demo.service': { code: 0, stdout: 'enabled\n', stderr: '' },
    'systemctl --user is-active operator@demo.service': { code: 3, stdout: 'inactive\n', stderr: '' },
  });
  installService({ project: 'demo', manifest: manifestIn(host.home), start: true }, host);
  assert.deepEqual(serviceStatus('demo', host), { instance: 'operator@demo.service', enabled: 'enabled', active: 'inactive', unit: true, env: true, linger: false, manager: 'systemd', pathProblems: [] });
});

test('a kept env file that holds a secret is reported by name, so the owner moves it to the credentials file', () => {
  const host = fakeHost();
  const manifest = manifestIn(host.home);
  mkdirSync(join(host.home, '.config', 'operator'), { recursive: true });
  writeFileSync(envPath(host, 'demo'), 'OPERATOR_MANIFEST=/x.yaml\nOPERATOR_HOST=vm1\nAINOFLOW_API_KEY=secret-value\nGH_TOKEN=t\n');
  const report = installService({ project: 'demo', manifest, start: true }, host);
  assert.deepEqual(report.secrets, ['AINOFLOW_API_KEY', 'GH_TOKEN']);
  assert.match(readFileSync(envPath(host, 'demo'), 'utf8'), /AINOFLOW_API_KEY=secret-value/, 'nothing is moved or lost behind the owner\'s back');
  const advice = moveSecretsAdvice(servicePaths(host.home, 'demo'), 'demo', report.secrets);
  assert.match(advice, /demo\.env, the service's env file, holds AINOFLOW_API_KEY, GH_TOKEN: a tool that rewrites the service configuration would lose them\. Move those lines to .*demo\.credentials \(chmod 600\) and point the manifest at it: envFile: ~\/\.config\/operator\/demo\.credentials/);
  assert.doesNotMatch(advice, /secret-value/);
});

test('secrets are told from settings by name, and a missing file holds none', () => {
  const dir = mkdtempSync(join(root, 'secrets-'));
  const file = join(dir, 'x.env');
  writeFileSync(file, 'OPERATOR_MANIFEST=/m\nOPERATOR_ENV_FILE=/c\nOPERATOR_ENV_KEYS=A_KEY\nOPERATOR_HOST=vm1\nPATH=/bin\nDB_PASSWORD=p\nCUSTOM=v\n');
  assert.deepEqual(secretsIn(file), ['DB_PASSWORD']);
  assert.deepEqual(secretsIn(file, ['CUSTOM']), ['CUSTOM', 'DB_PASSWORD'], 'a manifest envKeys name counts as a secret');
  assert.deepEqual(secretsIn(join(dir, 'none.env')), []);
  assert.equal(credentialsPath('/home/u', 'demo'), '/home/u/.config/operator/demo.credentials');
});

// macOS: the same command installs a LaunchAgent. launchctl answers 113 for an agent it has not loaded.
const NOT_LOADED: CommandResult = { code: 113, stdout: '', stderr: 'Could not find service "operator.demo" in domain for user gui: 501' };
const plistPath = (host: ServiceHost) => join(host.home, 'Library', 'LaunchAgents', 'operator.demo.plist');
const macHost = (answers: Record<string, CommandResult> = {}) => fakeHost({ platform: 'darwin' }, { 'launchctl print gui/501/operator.demo': NOT_LOADED, ...answers });

test('on macOS install writes a LaunchAgent that sources the same env file, then loads and starts it', () => {
  const host = macHost();
  const manifest = manifestIn(host.home);
  const report = installService({ project: 'demo', manifest, start: true }, host);
  const log = join(host.home, 'Library', 'Logs', 'operator', 'demo.log');
  assert.deepEqual(report, { instance: 'operator.demo', unit: 'written', env: 'written', envPath: envPath(host, 'demo'), pathProblems: [], pathFrom: 'calling-shell', secrets: [], started: true, linger: false, manager: 'launchd', log });
  assert.equal(readFileSync(plistPath(host), 'utf8'), launchdPlist('demo', envPath(host, 'demo'), log));
  assert.equal(readFileSync(envPath(host, 'demo'), 'utf8'), `OPERATOR_MANIFEST=${manifest}\nPATH=${join(host.home, 'opt-bin')}:/usr/bin\n`, 'the env file is the one systemd reads');
  assert.equal(statSync(envPath(host, 'demo')).mode & 0o777, 0o600);
  assert.ok(existsSync(join(log, '..')), 'the log folder exists before launchd opens the file');
  assert.equal(existsSync(unitPath(host)), false, 'no systemd unit on a Mac');
  assert.deepEqual(host.calls, [
    'launchctl print gui/501',
    'launchctl enable gui/501/operator.demo',
    'launchctl print gui/501/operator.demo',
    `launchctl bootstrap gui/501 ${plistPath(host)}`,
  ]);
  const plist = readFileSync(plistPath(host), 'utf8');
  assert.match(plist, /<key>Label<\/key>\s*<string>operator\.demo<\/string>/);
  assert.match(plist, /<string>set -a; \. "\$0"; set \+a; exec operator run<\/string>\s*<string>[^<]*demo\.env<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(plist, /<key>AbandonProcessGroup<\/key>\s*<true\/>/, 'a stop leaves running jobs alone, like KillMode=process');
});

test('on macOS a repeat install leaves a loaded, unchanged agent running, reloads a changed one, and --no-start only enables it', () => {
  const host = macHost();
  const manifest = manifestIn(host.home);
  installService({ project: 'demo', manifest, start: true }, host);
  const loaded = fakeHost({ platform: 'darwin', home: host.home }, { 'launchctl print gui/501/operator.demo': { code: 0, stdout: '\tstate = running\n', stderr: '' } });
  assert.equal(installService({ project: 'demo', manifest, start: true }, loaded).unit, 'unchanged');
  assert.equal(loaded.calls.some((call) => /bootout|bootstrap/.test(call)), false, 'a running agent is not restarted for nothing');

  writeFileSync(plistPath(host), '<plist/>\n');
  const changed = fakeHost({ platform: 'darwin', home: host.home }, { 'launchctl print gui/501/operator.demo': { code: 0, stdout: '\tstate = running\n', stderr: '' } });
  assert.equal(installService({ project: 'demo', manifest, start: true }, changed).unit, 'updated');
  assert.deepEqual(changed.calls.filter((call) => /bootout|bootstrap/.test(call)), ['launchctl bootout gui/501/operator.demo', `launchctl bootstrap gui/501 ${plistPath(host)}`]);

  // launchd still taking the old agent down refuses the first load; install tries it again.
  writeFileSync(plistPath(host), 'an older plist');
  let refusals = 1;
  const busy = fakeHost({ platform: 'darwin', home: host.home }, { 'launchctl print gui/501/operator.demo': { code: 0, stdout: '\tstate = running\n', stderr: '' } });
  const answer = busy.run;
  busy.run = (command, args) => {
    if (args[0] === 'bootstrap' && refusals-- > 0) { busy.calls.push([command, ...args].join(' ')); return { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' }; }
    return answer(command, args);
  };
  assert.equal(installService({ project: 'demo', manifest, start: true }, busy).unit, 'updated');
  assert.equal(busy.calls.filter((call) => /bootstrap/.test(call)).length, 2);

  const later = macHost();
  const report = installService({ project: 'demo', manifest: manifestIn(later.home), start: false }, later);
  assert.equal(report.started, false);
  assert.ok(existsSync(plistPath(later)), 'launchd loads it at the next login');
  assert.equal(later.calls.some((call) => /bootstrap/.test(call)), false);
});

test('on macOS without a login session nothing is written, and the error says to log in', () => {
  const host = fakeHost({ platform: 'darwin' }, { 'launchctl print gui/501': { code: 113, stdout: '', stderr: 'Bad request.\nCould not find domain for user gui: 501' } });
  assert.throws(() => installService({ project: 'demo', manifest: manifestIn(host.home), start: true }, host), (error: Error & { code?: string }) => error.code === 'SERVICE_UNSUPPORTED' && /launchctl print gui\/501: Bad request\.\); a LaunchAgent runs in the user's login session, so log in to this Mac's desktop once, or turn on automatic login/.test(error.message));
  assert.equal(existsSync(plistPath(host)), false);
  assert.equal(existsSync(envPath(host, 'demo')), false);
});

test('on macOS uninstall unloads the agent and removes its plist, keeping the env file; status reads launchd', () => {
  const host = macHost();
  installService({ project: 'demo', manifest: manifestIn(host.home), start: true }, host);
  const running = fakeHost({ platform: 'darwin', home: host.home }, {
    'launchctl print gui/501/operator.demo': { code: 0, stdout: 'gui/501/operator.demo = {\n\tstate = running\n}\n', stderr: '' },
    'launchctl print-disabled gui/501': { code: 0, stdout: 'disabled services = {\n\t"com.example.other" => disabled\n}\n', stderr: '' },
  });
  assert.deepEqual(serviceStatus('demo', running), { instance: 'operator.demo', enabled: 'enabled', active: 'active', unit: true, env: true, linger: false, manager: 'launchd', pathProblems: [] });
  const disabled = fakeHost({ platform: 'darwin', home: host.home }, {
    'launchctl print gui/501/operator.demo': NOT_LOADED,
    'launchctl print-disabled gui/501': { code: 0, stdout: '\t"operator.demo" => true\n', stderr: '' },
  });
  assert.deepEqual(serviceStatus('demo', disabled), { instance: 'operator.demo', enabled: 'disabled', active: 'inactive', unit: true, env: true, linger: false, manager: 'launchd', pathProblems: [] });

  assert.deepEqual(uninstallService('demo', running), { instance: 'operator.demo', unitRemoved: true, envPath: envPath(host, 'demo'), manager: 'launchd' });
  assert.ok(running.calls.includes('launchctl bootout gui/501/operator.demo'));
  assert.equal(existsSync(plistPath(host)), false);
  assert.ok(existsSync(envPath(host, 'demo')));
  const again = macHost();
  assert.equal(uninstallService('demo', again).unitRemoved, false);
  assert.equal(again.calls.some((call) => /bootout/.test(call)), false, 'an agent launchd has not loaded is not booted out');
});

test('a value with spaces is quoted in the env file, so systemd, Node and the LaunchAgent\'s shell read it the same', () => {
  const host = macHost();
  const dir = join(host.home, 'My Projects');
  mkdirSync(dir);
  const manifest = manifestIn(dir);
  const tools = join(host.home, 'My Tools', 'bin');
  mkdirSync(tools, { recursive: true });
  installService({ project: 'demo', manifest, start: true }, { ...host, path: `${tools}:/usr/bin` });
  const text = readFileSync(envPath(host, 'demo'), 'utf8');
  assert.equal(text, `OPERATOR_MANIFEST='${manifest}'\nPATH='${tools}:/usr/bin'\n`);
  const sourced = spawnSync('/bin/sh', ['-c', 'set -a; . "$0"; set +a; printf "%s\\n%s" "$OPERATOR_MANIFEST" "$PATH"', envPath(host, 'demo')], { encoding: 'utf8' });
  assert.equal(sourced.stdout, `${manifest}\n${tools}:/usr/bin`);
});

test('the LaunchAgent plist is one macOS accepts', { skip: process.platform !== 'darwin' && 'plutil is on macOS only' }, () => {
  const host = macHost();
  installService({ project: 'demo', manifest: manifestIn(host.home), start: true }, host);
  const lint = spawnSync('plutil', ['-lint', plistPath(host)], { encoding: 'utf8' });
  assert.equal(lint.status, 0, lint.stdout + lint.stderr);
});

// A real LaunchAgent in this user's launchd, with a stand-in `operator`: CI's macOS job sets
// OPERATOR_LAUNCHD_TEST, and nobody's own Mac gets an agent from a plain `npm test`.
test('on a real Mac the LaunchAgent starts operator run with the env file read, and uninstall stops it', { skip: (process.platform !== 'darwin' || process.env['OPERATOR_LAUNCHD_TEST'] !== '1') && 'set OPERATOR_LAUNCHD_TEST=1 on macOS to install a real LaunchAgent' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'operator-launchd-'));
  const project = `ci-${process.pid}`;
  const bin = join(home, 'bin');
  const marker = join(home, 'started');
  mkdirSync(bin);
  writeFileSync(join(bin, 'operator'), `#!/bin/sh\nprintf '%s %s' "$*" "$OPERATOR_MANIFEST" > '${marker}'\nexec sleep 600\n`, { mode: 0o755 });
  // The stand-in is found through the PATH a new terminal would get, as the real one would be.
  const host = { ...systemHost(), home, path: `${bin}:/usr/bin:/bin`, loginPath: () => `${bin}:/usr/bin:/bin`, nodeDir: bin };
  const manifest = manifestIn(home);
  const waitFor = async (check: () => boolean) => { for (let i = 0; i < 100 && !check(); i++) await new Promise((done) => setTimeout(done, 200)); return check(); };
  try {
    const report = installService({ project, manifest, start: true }, host);
    assert.equal(report.manager, 'launchd');
    assert.ok(await waitFor(() => existsSync(marker)), 'launchd started the agent');
    assert.equal(readFileSync(marker, 'utf8'), `run ${manifest}`);
    assert.ok(await waitFor(() => serviceStatus(project, host).active === 'active'));
    assert.equal(serviceStatus(project, host).enabled, 'enabled');

    // A changed plist on a running agent: install takes it down and loads it again, and it starts once more.
    const plist = join(home, 'Library', 'LaunchAgents', `operator.${project}.plist`);
    writeFileSync(plist, readFileSync(plist, 'utf8').replace('<integer>5</integer>', '<integer>6</integer>'));
    rmSync(marker);
    assert.equal(installService({ project, manifest, start: true }, host).unit, 'updated');
    assert.ok(await waitFor(() => existsSync(marker)), 'launchd started the reloaded agent');
    assert.ok(await waitFor(() => serviceStatus(project, host).active === 'active'));

    assert.equal(uninstallService(project, host).unitRemoved, true);
    assert.equal(serviceStatus(project, host).active, 'inactive');
  } finally {
    host.run('launchctl', ['bootout', `gui/${host.uid}/operator.${project}`]);
    rmSync(home, { recursive: true, force: true });
  }
});

/** Real directories under a fresh home, for the PATH tests: the cleaning keeps only directories that exist. */
function dirsIn(home: string, ...names: string[]): string[] {
  return names.map((name) => { const dir = join(home, name); mkdirSync(dir, { recursive: true }); return dir; });
}

test('install takes the PATH from the login shell, so a calling session\'s own directories and repeats never reach the service', () => {
  const host = fakeHost();
  const [session, local, tools, node] = dirsIn(host.home, '.agent/guard/5f2c', '.local/bin', 'tools', 'node/bin');
  const gone = join(host.home, 'gone');
  // The shell an agent session runs: its own guard directory in front, a repeat, a relative and a gone entry.
  const calling = [session, local, '/usr/bin', local, 'node_modules/.bin', gone, '/usr/bin'].join(':');
  const later = join(host.home, '.tool', 'bin');
  const login = [local, tools, '/usr/bin', tools, 'bin', later].join(':');
  const report = installService({ project: 'demo', manifest: manifestIn(host.home), start: true }, { ...host, path: calling, loginPath: () => login, nodeDir: node! });
  const text = readFileSync(envPath(host, 'demo'), 'utf8');
  assert.match(text, new RegExp(`^PATH=${[node, local, tools, '/usr/bin', later].join(':')}$`, 'm'), 'node first, then the login PATH once each, nothing else');
  assert.doesNotMatch(text, /guard/);
  assert.deepEqual(report.pathProblems, []);
  assert.equal(report.pathFrom, 'terminal');
});

test('without a login shell the calling PATH is cleaned of repeats and relative entries', () => {
  const host = fakeHost();
  const [a, b] = dirsIn(host.home, 'a', 'b');
  const later = join(host.home, 'not-yet');
  const path = servicePath({ path: `${a}:${b}:${a}::relative:${later}:/usr/bin`, loginPath: () => undefined, nodeDir: b! });
  assert.deepEqual(path, { path: `${a}:${b}:${later}:/usr/bin`, from: 'calling-shell' }, 'node\'s directory already on it keeps its place; one a tool creates later stays');
  assert.equal(servicePath({ path: undefined, loginPath: () => undefined, nodeDir: b! }), undefined, 'no PATH at all writes none');
  assert.equal(servicePath({ path: 'relative', loginPath: () => undefined, nodeDir: 'also-relative' }), undefined);
});

test('pathProblems names a gone, relative or repeated directory, and nothing in a clean PATH', () => {
  const [a] = dirsIn(join(root, `problems-${counter++}`), 'a');
  const gone = join(root, 'gone-dir');
  const later = join(root, 'created-later');
  assert.deepEqual(pathProblems(`${a}:/usr/bin`), []);
  assert.deepEqual(pathProblems(`${a}:${gone}:bin:${a}:`), [`${gone} does not exist`, 'bin is not an absolute directory', `${a} is listed more than once`]);
  assert.deepEqual(pathProblems(`${a}:${later}`, [a!, later]), [], 'a missing directory a new terminal names too is expected, not a problem');
  assert.deepEqual(pathProblems(''), ['it is empty, so jobs find no command by name']);
  assert.deepEqual(pathProblems('  '), ['it is empty, so jobs find no command by name']);
  let asked = 0;
  assert.deepEqual(pathProblems(`${a}:/usr/bin`, () => { asked++; return []; }), []);
  assert.equal(asked, 0, 'with no directory missing the shell is never asked');
  assert.deepEqual(pathProblems(`${gone}:${later}`, () => { asked++; return [later]; }), [`${gone} does not exist`]);
  assert.equal(asked, 1, 'and asked once however many are missing');
});

test('install asks the shell once, and status asks it only when a directory is missing', () => {
  const host = fakeHost();
  let asked = 0;
  const counting = { ...host, loginPath: () => { asked++; return `${join(host.home, 'opt-bin')}:${join(host.home, 'gone')}`; } };
  installService({ project: 'demo', manifest: manifestIn(host.home), start: false }, counting);
  assert.equal(asked, 1, 'writing the PATH and judging it share one answer');
  installService({ project: 'demo', manifest: manifestIn(host.home), start: false, refreshPath: true }, counting);
  assert.equal(asked, 2);
  asked = 0;
  writeFileSync(envPath(host, 'demo'), `PATH=${join(host.home, 'opt-bin')}:/usr/bin\n`);
  assert.deepEqual(serviceStatus('demo', counting).pathProblems, []);
  assert.equal(asked, 0, 'a PATH whose directories all exist never runs the user\'s profile');
});

test('a kept env file with a broken PATH is reported, and --refresh-path rewrites only its PATH line', () => {
  const host = fakeHost();
  const manifest = manifestIn(host.home);
  const [local] = dirsIn(host.home, '.local/bin');
  const gone = join(host.home, '.agent', 'guard', 'ended-session');
  mkdirSync(join(host.home, '.config', 'operator'), { recursive: true });
  writeFileSync(envPath(host, 'demo'), `OPERATOR_MANIFEST=/elsewhere.yaml\nPATH=${gone}:${local}:${local}\nOPERATOR_HOST=h1\n`);
  const fixed = { ...host, loginPath: () => `${local}:/usr/bin` };

  const kept = installService({ project: 'demo', manifest, start: false }, fixed);
  assert.equal(kept.env, 'kept');
  assert.deepEqual(kept.pathProblems, [`${gone} does not exist`, `${local} is listed more than once`]);
  assert.deepEqual(serviceStatus('demo', host).pathProblems, kept.pathProblems, 'status reports the same');

  const refreshed = installService({ project: 'demo', manifest, start: false, refreshPath: true }, fixed);
  assert.equal(refreshed.env, 'path-refreshed');
  assert.deepEqual(refreshed.pathProblems, []);
  assert.equal(readFileSync(envPath(host, 'demo'), 'utf8'), `OPERATOR_MANIFEST=/elsewhere.yaml\nOPERATOR_HOST=h1\nPATH=${local}:/usr/bin\n`);
  assert.equal(statSync(envPath(host, 'demo')).mode & 0o777, 0o600);
  assert.deepEqual(serviceStatus('demo', host).pathProblems, []);

  // A file written now is never "refreshed": the flag only touches a file that was already there.
  const other = fakeHost();
  assert.equal(installService({ project: 'demo', manifest: manifestIn(other.home), start: false, refreshPath: true }, other).env, 'written');
});

test('the login shell starts from the system PATH, not this process\'s, and a greeting from the profile does not matter', { skip: process.platform === 'win32' && 'a login shell is POSIX' }, () => {
  const home = join(root, `login-${counter++}`);
  const [bin, session] = dirsIn(home, 'bin', 'session-only');
  writeFileSync(join(home, '.profile'), `echo "welcome back"\nPATH="${bin}:$PATH"\nexport PATH\n`);
  const before = process.env['PATH'];
  process.env['PATH'] = `${session}:${before}`;
  try {
    const path = loginShellPath('/bin/sh', home);
    assert.ok(path !== undefined, 'the login shell answered');
    const entries = path.split(':');
    assert.equal(entries[0], bin, 'the profile\'s own directory is there');
    assert.ok(entries.includes('/usr/bin'));
    assert.ok(!entries.includes(session!), 'nothing of the calling PATH leaks in');
  } finally {
    process.env['PATH'] = before;
  }
  // A shell that will not start interactively is asked again as a login shell only.
  const picky = join(home, 'picky-sh');
  writeFileSync(picky, '#!/bin/sh\ncase "$1" in -i) exit 2;; esac\nexec /bin/sh "$@"\n', { mode: 0o755 });
  assert.equal(loginShellPath(picky, home)?.split(':')[0], bin);
  // A profile that waits - here a sleep, in life a prompt - is ended at the timeout, even interactive.
  writeFileSync(join(home, '.profile'), 'sleep 5\n');
  const started = Date.now();
  assert.equal(loginShellPath('/bin/sh', home, 300), undefined, 'a shell that does not answer in time gives no PATH');
  assert.ok(Date.now() - started < 3000, `both attempts ended at the timeout, took ${Date.now() - started}ms`);
  writeFileSync(join(home, '.profile'), 'exit 3\n');
  assert.equal(loginShellPath('/bin/sh', home), undefined, 'a login shell that fails gives no PATH');
  assert.equal(loginShellPath(join(home, 'no-such-shell'), home), undefined);
  assert.equal(loginShellPath(undefined, home), undefined);
  assert.equal(loginShellPath('sh', home), undefined, 'a SHELL that is not an absolute path is not run');
});
