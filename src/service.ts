import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { OperatorError } from './errors.ts';

/**
 * `operator service` installs the daemon under the host's own user service manager: systemd on Linux,
 * launchd on macOS. Both read the same files, so everything else - `status --all`, the credentials
 * split - is the same on either.
 *
 * Linux: one systemd user template serves every project: `operator@<project>.service` reads
 * ~/.config/operator/<project>.env, which names the manifest and the PATH jobs start with. That file
 * holds settings only, so any tool may rewrite it; the project's secrets are in
 * ~/.config/operator/<project>.credentials, which only the user and the runtime touch.
 * The runtime releases its leader lease on SIGTERM and running jobs are detached, so
 * KillMode=process lets a stop or restart leave them running.
 */
export const SERVICE_UNIT = `# Installed by \`operator service install\`. One instance per project:
# operator@<project>.service reads ~/.config/operator/<project>.env.
[Unit]
Description=Operator runtime for %i
After=network-online.target herdr.service
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=%h/.config/operator/%i.env
ExecStart=/usr/bin/env operator run
Restart=always
RestartSec=5
# The daemon releases its leader lease on SIGTERM; running jobs are detached and keep running.
KillMode=process
TimeoutStopSec=30

[Install]
WantedBy=default.target
`;

/** The launchd label of a project's agent, the counterpart of the systemd instance name. */
export function launchdLabel(project: string): string {
  return `operator.${project}`;
}

/**
 * macOS: one LaunchAgent per project, ~/Library/LaunchAgents/operator.<project>.plist. launchd has no
 * environment file, so the agent sources ~/.config/operator/<project>.env in /bin/sh before it starts
 * `operator run`: a tool may rewrite that file and a restart picks it up, as with systemd. KeepAlive and
 * ThrottleInterval restart it like Restart=always and RestartSec=5; AbandonProcessGroup leaves running
 * jobs alone on a stop, like KillMode=process; ExitTimeOut is TimeoutStopSec.
 */
export function launchdPlist(project: string, envPath: string, logPath: string): string {
  const xml = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const args = ['/bin/sh', '-c', 'set -a; . "$0"; set +a; exec operator run', envPath];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Installed by \`operator service install\`. It reads ~/.config/operator/${xml(project)}.env. -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(launchdLabel(project))}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${xml(arg)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>ExitTimeOut</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>${xml(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(logPath)}</string>
</dict>
</plist>
`;
}

export interface CommandResult { code: number; stdout: string; stderr: string }
export type RunCommand = (command: string, args: string[]) => CommandResult;

export interface ServiceHost {
  platform: NodeJS.Platform;
  home: string;
  /** The PATH of the shell that ran the command: the fallback when the login shell gives none. */
  path: string | undefined;
  /** The PATH a new terminal of the user starts with, without the calling shell's additions; undefined when none answers. */
  loginPath: () => string | undefined;
  /** Where the node running this command lives, so the service finds the same node and the operator installed beside it. */
  nodeDir: string;
  user: string;
  /** The user's id: launchd addresses a user's agents as gui/<uid>. */
  uid: number;
  run: RunCommand;
}

export function systemHost(): ServiceHost {
  return {
    platform: process.platform,
    home: homedir(),
    path: process.env['PATH'],
    loginPath: () => loginShellPath(),
    nodeDir: dirname(process.execPath),
    user: process.env['USER'] ?? '',
    uid: process.getuid?.() ?? -1,
    run: (command, args) => {
      const result = spawnSync(command, args, { encoding: 'utf8' });
      if (result.error) return { code: 127, stdout: '', stderr: result.error.message };
      return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
    },
  };
}

const PATH_MARK = '__OPERATOR_LOGIN_PATH__';

/**
 * Asks the user's shell, started as for a new terminal, for the PATH it sets up, starting from the system's default PATH and
 * nothing else of this process's environment: a shell an agent CLI runs adds directories that live
 * only as long as its session, and a service that starts jobs with those finds them gone.
 */
