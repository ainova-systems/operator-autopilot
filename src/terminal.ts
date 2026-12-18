import { createHc, listHcPanes } from './hc.ts';
import { createHerdr, listHerdrPanes, type Herdr, type HerdrPane } from './herdr.ts';

/** The terminals a manifest may name in `terminal`: where runs a person can watch are placed. */
export const TERMINALS = ['herdr', 'hc'] as const;
export type TerminalKind = (typeof TERMINALS)[number];

/** What each one is called where the runtime tells a person to open it. */
export const TERMINAL_NAMES: Record<TerminalKind, string> = { herdr: 'herdr', hc: 'Herdr Core (hc)' };

/** The adapter for the terminal a manifest names; `herdr` when it names none. */
export function createTerminal(kind: TerminalKind, project: string): Herdr {
  return kind === 'hc' ? createHc(project) : createHerdr();
}

/**
 * Every pane each terminal shows on this host, read-only; undefined only when none answers. A
 * directory is read without a manifest, so both are asked.
 */
export async function listTerminalPanes(): Promise<HerdrPane[] | undefined> {
  const answers = await Promise.all([listHerdrPanes().catch(() => undefined), listHcPanes().catch(() => undefined)]);
  const found = answers.filter((panes): panes is HerdrPane[] => panes !== undefined);
  return found.length === 0 ? undefined : found.flat();
}
