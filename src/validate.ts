import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { readCodexAgent } from './codex-agent.ts';
import type { Herdr } from './herdr.ts';
import { errorText } from './log.ts';
import { declaredHosts, isLocal, thisHost, type Manifest, type OperationSpec } from './manifest.ts';
import { moveSecretsAdvice, secretsIn, servicePaths } from './service.ts';
import { checkedOutBranch, offBranch } from './worktrees.ts';

const execFileAsync = promisify(execFile);

export interface ValidationReport {
  problems: string[];
  warnings: string[];
}

/** The base managed slots start from, and where it comes from. */
export interface BaseInUse {
  /** The branch, or undefined when the main checkout is detached or not a git checkout. */
  base?: string;
  source: 'manifest' | 'main checkout';
  /** One line for a person. */
  text: string;
}

export interface ValidateOptions {
  herdr: Herdr;
  /** Runs every script with `--describe` and expects `{"contract": 1}` on stdout. */
  describe: boolean;
  /** Problems reported by the state backend, or undefined when it was not checked. */
  stateProblems?: string[];
  /** The home folder whose service env file is checked for secrets (default: this user's). */
  home?: string;
  /** Leaves origin alone: the manifest's `base` is not looked up there. */
  offline?: boolean;
}

async function git(root: string, args: string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', root, ...args], { timeout: 30_000 })).stdout.trim();
}

/** The base in use: the manifest's `base`, else whatever the main checkout holds. */
export async function baseInUse(manifest: Pick<Manifest, 'root' | 'base'>): Promise<BaseInUse> {
  if (manifest.base !== undefined) {
    return { base: manifest.base, source: 'manifest', text: `base ${manifest.base}, configured in the manifest: slots start from origin/${manifest.base}, freshly fetched` };
  }
  let branch: string | undefined;
  try { branch = await checkedOutBranch(manifest.root); } catch {
    return { source: 'main checkout', text: 'no base: the main checkout is not a git checkout, and the manifest names no base' };
  }
  if (branch === undefined) {
    const head = await git(manifest.root, ['rev-parse', '--short', 'HEAD']).catch(() => 'an unknown commit');
    return { source: 'main checkout', text: `base: the detached HEAD at ${head}, taken from the main checkout because the manifest names no base` };
  }
  return { base: branch, source: 'main checkout', text: `base ${branch}, taken from the branch the main checkout holds because the manifest names no base: slots start from origin/${branch} when origin has it` };
}

/** Why the manifest's `base` cannot be used, or undefined when origin has it. */
async function baseOnOriginProblem(root: string, base: string): Promise<string | undefined> {
  try { await git(root, ['remote', 'get-url', 'origin']); } catch { return `base: ${base} is set, but the main checkout has no remote named origin to fetch it from`; }
  try {
    await git(root, ['ls-remote', '--exit-code', '--heads', 'origin', `refs/heads/${base}`]);
    return undefined;
  } catch (error) {
    if ((error as { code?: unknown }).code === 2) return `base: ${base} does not exist on origin; slots would not be prepared`;
    const detail = ((error as { stderr?: string }).stderr ?? (error as Error).message).trim().split('\n')[0];
    return `base: could not look up ${base} on origin (${detail})`;
  }
}

async function onPath(binary: string): Promise<boolean> {
  try { await execFileAsync('sh', ['-c', `command -v ${binary}`]); return true; } catch { return false; }
}

function workingDirectories(manifest: Manifest, op: OperationSpec): string[] {
  const pool = op.pool ? manifest.pools.get(op.pool) : undefined;
  // Each host checks only the members it runs: another host's directories are not here. A managed
  // worktree not created yet will hold the main checkout's branch, so the main checkout stands in.
  if (pool?.kind !== 'workspaces') return [manifest.root];
  const dirs = pool.members.filter((member) => isLocal(member, thisHost())).map((member) => (member.worktree && !existsSync(member.cwd) ? manifest.root : member.cwd));
  return [...new Set(dirs)];
}

/** File arguments in a command line, e.g. the script of `node scripts/discover.mjs`. */
export function scriptFiles(command: string): string[] {
  return command.split(/\s+/).filter((token) => /^[^-$][^\s]*\.(m?js|cjs|ts|sh|py)$/.test(token));
}

/**
 * Checks everything a manifest names before anything runs: scripts, skills, agent definitions,
 * schemas, engine binaries, herdr workspaces and the state backend.
 */