export function loginShellPath(shell: string | undefined = process.env['SHELL'], home: string = homedir(), timeoutMs = 10_000): string | undefined {
  if (!shell || !isAbsolute(shell)) return undefined;
  const env: Record<string, string> = { PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', SHELL: shell, HOME: home };
  for (const name of ['USER', 'LOGNAME', 'LANG']) { const value = process.env[name]; if (value) env[name] = value; }
  const print = `printf '\\n${PATH_MARK}%s\\n' "$PATH"`;
  // Interactive first, so the PATH is the one the user's own terminal has, rc files included; a shell
  // that refuses or hangs that way is asked as a login shell only. An interactive shell ignores
  // SIGTERM, so a profile that waits - a prompt, a read from the terminal - is ended with SIGKILL.
  for (const flags of [['-i', '-l', '-c'], ['-l', '-c']]) {
    const result = spawnSync(shell, [...flags, print], { encoding: 'utf8', env, timeout: timeoutMs, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] });
    if (result.status !== 0 || typeof result.stdout !== 'string') continue;
    // A profile may print a greeting; the PATH is the marked line.
    const line = result.stdout.split('\n').find((text) => text.startsWith(PATH_MARK));
    if (line !== undefined && line.length > PATH_MARK.length) return line.slice(PATH_MARK.length);
  }
  return undefined;
}

function isDirectory(dir: string): boolean {
  try { return statSync(dir).isDirectory(); } catch { return false; }
}

/** Where a written PATH came from: a new terminal of the user, or - when no shell answered - the calling shell. */
export type PathSource = 'terminal' | 'calling-shell';

/**
 * The PATH a service's jobs start with: a new terminal's, else the calling shell's, with the directory
 * of this command's node in front when it is not already on it. Each absolute directory is kept once,
 * in its first place; one that does not exist yet stays, since a tool may create it later.
 */
export function servicePath(host: Pick<ServiceHost, 'path' | 'loginPath' | 'nodeDir'>): { path: string; from: PathSource } | undefined {
  const login = host.loginPath();
  const base = login ?? host.path;
  if (base === undefined) return undefined;
  const entries = cleanPath(base);
  if (isAbsolute(host.nodeDir) && isDirectory(host.nodeDir) && !entries.includes(host.nodeDir)) entries.unshift(host.nodeDir);
  return entries.length === 0 ? undefined : { path: entries.join(delimiter), from: login === undefined ? 'calling-shell' : 'terminal' };
}

/** A host that asks its shell at most once, however many times the PATH is wanted. */
function askingOnce<T extends Pick<ServiceHost, 'loginPath'>>(host: T): T {
  let asked = false;
  let answer: string | undefined;
  return { ...host, loginPath: () => { if (!asked) { answer = host.loginPath(); asked = true; } return answer; } };
}

function cleanPath(value: string): string[] {
  const kept: string[] = [];
  for (const dir of value.split(delimiter)) {
    if (isAbsolute(dir) && !kept.includes(dir)) kept.push(dir);
  }
  return kept;
}

/**
 * What is wrong with a PATH a service env file holds: a relative or repeated entry, or a directory
 * that does not exist and that a new terminal's PATH (`current`) does not name either - such as the
 * directory of an agent session that has ended. One the user's own PATH names is expected to appear.
 */
export function pathProblems(value: string, current: readonly string[] | (() => readonly string[]) = []): string[] {
  if (value.trim() === '') return ['it is empty, so jobs find no command by name'];
  // The new terminal's PATH is asked for only when a directory is missing: it runs the user's profile.
  let known: readonly string[] | undefined = typeof current === 'function' ? undefined : current;
  const named = (dir: string): boolean => (known ??= (current as () => readonly string[])()).includes(dir);
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const dir of value.split(delimiter)) {
    if (dir === '') continue;
    if (seen.has(dir)) problems.push(`${dir} is listed more than once`);
    else if (!isAbsolute(dir)) problems.push(`${dir} is not an absolute directory`);
    else if (!isDirectory(dir) && !named(dir)) problems.push(`${dir} does not exist`);
    seen.add(dir);
  }
  return problems;
}

