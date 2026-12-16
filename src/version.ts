import { readFileSync } from 'node:fs';

/** The version of this runtime, as its package names it. */
export const RUNTIME_VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
