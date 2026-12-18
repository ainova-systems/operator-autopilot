import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { promisify } from 'node:util';
import type { Herdr } from './herdr.ts';
import { TERMINAL_NAMES, type TerminalKind } from './terminal.ts';
import { isBranchName, packageFile } from './manifest.ts';
import { privilegeWarning, type Privilege } from './privilege.ts';
import { credentialsPath } from './service.ts';

const run = promisify(execFile);

export interface InitCheck { name: string; ok: boolean; required: boolean; detail: string }

/** Where the project keeps its state: on this host (`file`, the default), or in Ainoflow, which several hosts share. */
export type InitState = 'file' | 'ainoflow';

export interface InitDeps {
  herdr: Herdr;
  /** Which terminal `herdr` is: it names the check and what to install. herdr when left out. */
  terminal?: TerminalKind;
  /** The state the project starts on; the Ainoflow key is required only for `ainoflow`. */
  state?: InitState;
  /** Runs a program and answers its output; throws when it is missing or fails. */
  exec?: (file: string, args: string[]) => Promise<string>;
  env?: Record<string, string | undefined>;
  home?: string;
  /** The rights this user holds over the machine; agents should run without any. */
  privilege?: () => Privilege | undefined;
}

const defaultExec = async (file: string, args: string[]): Promise<string> => (await run(file, args, { timeout: 15_000 })).stdout.trim();

const NAME = /^[a-z][a-z0-9-]{0,62}$/;

/** A manifest name from a directory or host name: lower-case letters, digits and dashes, starting with a letter. */
export function manifestName(text: string, fallback: string): string {
  const name = text.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  if (NAME.test(name)) return name;
  return NAME.test(`${fallback}-${name}`) ? `${fallback}-${name}`.replace(/-+$/, '') : fallback;
}

/** The service's env file: settings only, which `operator service install` or any other tool may rewrite. */
export function envFileFor(project: string, home = homedir()): string {
  return join(home, '.config', 'operator', `${project}.env`);
}

/** The project's credentials file: its secrets, which only the user and the runtime touch. */
export function credentialsFileFor(project: string, home = homedir()): string {
  return credentialsPath(home, project);
}

const CREDENTIALS_HEADER = (project: string): string => `# Secrets of the operator project ${project}, readable only by you. Add each on its own line,
# such as AINOFLOW_API_KEY=<your key>. Never commit this file or paste a value into a chat.
`;

/**
 * Creates the project's credentials file, readable only by this user, when there is none. It never
 * holds a value until the person writes one; an existing file is left as it is. Answers whether it was created.
 */
export function ensureCredentialsFile(project: string, home = homedir()): boolean {
  const file = credentialsFileFor(project, home);
  if (existsSync(file)) return false;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, CREDENTIALS_HEADER(project), { mode: 0o600, flag: 'wx' });
  chmodSync(file, 0o600);
  return true;
}

const hasKey = (file: string): boolean => existsSync(file) && /^\s*AINOFLOW_API_KEY\s*=\s*\S/m.test(readFileSync(file, 'utf8'));

/**
 * The directories Claude Code would stop in with its trust question: those neither trusted nor below
 * a trusted folder, as Claude Code records them in its own configuration. The home folder's trust is
 * never recorded, so it counts for nothing here. Undefined when that configuration cannot be read.
 */
export function untrustedByClaude(dirs: string[], deps: { env?: Record<string, string | undefined>; home?: string } = {}): string[] | undefined {
  const env = deps.env ?? process.env;
  const home = deps.home ?? homedir();
  let projects: Record<string, { hasTrustDialogAccepted?: unknown } | undefined>;
  try {
    const config = JSON.parse(readFileSync(join(env['CLAUDE_CONFIG_DIR'] ?? home, '.claude.json'), 'utf8')) as { projects?: typeof projects };
    projects = config.projects ?? {};
  } catch {
    return undefined;
  }
  const trusted = (dir: string): boolean => {
    for (let current = dir; ; current = dirname(current)) {
      if (current !== home && projects[current]?.hasTrustDialogAccepted === true) return true;
      if (dirname(current) === current) return false;
    }
  };
  return dirs.filter((dir) => !trusted(dir));
}

