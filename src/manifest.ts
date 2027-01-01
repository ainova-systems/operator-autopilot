import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { CONTRACT_VERSION, RESULT_STATUSES, type JsonObject, type ResultStatus } from './contract.ts';
import { parseCron, type CronSchedule } from './cron.ts';
import { parseDuration } from './duration.ts';
import { OperatorError } from './errors.ts';
import { TERMINALS, type TerminalKind } from './terminal.ts';

export type Placement = 'headless' | 'herdr';
export type Engine = 'claude' | 'codex' | 'command';

/** `perHost`: each host counts its own limit, e.g. a provider account that differs by host. */
export interface LimitPool { kind: 'limit'; name: string; limit: number; slotTtlMs: number; shared: boolean; perHost: boolean }
/**
 * A member whose working directory the runtime manages: a locked git worktree of the project's main
 * checkout, created when first needed and reset when its task changes; `clean` names the paths, relative
 * to the worktree, removed at that reset.
 */
export interface WorktreeSpec { clean: string[] }
/** `host`: the one host whose daemon runs this member; a member without one is every host's. */
/** `manual`: taken only by a job that names it, never handed out as a free member. */
/** `events`: new events of the branch checked out there are typed into the person's agent session (session-events.ts). */
export interface WorkspaceMember { name: string; cwd: string; herdr: string; host?: string; worktree?: WorktreeSpec; manual?: true; events?: 'session' }
/**
 * A `count` group whose members are managed worktrees: the template an on-demand slot is made from.
 * `cwd` and `herdr` keep their `{name}` placeholder.
 */
export interface WorkspaceGroup { prefix: string; cwd?: string; herdr?: string; host?: string; worktree: WorktreeSpec }
/** `hold: subject`: a member stays held for the subject whose run first took it until that subject ends (slot-holds.ts). */
export interface WorkspacePool { kind: 'workspaces'; name: string; members: WorkspaceMember[]; groups?: WorkspaceGroup[]; hold?: 'subject' }
export type PoolSpec = LimitPool | WorkspacePool;

export type TriggerSpec =
  | { kind: 'every'; index: number; intervalMs: number; run: string; subject: string; input: JsonObject }
  | { kind: 'cron'; index: number; schedule: CronSchedule; run: string; subject: string; input: JsonObject }
  | { kind: 'on'; index: number; name: string; run: string; subject: string; input: JsonObject };

/**
 * What runs and how its end is proven. A script and an agent end on their own; an interactive run
 * is an agent session a person can attend in a terminal, and its wrapper ends it once the result
 * file is written.
 */
export type OperationKind = 'script' | 'agent' | 'interactive';

export interface OperationSpec {
  name: string;
  kind: OperationKind;
  engine: Engine;
  /**
   * Explicit opt-in: new tasks may run on the other provider while their own is in a usage-limit
   * cooldown. `codex` serves a claude operation; `claude` serves a codex schema operation.
   */
  fallback?: 'codex' | 'claude';
  /** Internal effective operation: Codex must return the original Claude result contract. */
  contractResult?: boolean;
  /**
   * Internal effective operation: Claude answers with the structured output the schema requires,
   * which the runtime writes to the run's output.json as Codex would.
   */
  structuredOutput?: boolean;
  command?: string;
  skill?: string;
  agent?: string;
  prompt?: string;
  model?: string;
  args: string[];
  schema?: string;
  thread: 'per-subject' | 'none';
  pool?: string;
  /** A limit pool held alongside `pool`, e.g. an engine's concurrency while the run sits in a workspace. */
  limit?: string;
  /**
   * `read` places the run in a workspace member without holding it, so read-only runs may share a
   * member with each other and with the work they judge; it needs a member named by the request.
   */
  access: 'write' | 'read';
  placement: Placement;
  /** How long a herdr tab stays open after its run ends, so a person can read it; 0 closes it at once. */
  keepTabMs: number;
  /**
   * `per-job` opens a tab for each run and closes it after the run (or after `keepTab`). `per-subject`
   * keeps one tab per subject, operation and workspace member: later runs of the same operation for
   * the subject run in it, a claude run continues the same session, and the tab stays open until a
   * result names the subject in `endSubjects`.
   */
  tabs: 'per-job' | 'per-subject';
  timeoutMs: number;
  retries: number;
  retryDelayMs: number;
  then?: string;
  /** At most one run of this operation at a time in its workflow, e.g. a discovery script. */
  exclusive: boolean;
  env: Record<string, string>;
  /** Final result statuses that raise an owner notification. */
  notify: ResultStatus[];
}

export interface WorkflowSpec {
  name: string;
  enabled: boolean;
  timezone: string;
  triggers: TriggerSpec[];
  operations: Map<string, OperationSpec>;
  /** `start`: the operation a note starts on a subject that waits with no run (docs/notes.md). */
  notes?: { start: string };
}

/**
 * The project's root: the main checkout holding the manifest, where the runtime keeps the root sessions -
 * a communication session the person talks to, and a monitor that runs on the runtime's events.
 */
export interface RootSpec {
  args: string[];
  model?: string;
  /** A file of project-specific instructions both root sessions read, resolved against the manifest's directory. */
  instructions?: string;
  /** Undefined when `monitor: false`. */
  monitor?: { stuckAfterMs: number; timeoutMs: number };
}

export interface ControlSpec {
  /** A shell command run in the manifest's directory. */
  update: string;
  everyMs: number;
  timeoutMs: number;
}

/** The SHA-256 of a manifest's text, as `Manifest.digest` records it. */
export function manifestDigest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export const ROOT_WORKFLOW = 'root';
export const MONITOR_OPERATION = 'monitor';

