import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { createHc, defaultHcDocReader, defaultHcDocs, defaultHcExec, listHcPanes } from './hc.ts';
import { createHerdr, listHerdrPanes, type Herdr, type HerdrPane } from './herdr.ts';
import type { Logger } from './log.ts';

/** The terminals a manifest may name in `terminal`: where runs a person can watch are placed. */
export const TERMINALS = ['herdr', 'hc'] as const;
export type TerminalKind = (typeof TERMINALS)[number];

/** What each one is called where the runtime tells a person to open it. */
export const TERMINAL_NAMES: Record<TerminalKind, string> = { herdr: 'herdr', hc: 'Herdr Core (hc)' };

/**
 * The adapter for the terminal a manifest names; `herdr` when it names none. On hc it names the
 * Herdr App tab of each terminal it opens, and `log` records what it did there.
 */
export function createTerminal(kind: TerminalKind, project: string, log?: Logger): Herdr {
  return kind === 'hc' ? createHc(project, defaultHcExec, defaultHcDocReader, { docs: defaultHcDocs, ...(log ? { log } : {}) }) : createHerdr();
}

/** The terminals whose command is on this host's PATH, in the order `init` offers them (hc first). */
export function installedTerminals(path: string | undefined = process.env['PATH']): TerminalKind[] {
  const dirs = (path ?? '').split(delimiter).filter(Boolean);
  const order: TerminalKind[] = ['hc', 'herdr'];
  return order.filter((kind) => dirs.some((dir) => existsSync(join(dir, kind))));
}

/** Every pane the named terminal shows on this host, read-only; undefined when it does not answer. */
export async function listTerminalPanes(kind: TerminalKind): Promise<HerdrPane[] | undefined> {
  return (kind === 'hc' ? listHcPanes() : listHerdrPanes()).catch(() => undefined);
}