function envPathProblems(file: string, host: Pick<ServiceHost, 'loginPath'>): string[] {
  const path = envFilePath(file);
  return path === undefined ? [] : pathProblems(path, () => (host.loginPath() ?? '').split(delimiter));
}

/** The PATH a service env file holds, or undefined when it names none or cannot be read. */
function envFilePath(file: string): string | undefined {
  try { return parseEnv(readFileSync(file, 'utf8'))['PATH']; } catch { return undefined; }
}

export type ServiceManager = 'systemd' | 'launchd';

/** The unit is the systemd template, or on macOS the project's own plist; the instance is the name its manager knows it by. */
export interface ServicePaths { unit: string; env: string; credentials: string; instance: string; log?: string }

export function servicePaths(home: string, project: string, manager: ServiceManager = 'systemd'): ServicePaths {
  if (manager === 'launchd') {
    return {
      unit: join(home, 'Library', 'LaunchAgents', `${launchdLabel(project)}.plist`),
      env: join(home, '.config', 'operator', `${project}.env`),
      credentials: credentialsPath(home, project),
      instance: launchdLabel(project),
      log: join(home, 'Library', 'Logs', 'operator', `${project}.log`),
    };
  }
  return {
    unit: join(home, '.config', 'systemd', 'user', 'operator@.service'),
    env: join(home, '.config', 'operator', `${project}.env`),
    credentials: credentialsPath(home, project),
    instance: `operator@${project}.service`,
  };
}

/** The project's credentials file: its secrets, kept apart from the service env file a tool may rewrite. */
export function credentialsPath(home: string, project: string): string {
  return join(home, '.config', 'operator', `${project}.credentials`);
}

/** Variables a service env file only ever holds as settings. */
const SETTINGS = new Set(['OPERATOR_MANIFEST', 'OPERATOR_ENV_FILE', 'OPERATOR_ENV_KEYS', 'OPERATOR_HOST', 'PATH']);

/**
 * The secrets an env file holds, by name and never by value: the Ainoflow key, the manifest's
 * `envKeys`, and any variable whose name says it is a key, token, secret or password.
 */
export function secretsIn(file: string, keys: readonly string[] = []): string[] {
  let names: string[];
  try { names = Object.keys(parseEnv(readFileSync(file, 'utf8'))); } catch { return []; }
  return names.filter((name) => !SETTINGS.has(name) && (name === 'AINOFLOW_API_KEY' || keys.includes(name) || /KEY|TOKEN|SECRET|PASSWORD/i.test(name))).sort();
}

/** How to move secrets out of a project's service env file into its credentials file. */
export function moveSecretsAdvice(paths: Pick<ServicePaths, 'env' | 'credentials'>, project: string, secrets: readonly string[]): string {
  return `${paths.env}, the service's env file, holds ${secrets.join(', ')}: a tool that rewrites the service configuration would lose ${secrets.length > 1 ? 'them' : 'it'}. Move ${secrets.length > 1 ? 'those lines' : 'that line'} to ${paths.credentials} (chmod 600) and point the manifest at it: envFile: ~/.config/operator/${project}.credentials`;
}

function checkProject(project: string): void {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(project)) {
    throw new OperatorError('SERVICE_NAME', 'a project name is lower-case letters, digits, dashes and underscores');
  }
}