/** The deepest folder holding every one of `dirs`: the one to trust once for all of them. */
export function commonFolder(dirs: string[]): string {
  const parts = dirs.map((dir) => dir.split(sep));
  const first = parts[0] ?? [];
  let length = 0;
  while (length < first.length && parts.every((other) => other[length] === first[length])) length += 1;
  return first.slice(0, length).join(sep) || sep;
}

/**
 * What to tell the person when Claude Code would ask to trust any of `dirs`: the one folder holding
 * them all to trust once - unless that is the home folder, whose trust is never recorded, or the disk.
 */
export function trustAdvice(dirs: string[], deps: { env?: Record<string, string | undefined>; home?: string } = {}): string | undefined {
  const untrusted = untrustedByClaude(dirs, deps);
  if (!untrusted || untrusted.length === 0) return undefined;
  const holder = commonFolder(dirs);
  const action = holder !== (deps.home ?? homedir()) && holder !== dirname(holder)
    ? `Run claude once in ${holder} and trust it; every folder below a trusted one is trusted too.`
    : 'Run claude once in each and trust it, or keep the checkout and its slots in one folder below your home folder and trust that.';
  return `Claude Code does not trust ${untrusted.join(', ')} yet: a run there waits on its trust question. ${action}`;
}

/**
 * What a project needs on this host before the runtime can run it. Required: a git checkout, the
 * terminal the manifest names - herdr or Herdr Core - (it holds every session), Claude Code (the root sessions run it), and the Ainoflow key when the
 * project keeps its state there.
 * Codex and intelligence are reported and never required.
 */
export async function preflight(dir: string, project: string, deps: InitDeps): Promise<InitCheck[]> {
  const exec = deps.exec ?? defaultExec;
  const env = deps.env ?? process.env;
  const has = async (file: string, args: string[]): Promise<string | undefined> => {
    try { return (await exec(file, args)).split('\n')[0] || 'installed'; } catch { return undefined; }
  };
  const checks: InitCheck[] = [];
  let top: string | undefined;
  try { top = await exec('git', ['-C', dir, 'rev-parse', '--show-toplevel']); } catch { top = undefined; }
  const same = top !== undefined && realpathSync(top) === realpathSync(dir);
  checks.push({ name: 'git checkout', required: true, ok: same, detail: same ? dir : top ? `run init at the checkout's root, ${top}` : 'run init at the root of a git checkout' });
  const node = Number(process.versions.node.split('.')[0]);
  checks.push({ name: 'node', required: true, ok: node >= 24, detail: `${process.versions.node}${node >= 24 ? '' : ' - Node 24 or later is needed'}` });
  const herdr = await deps.herdr.available();
  const terminal = deps.terminal ?? 'herdr';
  const install = terminal === 'hc'
    ? 'install Herdr Core (https://herdr.dev) so `hc ls` answers; it holds every session'
    : 'install herdr (https://herdr.dev) and start it with `herdr`; it holds every session';
  checks.push({ name: terminal, required: true, ok: herdr, detail: herdr ? `${TERMINAL_NAMES[terminal]} running` : install });
  const claude = await has('claude', ['--version']);
  checks.push({ name: 'claude', required: true, ok: claude !== undefined, detail: claude ?? 'install Claude Code and sign in; the root sessions run it' });
  const codex = await has('codex', ['--version']);
  checks.push({ name: 'codex', required: false, ok: codex !== undefined, detail: codex ?? 'not installed: operations can use Claude only' });
  const intelligence = await has('intelligence', ['--version']);
  checks.push({ name: 'intelligence', required: false, ok: intelligence !== undefined, detail: intelligence ?? 'not installed: recommended to keep shared skills and rules in step (npm install -g @ainova-systems/intelligence)' });
  const privilege = (deps.privilege ?? (() => undefined))();
  checks.push({ name: 'user', required: false, ok: privilege === undefined, detail: privilege ? privilegeWarning(privilege) : 'no administrator rights' });
  if (deps.state !== 'ainoflow') {
    checks.push({ name: 'state', required: true, ok: true, detail: 'on this host; a second host needs Ainoflow (operator init --state ainoflow)' });
    return checks;
  }
  const file = credentialsFileFor(project, deps.home);
  const legacy = envFileFor(project, deps.home);
  const inFile = hasKey(file);
  // A key from before the credentials file: it keeps working for a manifest that already names it.
  const inLegacy = !inFile && hasKey(legacy);
  const where = inLegacy ? legacy : file;
  const key = Boolean(env['AINOFLOW_API_KEY']) || inFile || inLegacy;
  const open = (inFile || inLegacy) && (statSync(where).mode & 0o077) !== 0;
  const move = `move the AINOFLOW_API_KEY line from ${legacy}, the service's env file a tool may rewrite, to ${file} (chmod 600) and set envFile: ~/.config/operator/${project}.credentials in operator.yaml`;
  const newManifest = !existsSync(join(dir, 'operator.yaml'));
  checks.push({
    name: 'state key',
    required: true,
    ok: key && !open && !(inLegacy && newManifest && !env['AINOFLOW_API_KEY']),
    detail: !key ? `put AINOFLOW_API_KEY=<your key> into ${file}, readable only by you (chmod 600); never paste it into a chat`
      : open ? `${where} is readable by others: chmod 600 ${where}`
        : inLegacy ? move
          : inFile ? `in ${file}` : 'in the environment',
  });
  return checks;
}