export interface Manifest {
  contract: typeof CONTRACT_VERSION;
  path: string;
  root: string;
  project: string;
  envFile?: string;
  envKeys?: string[];
  state: {
    /** Required: `file` keeps the state on this host; `ainoflow` shares it, as several hosts need. */
    provider: 'ainoflow' | 'file';
    namespace: string;
    dir?: string;
    baseUrl: string;
    require: Record<string, number>;
  };
  runtime: {
    stateDir: string;
    tickMs: number;
    pollMs: number;
    leaseTtlMs: number;
    /** An interactive session idle this long without a result is nudged; 0 (`idleNudge: off`) turns it off. */
    idleNudgeMs: number;
    /**
     * How long a started task waits for its own provider's usage-limit reset before it starts afresh on
     * its operation's other engine, when that one is free; Infinity (`pinnedWait: off`) always waits.
     */
    pinnedWaitMs: number;
    /**
     * Whether an interactive run may ask the person in its own session and wait there. Off by default:
     * a run asks through its result (`needs-input`) and never holds its slot on an unseen dialog.
     */
    sessionQuestions: boolean;
    retentionMs: { done: number; noop: number; failed: number; waiting: number };
  };
  /** Where runs a person can watch are placed: Herdr Core, `hc` (the default), or herdr. */
  terminal: TerminalKind;
  /** The herdr workspace of the root sessions and of runs no workspaces pool places; the project's name by default. */
  herdr: { workspace: string };
  /** The host that runs the root sessions and every job no host's workspace binds. */
  primary?: string;
  /**
   * The branch managed slots start from, fetched fresh from origin, and the one the main checkout must
   * hold for the daemon to start jobs. Unset: slots start from whatever the main checkout holds.
   */
  base?: string;
  /** The `root` section: the root sessions' settings. `root` itself is the manifest's directory. */
  rootSessions?: RootSpec;
  /**
   * The `control` section: a command every daemon runs in the manifest's directory on its own host,
   * so the checkout it reads its manifest and scripts from stays current; a changed manifest restarts it.
   */
  control?: ControlSpec;
  /** The SHA-256 of the manifest text this object was read from, so a daemon can tell the file changed. */
  digest?: string;
  pools: Map<string, PoolSpec>;
  workflows: Map<string, WorkflowSpec>;
}

export class ManifestError extends OperatorError {
  readonly problems: string[];