/** Fails before anything is written when the host has no user service manager to install into. */
function requireManager(host: ServiceHost): ServiceManager {
  if (host.platform === 'darwin') {
    const probe = host.run('launchctl', ['print', `gui/${host.uid}`]);
    if (probe.code !== 0) {
      throw new OperatorError('SERVICE_UNSUPPORTED', `no launchd session of this user is reachable (launchctl print gui/${host.uid}: ${(probe.stderr || probe.stdout).trim().split('\n')[0] || `exit ${probe.code}`}); a LaunchAgent runs in the user's login session, so log in to this Mac's desktop once, or turn on automatic login, and run this again`);
    }
    return 'launchd';
  }
  if (host.platform !== 'linux') {
    throw new OperatorError('SERVICE_UNSUPPORTED', `operator service installs into systemd on Linux and launchd on macOS, and this is ${host.platform}; run \`operator run\` under the host's own service manager`);
  }
  const probe = host.run('systemctl', ['--user', 'show-environment']);
  if (probe.code !== 0) {
    throw new OperatorError('SERVICE_UNSUPPORTED', `no systemd user manager is reachable (systemctl --user: ${(probe.stderr || probe.stdout).trim() || `exit ${probe.code}`}); run \`operator run\` under the host's own service manager`);
  }
  return 'systemd';
}