function template(name: string): string {
  return readFileSync(packageFile('templates', 'init', name), 'utf8');
}

/**
 * Writes the starter - the manifest, the starter discovery, the root sessions' instructions and the
 * task folder - leaving every file that already exists as it is. Answers the files written.
 */
const STATE_BLOCKS: Record<InitState, string> = {
  file: '# The state - queue, claims, leases - in a folder on this host. A second host needs Ainoflow, which\n# every host shares: docs/manifest.md > state.\nstate: { provider: file }',
  ainoflow: '# The state - queue, claims, leases - in Ainoflow, so more hosts can join; AINOFLOW_API_KEY, its key,\n# from the credentials file only this user can read, apart from the service\'s settings.\nstate: { provider: ainoflow }\nenvFile: ~/.config/operator/__PROJECT__.credentials\nenvKeys: [AINOFLOW_API_KEY]',
};

const TERMINAL_BLOCKS: Record<TerminalKind, string> = {
  hc: '# Watched runs and the root sessions open in Herdr Core terminals, labelled operator.project=__PROJECT__;\n# terminal: herdr places them in herdr tabs instead - docs/manifest.md > terminal.\nterminal: hc',
  herdr: '# Watched runs and the root sessions open in tabs of this herdr workspace - docs/manifest.md > terminal.\nterminal: herdr\nherdr:\n  workspace: __PROJECT__',
};

/**
 * The branch the starter names as its base: the one origin's HEAD points to, else the one the checkout
 * is on; undefined when neither is known.
 */
export async function starterBase(dir: string, exec: (file: string, args: string[]) => Promise<string> = defaultExec): Promise<string | undefined> {
  const answer = async (args: string[]): Promise<string> => { try { return await exec('git', ['-C', dir, ...args]); } catch { return ''; } };
  const remote = await answer(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (remote.startsWith('origin/') && isBranchName(remote.slice('origin/'.length))) return remote.slice('origin/'.length);
  const local = await answer(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return isBranchName(local) ? local : undefined;
}

function baseBlock(base: string | undefined): string {
  if (base !== undefined) return `# The branch every slot starts from, freshly fetched from origin. While the main checkout is on\n# another branch, the daemon starts no job: docs/manifest.md > base.\nbase: ${base}`;
  return '# No base: slots start from whatever branch the main checkout holds, and switching it changes that.\n# Name the branch work integrates into, such as base: main - docs/manifest.md > base.';
}

export async function scaffold(dir: string, project: string, state: InitState = 'file', exec?: (file: string, args: string[]) => Promise<string>, terminal: TerminalKind = 'hc'): Promise<string[]> {
  const base = await starterBase(dir, exec);
  const files: [string, string][] = [
    ['operator.yaml', template('operator.yaml').replace('__STATE__', STATE_BLOCKS[state]).replace('__BASE__', baseBlock(base)).replace('__TERMINAL__', TERMINAL_BLOCKS[terminal]).replaceAll('__PROJECT__', project).replaceAll('__DIR__', basename(dir))],
    [join('operator', 'discover.mjs'), template('discover.mjs')],
    [join('operator', 'root.md'), template('root.md')],
    [join('tasks', '.gitkeep'), ''],
  ];
  const written: string[] = [];
  for (const [path, text] of files) {
    const target = join(dir, path);
    if (existsSync(target)) continue;
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text);
    written.push(path);
  }
  return written;
}