  constructor(path: string, problems: string[]) {
    super('INVALID_MANIFEST', `${path}: ${problems.length} problem(s)\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.problems = problems;
  }
}

const NAME = /^[a-z][a-z0-9-]{0,62}$/;

/** A branch name git accepts in a ref, kept to the characters a manifest needs. */
export function isBranchName(value: string): boolean {
  return /^[A-Za-z0-9._/-]+$/.test(value) && !value.startsWith('-') && !value.startsWith('/') && !value.endsWith('/')
    && !value.endsWith('.') && !value.includes('..') && !value.includes('//') && !value.split('/').some((part) => part.startsWith('.') || part.endsWith('.lock'));
}
const ENGINES: readonly Engine[] = ['claude', 'codex', 'command'];
const KINDS: readonly OperationKind[] = ['script', 'agent', 'interactive'];
const DEFAULT_TIMEOUT_MS: Record<OperationKind, number> = { script: 15 * 60_000, agent: 4 * 3_600_000, interactive: 4 * 3_600_000 };
/** An agent's question or failure is the owner's to see; a script's result is routine. */
const DEFAULT_NOTIFY: Record<OperationKind, ResultStatus[]> = { script: [], agent: ['needs-input', 'failed'], interactive: ['needs-input', 'failed'] };
const DAY = 86_400_000;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function expandHome(path: string): string {
  return path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path;
}

class Reader {
  readonly problems: string[] = [];
  readonly warnings: string[] = [];

  problem(path: string, message: string): void {
    this.problems.push(`${path}: ${message}`);
  }

  string(obj: JsonObject, key: string, path: string, options: { required?: boolean; pattern?: RegExp } = {}): string | undefined {
    const value = obj[key];
    if (value === undefined) {
      if (options.required) this.problem(`${path}.${key}`, 'is required');
      return undefined;
    }
    if (typeof value !== 'string' || value === '') { this.problem(`${path}.${key}`, 'expected a non-empty string'); return undefined; }
    if (options.pattern && !options.pattern.test(value)) { this.problem(`${path}.${key}`, `${JSON.stringify(value)} must match ${options.pattern}`); return undefined; }
    return value;
  }

  duration(obj: JsonObject, key: string, path: string, fallback: number): number {
    if (obj[key] === undefined) return fallback;
    try { return parseDuration(obj[key], `${path}.${key}`); } catch (error) { this.problems.push((error as Error).message); return fallback; }
  }

  integer(obj: JsonObject, key: string, path: string, fallback: number, min: number): number {
    const value = obj[key];
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min) { this.problem(`${path}.${key}`, `expected an integer >= ${min}`); return fallback; }
    return value;
  }

  object(obj: JsonObject, key: string, path: string): JsonObject {
    const value = obj[key];
    if (value === undefined) return {};
    if (!isObject(value)) { this.problem(`${path}.${key}`, 'expected a mapping'); return {}; }
    return value;
  }

  unknownKeys(obj: JsonObject, allowed: readonly string[], path: string): void {
    for (const key of Object.keys(obj)) if (!allowed.includes(key)) this.problem(`${path}.${key}`, 'unknown field');
  }
}

/** The name this host goes by in a manifest's `host` fields: `OPERATOR_HOST`, else the machine's name. */
export function thisHost(): string {
  return process.env['OPERATOR_HOST'] || hostname();
}

/** The hosts a manifest's workspaces name, sorted; empty when it names none. */
export function declaredHosts(manifest: Pick<Manifest, 'pools'>): string[] {
  const hosts = [...manifest.pools.values()].flatMap((pool) => (pool.kind === 'workspaces' ? pool.members.flatMap((member) => (member.host === undefined ? [] : [member.host])) : []));
  return [...new Set(hosts)].sort();
}

/** Whether a manifest names hosts: then each host runs its own daemon and only its own members. */
export function namesHosts(manifest: Pick<Manifest, 'pools'>): boolean {
  return [...manifest.pools.values()].some((pool) => pool.kind === 'workspaces' && pool.members.some((member) => member.host !== undefined));
}

export function isLocal(member: WorkspaceMember, host: string): boolean {
  return member.host === undefined || member.host === host;
}

function readPools(reader: Reader, raw: JsonObject, root: string): Map<string, PoolSpec> {
  const pools = new Map<string, PoolSpec>();
  for (const [name, value] of Object.entries(raw)) {
    const path = `pools.${name}`;
    if (!NAME.test(name)) { reader.problem(path, 'pool names are lower-case letters, digits and dashes'); continue; }
    if (!isObject(value)) { reader.problem(path, 'expected a mapping'); continue; }
    reader.unknownKeys(value, ['limit', 'slotTtl', 'shared', 'perHost', 'workspaces', 'hold'], path);
    const hasLimit = value['limit'] !== undefined;
    const hasWorkspaces = value['workspaces'] !== undefined;
    if (hasLimit === hasWorkspaces) { reader.problem(path, 'set exactly one of limit or workspaces'); continue; }
    if (value['hold'] !== undefined && (hasLimit || value['hold'] !== 'subject')) reader.problem(`${path}.hold`, hasLimit ? 'hold applies to a workspaces pool' : 'expected subject');
    if (hasLimit) {
      const limit = reader.integer(value, 'limit', path, 1, 1);
      const slotTtlMs = reader.duration(value, 'slotTtl', path, 4 * 3_600_000);
      if (slotTtlMs > DAY) reader.problem(`${path}.slotTtl`, 'Guard slot leases cannot exceed 24h');
      for (const flag of ['shared', 'perHost']) if (value[flag] !== undefined && typeof value[flag] !== 'boolean') reader.problem(`${path}.${flag}`, 'expected true or false');
      if (value['shared'] === true && value['perHost'] === true) reader.problem(path, 'set at most one of shared or perHost');
      pools.set(name, { kind: 'limit', name, limit, slotTtlMs, shared: value['shared'] === true, perHost: value['perHost'] === true });
      continue;
    }
    const rawMembers = value['workspaces'];
    const members: WorkspaceMember[] = [];
    const groups: WorkspaceGroup[] = [];
    const entries: [string, unknown][] = Array.isArray(rawMembers) ? rawMembers.map((member) => [String(member), {}]) : isObject(rawMembers) ? Object.entries(rawMembers) : [];
    if (entries.length === 0) reader.problem(`${path}.workspaces`, 'expected a non-empty list or mapping of workspace names');
    for (const [member, spec] of entries) {
      const memberPath = `${path}.workspaces.${member}`;
      if (!NAME.test(member)) { reader.problem(memberPath, 'workspace names are lower-case letters, digits and dashes'); continue; }
      const memberSpec = isObject(spec) ? spec : {};
      if (spec !== null && spec !== undefined && !isObject(spec)) reader.problem(memberPath, 'expected a mapping with cwd and herdr');
      reader.unknownKeys(memberSpec, ['cwd', 'herdr', 'host', 'count', 'worktree', 'clean', 'manual', 'events'], memberPath);
      if (memberSpec['manual'] !== undefined && typeof memberSpec['manual'] !== 'boolean') reader.problem(`${memberPath}.manual`, 'expected true or false');
      const manual = memberSpec['manual'] === true;
      if (memberSpec['events'] !== undefined && memberSpec['events'] !== 'session') reader.problem(`${memberPath}.events`, 'expected session');
      else if (memberSpec['events'] === 'session' && !manual) reader.problem(`${memberPath}.events`, 'events: session needs manual: true, a slot a person works in by hand');
      const events = memberSpec['events'] === 'session';
      const cwd = reader.string(memberSpec, 'cwd', memberPath);
      const herdr = reader.string(memberSpec, 'herdr', memberPath);
      const host = reader.string(memberSpec, 'host', memberPath, { pattern: NAME });
      const worktree = readWorktree(reader, memberSpec, memberPath, cwd);
      // `count` makes the key a prefix: `d: { count: 3 }` is d1, d2 and d3, and {name} in cwd and
      // herdr stands for each one's name.
      const count = memberSpec['count'] === undefined ? undefined : reader.integer(memberSpec, 'count', memberPath, 1, 1);
      const names = count === undefined ? [member] : Array.from({ length: count }, (_, index) => `${member}${index + 1}`);
      for (const one of names) {
        if (members.some((existing) => existing.name === one)) { reader.problem(memberPath, `workspace ${one} is declared twice`); continue; }
        const fill = (text: string | undefined): string | undefined => text?.replaceAll('{name}', one);
        const dir = fill(cwd);
        const memberCwd = dir === undefined ? root : resolve(root, expandHome(dir));
        if (worktree && memberCwd === root) reader.problem(`${memberPath}.cwd`, 'a managed worktree is never the main checkout itself');
        members.push({ name: one, cwd: memberCwd, herdr: fill(herdr) ?? one, ...(host ? { host } : {}), ...(worktree ? { worktree } : {}), ...(manual ? { manual: true as const } : {}), ...(events ? { events: 'session' as const } : {}) });
      }
      // A group's members, and the on-demand slots made from it, each need a directory of their own.
      const varies = cwd !== undefined && resolve(root, expandHome(cwd.replaceAll('{name}', 'a1'))) !== resolve(root, expandHome(cwd.replaceAll('{name}', 'b2')));
      if (worktree && count !== undefined && !varies) reader.problem(`${memberPath}.cwd`, 'a group of managed worktrees needs {name} in its cwd, so each slot has its own directory');
      if (worktree && count !== undefined) groups.push({ prefix: member, ...(cwd ? { cwd } : {}), ...(herdr ? { herdr } : {}), ...(host ? { host } : {}), worktree });
    }
    for (const member of members) {
      // Two members on one host never share a managed worktree; on different hosts the same path is two directories.
      const near = (other: WorkspaceMember): boolean => other.host === undefined || member.host === undefined || other.host === member.host;
      if (member.worktree && members.some((other) => other !== member && other.cwd === member.cwd && near(other))) reader.problem(`${path}.workspaces.${member.name}.cwd`, `managed worktree ${member.cwd} is shared with another member`);
    }
    pools.set(name, { kind: 'workspaces', name, members, ...(groups.length > 0 ? { groups } : {}), ...(value['hold'] === 'subject' ? { hold: 'subject' as const } : {}) });
  }
  return pools;
}

/** `worktree: true` makes the member a managed worktree; `clean` lists what its reset removes. */
function readWorktree(reader: Reader, spec: JsonObject, path: string, cwd: string | undefined): WorktreeSpec | undefined {
  const flag = spec['worktree'];
  if (flag !== undefined && typeof flag !== 'boolean') reader.problem(`${path}.worktree`, 'expected true or false');
  const clean = spec['clean'] ?? [];
  // A clean path names something inside the worktree, never the worktree itself: `.` would remove it all.
  if (!Array.isArray(clean) || clean.some((entry) => typeof entry !== 'string' || isAbsolute(entry) || ['', '.'].includes(normalize(entry).replace(/[\\/]+$/, '')) || normalize(entry).split(/[\\/]/).some((part) => part === '..' || part === '.git'))) {
    reader.problem(`${path}.clean`, 'expected a list of paths inside the worktree (relative, not . itself, without .. or .git)');
  }
  if (flag !== true) {
    if (spec['clean'] !== undefined) reader.problem(`${path}.clean`, 'clean applies to a managed worktree; set worktree: true');
    return undefined;
  }
  if (cwd === undefined) reader.problem(`${path}.worktree`, 'a managed worktree needs its own cwd, apart from the main checkout');
  return { clean: Array.isArray(clean) ? clean.filter((entry): entry is string => typeof entry === 'string') : [] };
}

/**
 * The monitor the root runs on the runtime's events: an agent in the main checkout, one event at a
 * time. It runs headless: `claude -p` answers and exits, so a tab would show output nobody can talk
 * to; its output stays in the run's log and its notices reach the communication session.
 */
export function monitorOperation(rootSpec: RootSpec, instructionsFile: string): OperationSpec {
  const monitor = rootSpec.monitor ?? { stuckAfterMs: 2 * 3_600_000, timeoutMs: 3_600_000 };
  const project = rootSpec.instructions ? ` and this project's instructions in ${rootSpec.instructions}` : '';
  return {
    name: MONITOR_OPERATION,
    kind: 'agent',
    engine: 'claude',
    args: rootSpec.args,
    ...(rootSpec.model ? { model: rootSpec.model } : {}),
    prompt: `Follow the monitor instructions in ${instructionsFile}${project}. The event is in the operation input file {input}. Write the operation result (contract 1) to {result}.`,
    thread: 'none',
    access: 'write',
    placement: 'headless',
    keepTabMs: 0,
    tabs: 'per-job',
    timeoutMs: monitor.timeoutMs,
    retries: 0,
    retryDelayMs: 60_000,
    exclusive: true,
    env: {},
    notify: [],
  };
}

function readRoot(reader: Reader, raw: JsonObject, root: string): RootSpec | undefined {
  if (raw['root'] === undefined) return undefined;
  const spec = reader.object(raw, 'root', 'manifest');
  reader.unknownKeys(spec, ['args', 'model', 'instructions', 'monitor'], 'root');
  const args = spec['args'] ?? [];
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) reader.problem('root.args', 'expected a list of strings');
  const model = reader.string(spec, 'model', 'root');
  const instructions = reader.string(spec, 'instructions', 'root');
  let monitor: RootSpec['monitor'];
  if (spec['monitor'] !== false) {
    if (spec['monitor'] !== undefined && spec['monitor'] !== true && !isObject(spec['monitor'])) reader.problem('root.monitor', 'expected a mapping, true, or false to run no monitor');
    const monitorRaw = isObject(spec['monitor']) ? spec['monitor'] : {};
    reader.unknownKeys(monitorRaw, ['stuckAfter', 'timeout'], 'root.monitor');
    monitor = { stuckAfterMs: reader.duration(monitorRaw, 'stuckAfter', 'root.monitor', 2 * 3_600_000), timeoutMs: reader.duration(monitorRaw, 'timeout', 'root.monitor', 3_600_000) };
  }
  return {
    args: Array.isArray(args) ? args.map(String) : [],
    ...(model ? { model } : {}),
    ...(instructions ? { instructions: resolve(root, expandHome(instructions)) } : {}),
    ...(monitor ? { monitor } : {}),
  };
}

/** Where the runtime's own root instructions live: beside src/ and dist/ in the package. */
export function packageFile(...parts: string[]): string {
  return fileURLToPath(new URL(['..', ...parts].join('/'), import.meta.url));
}

function readOperation(reader: Reader, name: string, value: unknown, path: string): OperationSpec | undefined {
  if (!NAME.test(name)) { reader.problem(path, 'operation names are lower-case letters, digits and dashes'); return undefined; }
  if (!isObject(value)) { reader.problem(path, 'expected a mapping'); return undefined; }
  reader.unknownKeys(value, ['kind', 'engine', 'command', 'skill', 'agent', 'prompt', 'model', 'args', 'schema', 'thread', 'pool', 'placement', 'timeout', 'retries', 'retryDelay', 'then', 'exclusive', 'env', 'notify', 'limit', 'access', 'keepTab', 'tabs', 'fallback'], path);
  const kind = value['kind'] as OperationKind;
  if (!KINDS.includes(kind)) { reader.problem(`${path}.kind`, `expected one of ${KINDS.join(', ')}`); return undefined; }
  const engineValue = value['engine'] ?? (kind === 'script' ? 'command' : undefined);
  if (typeof engineValue !== 'string' || !ENGINES.includes(engineValue as Engine)) { reader.problem(`${path}.engine`, `expected one of ${ENGINES.join(', ')}`); return undefined; }
  const engine = engineValue as Engine;
  const fallback = value['fallback'];
  if (fallback !== undefined && fallback !== 'codex' && fallback !== 'claude') reader.problem(`${path}.fallback`, 'expected codex (for a claude operation) or claude (for a codex schema operation)');
  if (fallback === 'codex' && engine !== 'claude') reader.problem(`${path}.fallback`, 'only claude operations may opt into fallback: codex');
  // Claude stands in only where the runtime collects the answer itself: a codex agent with a schema.
  if (fallback === 'claude' && (engine !== 'codex' || kind !== 'agent' || value['schema'] === undefined)) reader.problem(`${path}.fallback`, 'only codex agent operations with a schema may opt into fallback: claude');
  if (kind === 'script' && engine !== 'command') reader.problem(`${path}.engine`, 'a script runs its command; engines are for agents');
  if (kind === 'interactive' && engine === 'codex') reader.problem(`${path}.engine`, 'an interactive operation runs claude or a command; codex runs as an agent');

  const command = reader.string(value, 'command', path, { required: engine === 'command' });
  const skill = reader.string(value, 'skill', path);
  const agent = reader.string(value, 'agent', path);
  const prompt = reader.string(value, 'prompt', path);
  const model = reader.string(value, 'model', path);
  const schema = reader.string(value, 'schema', path);
  const pool = reader.string(value, 'pool', path);
  const limit = reader.string(value, 'limit', path);
  const access = value['access'] ?? 'write';
  if (access !== 'write' && access !== 'read') reader.problem(`${path}.access`, 'expected write or read');
  const then = reader.string(value, 'then', path);
  if (engine === 'claude' && !skill && !prompt) reader.problem(path, 'a claude operation needs skill or prompt');
  if (engine === 'codex' && !agent && !prompt) reader.problem(path, 'a codex operation needs agent or prompt');
  if (engine !== 'codex' && (schema || value['thread'] !== undefined)) reader.problem(path, 'schema and thread apply to codex operations only');
  if (then && !(engine === 'codex' && schema)) reader.problem(`${path}.then`, 'then is for codex schema operations, which cannot write a result file; other operations request next themselves');

  const args = value['args'] ?? [];
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) reader.problem(`${path}.args`, 'expected a list of strings');
  if (fallback === 'codex' && Array.isArray(args) && args.every((arg) => typeof arg === 'string')) {
    for (let index = 0; index < args.length; index += 1) {
      const arg = String(args[index]);
      if (arg === '--verbose' || arg === '--include-partial-messages') continue;
      const [flag, inline] = arg.split('=', 2);
      if (flag === '--output-format') { if (inline === undefined) index += 1; continue; }
      if (flag === '--permission-mode') {
        const mode = inline ?? args[++index];
        if (mode === 'auto' || mode === 'default' || mode === 'acceptEdits' || mode === 'plan' && access === 'read') continue;
      }
      reader.problem(`${path}.fallback`, `cannot translate Claude argument ${arg}; use a compatible prompt and declared access before enabling fallback`);
      break;
    }
  }
  const thread = value['thread'] ?? 'none';
  if (thread !== 'per-subject' && thread !== 'none') reader.problem(`${path}.thread`, 'expected per-subject or none');
  const placement = value['placement'] ?? 'headless';
  if (placement !== 'headless' && placement !== 'herdr') reader.problem(`${path}.placement`, 'expected headless or herdr');
  if (value['keepTab'] !== undefined && placement === 'headless') reader.problem(`${path}.keepTab`, 'keepTab keeps a herdr tab open; the placement is headless');
  const tabs = value['tabs'] ?? 'per-job';
  if (tabs !== 'per-job' && tabs !== 'per-subject') reader.problem(`${path}.tabs`, 'expected per-job or per-subject');
  if (tabs === 'per-subject' && placement !== 'herdr') reader.problem(`${path}.tabs`, 'a per-subject tab is a herdr tab; the placement is headless');
  if (tabs === 'per-subject' && value['keepTab'] !== undefined) reader.problem(`${path}.keepTab`, 'a per-subject tab stays open until its subject ends; keepTab applies to per-job tabs');
  if (kind === 'interactive' && placement === 'headless') reader.problem(`${path}.placement`, 'an interactive operation needs a terminal placement (herdr); without one reachable it runs as an agent');
  // Only the project's operations are read here; the root sessions' monitor is the runtime's own unattended run.
  if (kind === 'agent' && engine === 'claude' && placement === 'herdr') reader.warnings.push(`${path}: kind agent with engine claude in a herdr tab shows claude -p output nobody can talk to; use kind: interactive for work a person should steer`);
  const notify = value['notify'] ?? DEFAULT_NOTIFY[kind];
  if (!Array.isArray(notify) || notify.some((status) => !RESULT_STATUSES.includes(status as ResultStatus))) reader.problem(`${path}.notify`, `expected a list of result statuses (${RESULT_STATUSES.join(', ')})`);
  const env = reader.object(value, 'env', path);
  for (const [key, envValue] of Object.entries(env)) if (typeof envValue !== 'string') reader.problem(`${path}.env.${key}`, 'expected a string');
  if (value['exclusive'] !== undefined && typeof value['exclusive'] !== 'boolean') reader.problem(`${path}.exclusive`, 'expected true or false');

