import { OperatorError } from '../errors.ts';
import { declaredHosts, namesHosts, type Manifest } from '../manifest.ts';
import { createAinoflowBackend } from './ainoflow.ts';
import { createFileBackend } from './file.ts';
import type { Capabilities, StateBackend } from './types.ts';

export interface OpenOptions {
  /** Overrides the manifest provider, e.g. a dry run that must not write live state. */
  fileStateDir?: string;
}

/** Why this manifest cannot keep its state in a folder, if it cannot: such state stays on one host, and the manifest names several. */
export function fileStateProblem(manifest: Pick<Manifest, 'state' | 'pools' | 'primary'>): string | undefined {
  if (manifest.state.provider !== 'file') return undefined;
  const hosts = [...new Set([...declaredHosts(manifest), ...(manifest.primary ? [manifest.primary] : [])])];
  return hosts.length > 1 ? `state.provider: file state stays on one host, and this manifest names several (${hosts.join(', ')}): set state.provider: ainoflow, which every host shares` : undefined;
}

export function openState(manifest: Manifest, options: OpenOptions = {}): StateBackend {
  if (options.fileStateDir) return createFileBackend(options.fileStateDir, manifest.state.namespace);
  if (manifest.state.provider === 'file') {
    const problem = fileStateProblem(manifest);
    if (problem) throw new OperatorError('FILE_STATE_SEVERAL_HOSTS', problem);
    // A project that kept its state in Ainoflow before file became the default would start afresh on an
    // empty store, its queue and claims left behind: it names its provider instead.
    if (manifest.state.providerDefaulted && process.env['AINOFLOW_API_KEY']) {
      throw new OperatorError('STATE_PROVIDER_UNSET', 'the manifest names no state.provider, which now means file - state on this host - while an AINOFLOW_API_KEY is set: add state.provider: ainoflow to keep the state already in Ainoflow, or state.provider: file to start afresh on this host');
    }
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
