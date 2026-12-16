import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { OperatorError } from '../errors.ts';
import { declaredHosts, namesHosts, type Manifest } from '../manifest.ts';
import { createAinoflowBackend } from './ainoflow.ts';
import { createFileBackend } from './file.ts';
import type { Capabilities, StateBackend } from './types.ts';

export interface OpenOptions {
  /** Overrides the manifest provider, e.g. a dry run that must not write live state. */
  fileStateDir?: string;
}

export interface StateProblem { code: 'FILE_STATE_SEVERAL_HOSTS' | 'STATE_PROVIDER_UNSET'; message: string }

/**
 * Whether an Ainoflow key is in reach of this project: in the environment, among the manifest's
 * envKeys, or named in its env file, its credentials file, the service env file `operator service install`
 * and an earlier `init` wrote, or the secrets file that one points to. Names are read, never values.
 */
function ainoflowKeyInReach(manifest: Pick<Manifest, 'project' | 'envFile' | 'envKeys'>, env: Record<string, string | undefined>, home: string): boolean {
  if (env['AINOFLOW_API_KEY'] || manifest.envKeys?.includes('AINOFLOW_API_KEY')) return true;
  const files = [manifest.envFile, env['OPERATOR_ENV_FILE'], join(home, '.config', 'operator', `${manifest.project}.credentials`), join(home, '.config', 'operator', `${manifest.project}.env`)];
  for (let index = 0; index < files.length && index < 7; index += 1) {
    const file = files[index]?.replace(/^~(?=\/)/, home);
    if (!file || !existsSync(file)) continue;
    let names: Record<string, string | undefined>;
    // A file that is there but cannot be read may hold the key: refused, the remedy being one line.
    try { names = parseEnv(readFileSync(file, 'utf8')); } catch { return true; }
    if ('AINOFLOW_API_KEY' in names) return true;
    if (names['OPERATOR_ENV_FILE']) files.push(names['OPERATOR_ENV_FILE']);
  }
  return false;
}

/**
 * Why this manifest cannot keep its state in a folder, if it cannot: such state stays on one host
 * and the manifest names several; or it names no provider while an Ainoflow key is in reach, the
 * mark of a project whose state is in Ainoflow from before file became the default, which would
 * otherwise start afresh on an empty store, its queue and claims left behind.
 */
export function fileStateProblem(manifest: Pick<Manifest, 'state' | 'pools' | 'primary' | 'project' | 'envFile' | 'envKeys'>, deps: { env?: Record<string, string | undefined>; home?: string } = {}): StateProblem | undefined {
  if (manifest.state.provider !== 'file') return undefined;
  const hosts = [...new Set([...declaredHosts(manifest), ...(manifest.primary ? [manifest.primary] : [])])];
  if (hosts.length > 1) return { code: 'FILE_STATE_SEVERAL_HOSTS', message: `state.provider: file state stays on one host, and this manifest names several (${hosts.join(', ')}): set state.provider: ainoflow, which every host shares` };
  if (manifest.state.providerDefaulted && ainoflowKeyInReach(manifest, deps.env ?? process.env, deps.home ?? homedir())) {
    return { code: 'STATE_PROVIDER_UNSET', message: 'state.provider: the manifest names none, which now means file - state on this host - while an Ainoflow key is in reach: add state.provider: ainoflow to keep the state already in Ainoflow, or state.provider: file to start afresh on this host' };
  }
  return undefined;
}

export function openState(manifest: Manifest, options: OpenOptions = {}): StateBackend {
  if (options.fileStateDir) return createFileBackend(options.fileStateDir, manifest.state.namespace);
  if (manifest.state.provider === 'file') {
    const problem = fileStateProblem(manifest);
    if (problem) throw new OperatorError(problem.code, problem.message);
    return createFileBackend(manifest.state.dir ?? `${manifest.runtime.stateDir}/file-state`, manifest.state.namespace);
  }
  const apiKey = process.env['AINOFLOW_API_KEY'];
  if (!apiKey) throw new OperatorError('AINOFLOW_KEY_MISSING', 'AINOFLOW_API_KEY is not set (environment, or the manifest envFile)');
  return createAinoflowBackend({ apiKey, namespace: manifest.state.namespace, baseUrl: manifest.state.baseUrl });
}

/** What the runtime needs from the state backend for this manifest, and what it found missing. */
export function capabilityProblems(manifest: Manifest, capabilities: Capabilities): string[] {
  const problems: string[] = [];
  // With hosts named, an exclusive operation holds a Guard slot too.
  const exclusive = namesHosts(manifest) && [...manifest.workflows.values()].some((workflow) => workflow.enabled && [...workflow.operations.values()].some((op) => op.exclusive));
  const needsGuard = exclusive || [...manifest.pools.values()].some((pool) => pool.kind === 'limit');
  const features = ['storageIfMatch', 'storageWhereFilter', ...(needsGuard ? ['guardConcurrency'] : [])];
  for (const feature of features) if (capabilities.features[feature] !== true) problems.push(`feature ${feature} is not available`);
  const minimums: Record<string, number> = { shieldLocksMonthly: 5000, ...(needsGuard ? { guardChecksMonthly: 5000 } : {}), ...manifest.state.require };
  for (const [limit, minimum] of Object.entries(minimums)) {
    const actual = capabilities.limits[limit];
    if (actual === 0 || minimum === 0) continue;
    if (actual === null || actual === undefined) problems.push(`limit ${limit} is unknown (needs at least ${minimum})`);
    else if (actual < minimum) problems.push(`limit ${limit} is ${actual}, below the required ${minimum}`);
  }
  return problems;
}

export async function checkCapabilities(manifest: Manifest, backend: StateBackend): Promise<Capabilities> {
  const capabilities = await backend.capabilities();
  const problems = capabilityProblems(manifest, capabilities);
  if (problems.length > 0) throw new OperatorError('CAPABILITIES_MISSING', `state backend ${backend.kind} cannot serve this manifest: ${problems.join('; ')}`);
  return capabilities;
}