  return {
    name,
    kind,
    engine,
    ...(fallback === 'codex' && engine === 'claude' ? { fallback: 'codex' as const } : {}),
    ...(fallback === 'claude' && engine === 'codex' && kind === 'agent' && schema ? { fallback: 'claude' as const } : {}),
    args: Array.isArray(args) ? args.map(String) : [],
    thread: thread === 'per-subject' ? 'per-subject' : 'none',
    placement: placement === 'herdr' ? 'herdr' : 'headless',
    keepTabMs: reader.duration(value, 'keepTab', path, 0),
    tabs: tabs === 'per-subject' ? 'per-subject' : 'per-job',
    timeoutMs: reader.duration(value, 'timeout', path, DEFAULT_TIMEOUT_MS[kind]),
    retries: reader.integer(value, 'retries', path, 0, 0),
    retryDelayMs: reader.duration(value, 'retryDelay', path, 60_000),
    exclusive: value['exclusive'] === true,
    env: env as Record<string, string>,
    notify: Array.isArray(notify) ? notify.filter((status): status is ResultStatus => RESULT_STATUSES.includes(status as ResultStatus)) : [],
    ...(command ? { command } : {}),
    ...(skill ? { skill } : {}),
    ...(agent ? { agent } : {}),
    ...(prompt ? { prompt } : {}),
    ...(model ? { model } : {}),
    ...(schema ? { schema } : {}),
    ...(pool ? { pool } : {}),
    ...(limit ? { limit } : {}),
    access: access === 'read' ? 'read' : 'write',
    ...(then ? { then } : {}),
  };
}