function launchctl(host: ServiceHost, args: string[]): string {
  const result = host.run('launchctl', args);
  if (result.code !== 0) {
    throw new OperatorError('SERVICE_COMMAND', `launchctl ${args.join(' ')} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout.trim();
}

/**
 * Loads the agent. Right after a bootout launchd can still be taking the old one down and refuses the
 * load (`Bootstrap failed: 5: Input/output error`), so after one it tries again for up to five seconds.
 */
function bootstrap(host: ServiceHost, plist: string, afterBootout: boolean): void {
  const args = ['bootstrap', `gui/${host.uid}`, plist];
  for (let attempt = 1; afterBootout && attempt < 10; attempt++) {
    if (host.run('launchctl', args).code === 0) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
  launchctl(host, args);
}

/** Whether launchd has the agent loaded, and the state it reports for it. */
function launchdState(host: ServiceHost, label: string): { loaded: boolean; running: boolean } {
  const result = host.run('launchctl', ['print', `gui/${host.uid}/${label}`]);
  return { loaded: result.code === 0, running: result.code === 0 && /^\s*state = running$/m.test(result.stdout) };
}

/** A value as an env file line holds it: bare when plain, else in single quotes, which systemd, Node and sh all read. */
function envValue(name: string, value: string): string {
  if (/^[\w@%+=:,./-]*$/.test(value)) return value;
  if (value.includes("'") || value.includes('\n')) throw new OperatorError('SERVICE_ENV_VALUE', `${name} holds a quote or a line break, which the service env file cannot carry: ${JSON.stringify(value)}`);
  return `'${value}'`;
}

function systemctl(host: ServiceHost, args: string[]): string {
  const result = host.run('systemctl', ['--user', ...args]);
  if (result.code !== 0) {
    throw new OperatorError('SERVICE_COMMAND', `systemctl --user ${args.join(' ')} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout.trim();
}

function lingerEnabled(host: ServiceHost): boolean {
  if (!host.user) return false;
  const result = host.run('loginctl', ['show-user', host.user, '--property=Linger']);
  return result.code === 0 && result.stdout.trim() === 'Linger=yes';
}

export interface InstallOptions {
  project: string;
  manifest: string;
  envFile?: string;
  start: boolean;
  /** Rewrite the PATH line of an existing env file, and only that line. */
  refreshPath?: boolean;
}

export interface InstallReport {
  instance: string;
  unit: 'written' | 'updated' | 'unchanged';
  env: 'written' | 'kept' | 'path-refreshed';
  envPath: string;
  /** What is wrong with the PATH the env file now holds; a kept file keeps it until `--refresh-path`. */
  pathProblems: string[];
  /** Where a PATH written now came from; absent when none was written. */
  pathFrom?: PathSource;
  /** Secrets found in a kept env file, by name: they belong in the credentials file. */
  secrets: string[];
  started: boolean;
  /** systemd: whether the user's services run while they are logged out. Always false under launchd, whose agents run in the login session. */
  linger: boolean;
  manager: ServiceManager;
  /** launchd: the file the daemon's output goes to (systemd keeps it in the journal). */
  log?: string;
}

/**
 * Writes the template unit and the project's env file, then enables the instance. The env file holds
 * settings only - the manifest, the secrets file it names, the PATH - never a secret. An existing one
 * is kept as it is, and a secret found in it is reported so the owner moves it to the credentials file.
 */
export function installService(options: InstallOptions, given: ServiceHost = systemHost()): InstallReport {
  checkProject(options.project);
  const host = askingOnce(given);
  const manifest = resolve(options.manifest);
  if (!existsSync(manifest)) throw new OperatorError('SERVICE_MANIFEST', `no manifest at ${manifest}`);
  const envFile = options.envFile === undefined ? undefined : resolve(options.envFile);
  if (envFile !== undefined && !existsSync(envFile)) throw new OperatorError('SERVICE_ENV_FILE', `no env file at ${envFile}`);
  const manager = requireManager(host);
  const paths = servicePaths(host.home, options.project, manager);
  const wanted = manager === 'launchd' ? launchdPlist(options.project, paths.env, paths.log!) : SERVICE_UNIT;
  const current = existsSync(paths.unit) ? readFileSync(paths.unit, 'utf8') : undefined;
  const unit = current === undefined ? 'written' : current === wanted ? 'unchanged' : 'updated';
  if (unit !== 'unchanged') {
    mkdirSync(join(paths.unit, '..'), { recursive: true });
    writeFileSync(paths.unit, wanted);
  }
  if (paths.log) mkdirSync(join(paths.log, '..'), { recursive: true });

  let env: InstallReport['env'] = 'kept';
  let pathFrom: PathSource | undefined;
  if (!existsSync(paths.env)) {
    // Built only for a file written now: a kept one is the owner's, whatever its values would quote to.
    const lines = [`OPERATOR_MANIFEST=${envValue('OPERATOR_MANIFEST', manifest)}`];
    if (envFile !== undefined) lines.push(`OPERATOR_ENV_FILE=${envValue('OPERATOR_ENV_FILE', envFile)}`);
    const path = servicePath(host);
    pathFrom = path?.from;
    if (path) lines.push(`PATH=${envValue('PATH', path.path)}`);
    mkdirSync(join(paths.env, '..'), { recursive: true });
    writeFileSync(paths.env, `${lines.join('\n')}\n`, { mode: 0o600 });
    chmodSync(paths.env, 0o600);
    env = 'written';
  } else if (options.refreshPath) {
    const path = servicePath(host);
    pathFrom = path?.from;
    if (path) {
      // Only the PATH line changes; everything else in the file is the owner's.
      const kept = readFileSync(paths.env, 'utf8').split('\n').filter((line) => !/^\s*(export\s+)?PATH=/.test(line));
      while (kept.length > 0 && kept[kept.length - 1] === '') kept.pop();
      writeFileSync(paths.env, `${[...kept, `PATH=${envValue('PATH', path.path)}`].join('\n')}\n`, { mode: 0o600 });
      chmodSync(paths.env, 0o600);
      env = 'path-refreshed';
    }
  }
  const pathIssues = envPathProblems(paths.env, host);

  const secrets = env !== 'written' ? secretsIn(paths.env) : [];
  if (manager === 'launchd') {
    const target = `gui/${host.uid}/${paths.instance}`;
    // An earlier `launchctl disable` would keep the agent from loading, now and at the next login.
    launchctl(host, ['enable', target]);
    if (options.start) {
      const state = launchdState(host, paths.instance);
      // A loaded agent keeps the plist it was loaded with: a changed one is loaded again. Running jobs are detached and keep running.
      const reload = state.loaded && unit !== 'unchanged';
      if (reload) launchctl(host, ['bootout', target]);
      if (!state.loaded || reload) bootstrap(host, paths.unit, reload);
    }
    return { instance: paths.instance, unit, env, envPath: paths.env, pathProblems: pathIssues, ...(pathFrom ? { pathFrom } : {}), secrets, started: options.start, linger: false, manager, log: paths.log! };
  }
  systemctl(host, ['daemon-reload']);
  systemctl(host, options.start ? ['enable', '--now', paths.instance] : ['enable', paths.instance]);
  return { instance: paths.instance, unit, env, envPath: paths.env, pathProblems: pathIssues, ...(pathFrom ? { pathFrom } : {}), secrets, started: options.start, linger: lingerEnabled(host), manager };
}

export interface UninstallReport { instance: string; unitRemoved: boolean; envPath: string; manager: ServiceManager }

/**
 * Stops and disables the instance. The template unit goes only when no other project's instance is
 * still enabled (linked from default.target.wants, where WantedBy puts it), and the env file always
 * stays, because it is the owner's configuration.
 */
export function uninstallService(project: string, host: ServiceHost = systemHost()): UninstallReport {
  checkProject(project);
  const manager = requireManager(host);
  if (manager === 'launchd') {
    const paths = servicePaths(host.home, project, manager);
    if (launchdState(host, paths.instance).loaded) launchctl(host, ['bootout', `gui/${host.uid}/${paths.instance}`]);
    // Each project has a plist of its own, so it always goes.
    const unitRemoved = existsSync(paths.unit);
    if (unitRemoved) rmSync(paths.unit);
    return { instance: paths.instance, unitRemoved, envPath: paths.env, manager };
  }
  const paths = servicePaths(host.home, project);
  systemctl(host, ['disable', '--now', paths.instance]);
  const wants = join(host.home, '.config', 'systemd', 'user', 'default.target.wants');
  const stillEnabled = existsSync(wants) && readdirSync(wants).some((name) => name.startsWith('operator@') && name !== paths.instance);
  let unitRemoved = false;
  if (!stillEnabled && existsSync(paths.unit)) {
    rmSync(paths.unit);
    systemctl(host, ['daemon-reload']);
    unitRemoved = true;
  }
  return { instance: paths.instance, unitRemoved, envPath: paths.env, manager };
}

/** enabled and active in systemd's words on either manager: enabled, disabled or not-found; active or inactive. */
export interface StatusReport {
  instance: string; enabled: string; active: string; unit: boolean; env: boolean; linger: boolean; manager: ServiceManager;
  /** What is wrong with the PATH the env file holds: jobs start with it, so a gone directory is a tool they cannot find. */
  pathProblems: string[];
}

export function serviceStatus(project: string, host: ServiceHost = systemHost()): StatusReport {
  checkProject(project);
  const manager = requireManager(host);
  if (manager === 'launchd') {
    const paths = servicePaths(host.home, project, manager);
    const unit = existsSync(paths.unit);
    const overrides = host.run('launchctl', ['print-disabled', `gui/${host.uid}`]).stdout;
    // Older macOS prints "label" => true for a disabled agent, newer prints "label" => disabled.
    const disabled = new RegExp(`"${paths.instance.replace(/[.]/g, '\\.')}" => (true|disabled)`).test(overrides);
    return {
      instance: paths.instance,
      enabled: !unit ? 'not-found' : disabled ? 'disabled' : 'enabled',
      active: launchdState(host, paths.instance).running ? 'active' : 'inactive',
      unit,
      env: existsSync(paths.env),
      linger: false,
      manager,
      pathProblems: envPathProblems(paths.env, host),
    };
  }
  const paths = servicePaths(host.home, project);
  const query = (verb: string): string => host.run('systemctl', ['--user', verb, paths.instance]).stdout.trim() || 'unknown';
  return {
    instance: paths.instance,
    enabled: query('is-enabled'),
    active: query('is-active'),
    unit: existsSync(paths.unit),
    env: existsSync(paths.env),
    linger: lingerEnabled(host),
    manager,
    pathProblems: envPathProblems(paths.env, host),
  };
}
