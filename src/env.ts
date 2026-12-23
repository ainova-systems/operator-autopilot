import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { OperatorError } from './errors.ts';

/** The variables an env file put into this process, which a fresh start would not inherit. */
const fromFile = new Set<string>();

/**
 * Loads variables from an env file without overriding what the process already has. With `keys`,
 * only those variables are taken, so a shared project env file does not leak into every run, and a
 * missing file is fine once the environment already holds every one of them (CI, a container).
 */
export function loadEnvFile(path: string, keys?: readonly string[]): string[] {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (keys && keys.length > 0 && keys.every((name) => process.env[name] !== undefined)) return [];
    throw new OperatorError('ENV_FILE_UNREADABLE', `cannot read env file ${path}`, { cause: error });
  }
  const loaded: string[] = [];
  for (const [name, value] of Object.entries(parseEnv(text))) {
    if (keys && !keys.includes(name)) continue;
    if (process.env[name] !== undefined || value === undefined) continue;
    process.env[name] = value;
    fromFile.add(name);
    loaded.push(name);
  }
  return loaded;
}

/**
 * The environment `operator run` would start with on this manifest: the process's own, without what
 * an env file put into it, and then what `path` adds as `loadEnvFile` would. `problem` says why
 * `loadEnvFile` would refuse the file.
 */
export function startEnvironment(path: string | undefined, keys?: readonly string[]): { env: NodeJS.ProcessEnv; problem?: string } {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of fromFile) delete env[name];
  if (path === undefined) return { env };
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    if (keys && keys.length > 0 && keys.every((name) => env[name] !== undefined)) return { env };
    return { env, problem: `cannot read env file ${path}` };
  }
  for (const [name, value] of Object.entries(parseEnv(text))) {
    if (keys && !keys.includes(name)) continue;
    if (env[name] !== undefined || value === undefined) continue;
    env[name] = value;
  }
  return { env };
}