function readWorkflow(reader: Reader, name: string, value: unknown, pools: Map<string, PoolSpec>): WorkflowSpec | undefined {
  const path = `workflows.${name}`;
  if (!NAME.test(name)) { reader.problem(path, 'workflow names are lower-case letters, digits and dashes'); return undefined; }
  if (!isObject(value)) { reader.problem(path, 'expected a mapping'); return undefined; }
  reader.unknownKeys(value, ['enabled', 'timezone', 'triggers', 'operations', 'notes'], path);
  if (value['enabled'] !== undefined && typeof value['enabled'] !== 'boolean') reader.problem(`${path}.enabled`, 'expected true or false');
  const enabled = value['enabled'] !== false;
  const timezone = reader.string(value, 'timezone', path) ?? 'UTC';
  try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }); } catch { reader.problem(`${path}.timezone`, `unknown time zone ${JSON.stringify(timezone)}`); }

  const operations = new Map<string, OperationSpec>();
  for (const [opName, opValue] of Object.entries(reader.object(value, 'operations', path))) {
    const op = readOperation(reader, opName, opValue, `${path}.operations.${opName}`);
    if (op) operations.set(opName, op);
  }
  // A disabled workflow is a sketch: its dangling references are reported as warnings, not errors.
  const reference = (where: string, message: string): void => {
    if (enabled) reader.problem(where, message); else reader.warnings.push(`${where}: ${message} (workflow disabled)`);
  };
  for (const op of operations.values()) {
    const opPath = `${path}.operations.${op.name}`;
    if (op.pool && !pools.has(op.pool)) reference(`${opPath}.pool`, `unknown pool ${JSON.stringify(op.pool)}`);
    if (op.then && !operations.has(op.then)) reference(`${opPath}.then`, `unknown operation ${JSON.stringify(op.then)}`);
    const pool = op.pool ? pools.get(op.pool) : undefined;
    if (op.limit && !pools.has(op.limit)) reference(`${opPath}.limit`, `unknown pool ${JSON.stringify(op.limit)}`);
    const limitPool = op.limit ? pools.get(op.limit) : undefined;
    if (limitPool && limitPool.kind !== 'limit') reference(`${opPath}.limit`, `pool ${limitPool.name} is a workspaces pool; limit names a limit pool`);
    if (op.access === 'read' && pool?.kind !== 'workspaces') reference(`${opPath}.access`, 'read access places a run in a workspace member; pool must name a workspaces pool');
    // Guard slots cannot be renewed: the run must end (the wrapper kills it at its timeout) before its slot expires.
    for (const held of [pool, limitPool]) {
      if (held?.kind === 'limit' && op.timeoutMs > held.slotTtlMs) {
        reference(`${opPath}.timeout`, `${op.timeoutMs / 1000}s exceeds pool ${held.name} slotTtl ${held.slotTtlMs / 1000}s; a run could outlive its slot`);
      }
    }
  }

  const triggers: TriggerSpec[] = [];
  const rawTriggers = value['triggers'] ?? [];
  if (!Array.isArray(rawTriggers)) reader.problem(`${path}.triggers`, 'expected a list');
  else rawTriggers.forEach((trigger: unknown, index: number) => {
    const triggerPath = `${path}.triggers[${index}]`;
    if (!isObject(trigger)) { reader.problem(triggerPath, 'expected a mapping'); return; }
    reader.unknownKeys(trigger, ['every', 'cron', 'on', 'run', 'subject', 'input'], triggerPath);
    const kinds = ['every', 'cron', 'on'].filter((key) => trigger[key] !== undefined);
    if (kinds.length !== 1) { reader.problem(triggerPath, 'set exactly one of every, cron or on'); return; }
    const run = reader.string(trigger, 'run', triggerPath, { required: true });
    if (!run) return;
    if (!operations.has(run)) reference(`${triggerPath}.run`, `unknown operation ${JSON.stringify(run)}`);
    const subject = typeof trigger['subject'] === 'string' ? trigger['subject'] : '';
    const input = reader.object(trigger, 'input', triggerPath);
    if (trigger['every'] !== undefined) {
      triggers.push({ kind: 'every', index, intervalMs: reader.duration(trigger, 'every', triggerPath, 300_000), run, subject, input });
    } else if (trigger['cron'] !== undefined) {
      const expression = reader.string(trigger, 'cron', triggerPath);
      if (!expression) return;
      try { triggers.push({ kind: 'cron', index, schedule: parseCron(expression, timezone), run, subject, input }); } catch (error) { reader.problem(`${triggerPath}.cron`, (error as Error).message); }
    } else {
      const on = reader.string(trigger, 'on', triggerPath, { pattern: NAME });
      if (on) triggers.push({ kind: 'on', index, name: on, run, subject, input });
    }
  });
  const notesRaw = reader.object(value, 'notes', path);
  reader.unknownKeys(notesRaw, ['start'], `${path}.notes`);
  const start = reader.string(notesRaw, 'start', `${path}.notes`);
  if (start && !operations.has(start)) reference(`${path}.notes.start`, `unknown operation ${JSON.stringify(start)}`);
  return { name, enabled, timezone, triggers, operations, ...(start ? { notes: { start } } : {}) };
}