export async function validateProject(manifest: Manifest, warnings: string[], options: ValidateOptions): Promise<ValidationReport> {
  const report: ValidationReport = { problems: [], warnings: [...warnings] };
  const hosts = declaredHosts(manifest);
  if (hosts.length > 0 && !hosts.includes(thisHost())) {
    report.warnings.push(`no workspace names host ${thisHost()} (hosts: ${hosts.join(', ')}), so the directories of workspaces on those hosts were not checked; set OPERATOR_HOST to check a host's workspaces`);
  }
  // A primary that is not this host leaves the root sessions and discovery unstarted here; on a
  // declared worker that is expected, anywhere else it is a machine's name committed to the repository.
  if (manifest.primary && manifest.primary !== thisHost() && !hosts.includes(thisHost())) {
    const operatorHost = process.env['OPERATOR_HOST'];
    report.warnings.push(`primary names host ${manifest.primary}, which is neither this machine (${hostname()}) nor OPERATOR_HOST${operatorHost ? ` (${operatorHost})` : ''}, so a daemon here stays idle and never starts the root sessions or discovery; a project on one host leaves primary out, and one on several names logical hosts, each machine setting its own in OPERATOR_HOST`);
  }
  if (manifest.base !== undefined) {
    const found = await offBranch(manifest.root, manifest.base);
    if (found !== undefined) report.warnings.push(`base: the main checkout is on ${found}, not the base ${manifest.base}; a daemon starts no job until it is back on ${manifest.base}`);
    if (!options.offline) {
      const problem = await baseOnOriginProblem(manifest.root, manifest.base);
      if (problem) report.problems.push(problem);
    }
  }
  const paths = servicePaths(options.home ?? homedir(), manifest.project);
  const secrets = secretsIn(paths.env, manifest.envKeys);
  if (secrets.length > 0) report.warnings.push(moveSecretsAdvice(paths, manifest.project, secrets));
  const engines = new Set<string>();
  const herdrWorkspaces = new Set<string>();
  for (const workflow of manifest.workflows.values()) {
    if (!workflow.enabled) continue;
    for (const op of workflow.operations.values()) {
      const where = `workflows.${workflow.name}.operations.${op.name}`;
      const cwds = workingDirectories(manifest, op);
      if (op.command) {
        for (const file of scriptFiles(op.command)) {
          for (const cwd of cwds) if (!existsSync(resolve(cwd, file))) report.problems.push(`${where}: ${file} does not exist in ${cwd}`);
        }
      }
      if (op.engine === 'claude' || op.engine === 'codex') engines.add(op.engine);
      if (op.fallback) engines.add(op.fallback);
      if (op.fallback === 'claude' && op.agent) {
        for (const cwd of cwds) if (!existsSync(join(cwd, '.claude', 'agents', `${op.agent}.md`))) report.warnings.push(`${where}: the claude fallback runs without agent ${op.agent} in ${cwd} (no .claude/agents/${op.agent}.md)`);
      }
      if (op.skill) {
        for (const cwd of cwds) if (!existsSync(join(cwd, '.claude', 'skills', op.skill, 'SKILL.md'))) report.problems.push(`${where}: skill ${op.skill} is not installed in ${cwd} (.claude/skills/${op.skill}/SKILL.md)`);
      }
      if (op.agent) {
        for (const cwd of cwds) {
          const file = join(cwd, '.codex', 'agents', `${op.agent}.toml`);
          if (!existsSync(file)) report.problems.push(`${where}: agent ${op.agent} has no .codex/agents/${op.agent}.toml in ${cwd}`);
          else await readCodexAgent(file).catch((error: unknown) => { report.problems.push(`${where}: ${errorText(error)}`); });
        }
      }
      if (op.schema && !existsSync(resolve(manifest.root, op.schema))) report.problems.push(`${where}: schema ${op.schema} does not exist`);
      if (op.placement === 'herdr') {
        const pool = op.pool ? manifest.pools.get(op.pool) : undefined;
        if (pool?.kind === 'workspaces') for (const member of pool.members) { if (isLocal(member, thisHost())) herdrWorkspaces.add(member.herdr); }
        else if (manifest.herdr.workspace) herdrWorkspaces.add(manifest.herdr.workspace);
        else report.warnings.push(`${where}: placement herdr without a herdr workspace (herdr.workspace or a workspaces pool); it will run headless`);
      }
      if (options.describe && op.kind === 'script' && op.command) {
        try {
          const { stdout } = await execFileAsync('/bin/sh', ['-c', `${op.command} --describe`], { cwd: manifest.root, timeout: 20_000 });
          const described = JSON.parse(stdout) as { contract?: unknown };
          if (described.contract !== manifest.contract) report.problems.push(`${where}: --describe reports contract ${JSON.stringify(described.contract)}, expected ${manifest.contract}`);
        } catch (error) {
          report.problems.push(`${where}: --describe did not answer with contract JSON (${(error as Error).message.split('\n')[0]})`);
        }
      }
    }
  }
  const rootSpec = manifest.rootSessions;
  if (rootSpec) {
    engines.add('claude');
    if (rootSpec.instructions && !existsSync(rootSpec.instructions)) report.problems.push(`root.instructions: ${rootSpec.instructions} does not exist`);
    if (manifest.herdr.workspace && (await options.herdr.available()) && !(await options.herdr.findWorkspace(manifest.herdr.workspace))) {
      report.warnings.push(`herdr workspace ${manifest.herdr.workspace} does not exist yet; the daemon creates it for the root sessions`);
    }
  }
  for (const engine of engines) if (!(await onPath(engine))) report.warnings.push(`engine ${engine} is not on PATH for this user`);
  if (herdrWorkspaces.size > 0) {
    if (!(await options.herdr.available())) report.warnings.push('herdr is not reachable; herdr placements will run headless');
    else for (const workspace of herdrWorkspaces) if (!(rootSpec && workspace === manifest.herdr.workspace) && !(await options.herdr.findWorkspace(workspace))) report.warnings.push(`herdr workspace ${workspace} does not exist; jobs placed there will run headless`);
  }
  if (options.stateProblems) report.problems.push(...options.stateProblems.map((problem) => `state: ${problem}`));
  return report;
}