export interface LoadedManifest { manifest: Manifest; warnings: string[] }

/** Reads and validates a manifest. Every problem is reported at once, each with its field path. */
export function parseManifest(text: string, path: string): LoadedManifest {
  const reader = new Reader();
  let raw: unknown;
  try { raw = parseYaml(text); } catch (error) { throw new ManifestError(path, [`not valid YAML: ${(error as Error).message}`]); }
  if (!isObject(raw)) throw new ManifestError(path, ['expected a YAML mapping at the top level']);
  const root = dirname(resolve(path));
  reader.unknownKeys(raw, ['contract', 'project', 'envFile', 'envKeys', 'state', 'runtime', 'terminal', 'herdr', 'primary', 'base', 'root', 'control', 'pools', 'workflows'], 'manifest');
  if (raw['contract'] !== CONTRACT_VERSION) reader.problem('contract', `this runtime speaks contract ${CONTRACT_VERSION}, the manifest says ${JSON.stringify(raw['contract'])}`);
  const project = reader.string(raw, 'project', 'manifest', { required: true, pattern: NAME }) ?? 'invalid';
  // OPERATOR_ENV_FILE / OPERATOR_ENV_KEYS supply the env file when the manifest names none, so a
  // host can point at its own secrets without committing a machine path.
  const envFile = reader.string(raw, 'envFile', 'manifest') ?? process.env['OPERATOR_ENV_FILE'];
  const envKeys = raw['envKeys'] ?? process.env['OPERATOR_ENV_KEYS']?.split(',').map((key) => key.trim()).filter(Boolean);
  if (envKeys !== undefined && (!Array.isArray(envKeys) || envKeys.some((key) => typeof key !== 'string'))) reader.problem('envKeys', 'expected a list of variable names');

  const stateRaw = reader.object(raw, 'state', 'manifest');
  reader.unknownKeys(stateRaw, ['provider', 'namespace', 'dir', 'baseUrl', 'require'], 'state');
  const provider = stateRaw['provider'];
  if (provider === undefined) reader.problem('state.provider', 'name where the state lives: state: { provider: file } keeps it on this host, state: { provider: ainoflow } shares it between hosts');
  else if (provider !== 'ainoflow' && provider !== 'file') reader.problem('state.provider', 'expected ainoflow or file');
  const dir = reader.string(stateRaw, 'dir', 'state');
  const requireRaw = reader.object(stateRaw, 'require', 'state');
  const require: Record<string, number> = {};
  for (const [key, value] of Object.entries(requireRaw)) {
    if (typeof value !== 'number' || value < 0) reader.problem(`state.require.${key}`, 'expected a number >= 0'); else require[key] = value;
  }

  const runtimeRaw = reader.object(raw, 'runtime', 'manifest');
  reader.unknownKeys(runtimeRaw, ['stateDir', 'tick', 'poll', 'leaseTtl', 'idleNudge', 'pinnedWait', 'sessionQuestions', 'retention'], 'runtime');
  if (runtimeRaw['sessionQuestions'] !== undefined && typeof runtimeRaw['sessionQuestions'] !== 'boolean') reader.problem('runtime.sessionQuestions', 'expected true or false');
  const retentionRaw = reader.object(runtimeRaw, 'retention', 'runtime');
  reader.unknownKeys(retentionRaw, ['done', 'noop', 'failed', 'waiting'], 'runtime.retention');
  const stateDir = reader.string(runtimeRaw, 'stateDir', 'runtime');
  const stateHome = process.env['XDG_STATE_HOME'] ?? join(homedir(), '.local', 'state');

  const herdrRaw = reader.object(raw, 'herdr', 'manifest');
  reader.unknownKeys(herdrRaw, ['workspace'], 'herdr');
  const terminalRaw = raw['terminal'] ?? 'hc';
  if (!(TERMINALS as readonly unknown[]).includes(terminalRaw)) reader.problem('terminal', `expected ${TERMINALS.join(' or ')}`);
  const terminal: TerminalKind = terminalRaw === 'herdr' ? 'herdr' : 'hc';
  // The herdr workspace of the root sessions and unpooled runs; on Herdr Core, which has no workspaces,
  // only a label on the runtime's terminals. The project's name by default.
  const herdrWorkspace = reader.string(herdrRaw, 'workspace', 'herdr') ?? project;

  const pools = readPools(reader, reader.object(raw, 'pools', 'manifest'), root);
  const workflows = new Map<string, WorkflowSpec>();
  for (const [name, value] of Object.entries(reader.object(raw, 'workflows', 'manifest'))) {
    const workflow = readWorkflow(reader, name, value, pools);
    if (workflow) workflows.set(name, workflow);
  }
  if (workflows.size === 0) reader.problem('workflows', 'define at least one workflow');

  const primary = reader.string(raw, 'primary', 'manifest', { pattern: NAME });
  let base = reader.string(raw, 'base', 'manifest');
  if (base !== undefined && !isBranchName(base)) { reader.problem('base', `${JSON.stringify(base)} is not a branch name, such as main or dev`); base = undefined; }
  const hosts = declaredHosts({ pools });
  if (primary && hosts.length > 0 && !hosts.includes(primary)) reader.problem('primary', `${JSON.stringify(primary)} is not a host any workspace names (${hosts.join(', ')})`);
  const rootSpec = readRoot(reader, raw, root);
  if (rootSpec) {
    if (hosts.length > 0 && !primary) reader.problem('root', 'a manifest that names hosts names its primary, the one host that runs the root sessions');
    if (workflows.has(ROOT_WORKFLOW)) reader.problem(`workflows.${ROOT_WORKFLOW}`, 'the root workflow belongs to the runtime once root is set; rename this workflow');
    else if (rootSpec.monitor) {
      workflows.set(ROOT_WORKFLOW, { name: ROOT_WORKFLOW, enabled: true, timezone: 'UTC', triggers: [], operations: new Map([[MONITOR_OPERATION, monitorOperation(rootSpec, packageFile('templates', 'root', 'monitor.md'))]]) });
    }
  }

  const control = readControl(reader, raw);

  const namespace = reader.string(stateRaw, 'namespace', 'state', { pattern: /^[a-z][a-z0-9-]{0,62}$/ }) ?? `op-${project}`;
  const manifest: Manifest = {
    contract: CONTRACT_VERSION,
    path: resolve(path),
    root,
    project,
    ...(envFile ? { envFile: resolve(root, expandHome(envFile)) } : {}),
    ...(Array.isArray(envKeys) ? { envKeys: envKeys.map(String) } : {}),
    state: {
      provider: provider === 'ainoflow' ? 'ainoflow' : 'file',
      namespace,
      baseUrl: reader.string(stateRaw, 'baseUrl', 'state') ?? 'https://api.ainoflow.io',
      require,
      // One folder for every project of this user, so a `shared` pool is counted across them as on Ainoflow.
      ...(provider === 'ainoflow' ? (dir ? { dir: resolve(root, expandHome(dir)) } : {}) : { dir: dir ? resolve(root, expandHome(dir)) : join(stateHome, 'operator', '_state') }),
    },
    runtime: {
      stateDir: stateDir ? resolve(root, expandHome(stateDir)) : join(stateHome, 'operator', project),
      tickMs: reader.duration(runtimeRaw, 'tick', 'runtime', 5_000),
      pollMs: reader.duration(runtimeRaw, 'poll', 'runtime', 10_000),
      leaseTtlMs: reader.duration(runtimeRaw, 'leaseTtl', 'runtime', 120_000),
      idleNudgeMs: runtimeRaw['idleNudge'] === 'off' ? 0 : reader.duration(runtimeRaw, 'idleNudge', 'runtime', 20 * 60_000),
      pinnedWaitMs: runtimeRaw['pinnedWait'] === 'off' ? Infinity : reader.duration(runtimeRaw, 'pinnedWait', 'runtime', 60 * 60_000),
      sessionQuestions: runtimeRaw['sessionQuestions'] === true,
      retentionMs: {
        done: reader.duration(retentionRaw, 'done', 'runtime.retention', 14 * DAY),
        noop: reader.duration(retentionRaw, 'noop', 'runtime.retention', DAY),
        failed: reader.duration(retentionRaw, 'failed', 'runtime.retention', 30 * DAY),
        waiting: reader.duration(retentionRaw, 'waiting', 'runtime.retention', 30 * DAY),
      },
    },
    terminal,
    herdr: { workspace: herdrWorkspace },
    ...(primary ? { primary } : {}),
    ...(base ? { base } : {}),
    ...(rootSpec ? { rootSessions: rootSpec } : {}),
    ...(control ? { control } : {}),
    digest: manifestDigest(text),
    pools,
    workflows,
  };
  // Checked last, so a bad runtime or state value is reported instead of silently defaulted.
  if (reader.problems.length > 0) throw new ManifestError(path, reader.problems);
  if (!manifest.runtime.sessionQuestions) for (const [workflow, spec] of manifest.workflows) for (const op of spec.operations.values()) {
    const planMode = op.args.some((arg, index) => arg === '--permission-mode=plan' || (arg === '--permission-mode' && op.args[index + 1] === 'plan'));
    if (op.kind === 'interactive' && op.engine === 'claude' && planMode) reader.warnings.push(`workflows.${workflow}.operations.${op.name}: starts in plan mode, which an interactive run cannot leave while runtime.sessionQuestions is off; set it to true or start in another permission mode`);
  }
  return { manifest, warnings: reader.warnings };
}

/** The `control` section, or undefined when the manifest has none. */
function readControl(reader: Reader, raw: JsonObject): ControlSpec | undefined {
  if (raw['control'] === undefined) return undefined;
  const controlRaw = reader.object(raw, 'control', 'manifest');
  reader.unknownKeys(controlRaw, ['update', 'every', 'timeout'], 'control');
  const update = reader.string(controlRaw, 'update', 'control', { required: true });
  const everyMs = reader.duration(controlRaw, 'every', 'control', 5 * 60_000);
  const timeoutMs = reader.duration(controlRaw, 'timeout', 'control', 10 * 60_000);
  return update === undefined ? undefined : { update, everyMs, timeoutMs };
}

export function loadManifest(path: string): LoadedManifest {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (error) { throw new OperatorError('MANIFEST_NOT_FOUND', `cannot read manifest ${path}`, { cause: error }); }
  return parseManifest(text, path);
}

/** Resolves the manifest path from an explicit flag, OPERATOR_MANIFEST, or ./operator.yaml. */
export function manifestPath(flag: string | undefined): string {
  const path = flag ?? process.env['OPERATOR_MANIFEST'] ?? 'operator.yaml';
  return isAbsolute(path) ? path : resolve(process.cwd(), path);
}
