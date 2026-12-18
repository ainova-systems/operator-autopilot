import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { OperatorError } from './errors.ts';
import { HerdrRefusal, type Herdr, type HerdrPane, type HerdrTab } from './herdr.ts';

const run = promisify(execFile);

/** Runs one `hc` command; `timeoutMs` for one that may wait on a person's unsent draft. */
export type HcExec = (args: string[], timeoutMs?: number) => Promise<string>;

/** Labels the runtime puts on every terminal it starts, so `hc ls --label operator.project=<project>` lists them. */
export const HC_LABELS = { project: 'operator.project', workspace: 'operator.workspace', title: 'operator.title' } as const;

/** `hc send` waits up to a minute for a person's unsent draft in the terminal before it types. */
const SEND_TIMEOUT_MS = 90_000;

/**
 * Reads the reason a failed hc call prints as JSON: `{"error":{"kind":"not_found",...}}` on stdout. A
 * missing terminal is reported as herdr reports a missing pane, so every caller tells "gone" apart
 * from "not reachable" the same way whichever terminal the manifest names.
 */
export function hcRefusal(error: unknown, args: string[] = []): HerdrRefusal | undefined {
  for (const stream of ['stdout', 'stderr'] as const) {
    const text = (error as Record<string, unknown> | undefined)?.[stream];
    if (typeof text !== 'string' || !text.trim()) continue;
    let parsed: { error?: { kind?: unknown; message?: unknown } };
    try { parsed = JSON.parse(text) as typeof parsed; } catch { continue; }
    const kind = parsed.error?.kind;
    if (typeof kind !== 'string') continue;
    const detail = typeof parsed.error?.message === 'string' ? parsed.error.message : kind;
    return new HerdrRefusal(kind === 'not_found' ? 'pane_not_found' : kind, args.length > 0 ? `hc ${args.join(' ')}: ${detail}` : detail, { cause: error });
  }
  return undefined;
}

export const defaultHcExec: HcExec = async (args, timeoutMs = 15_000) => {
  try {
    const { stdout } = await run('hc', [...args, '--json'], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    throw hcRefusal(error, args) ?? error;
  }
};

/** One terminal as `hc get` reports it: only the fields the runtime reads. */
interface HcTerminal {
  address: string;
  state?: string;
  pid?: number | null;
  cwd?: string;
  title?: string;
  labels?: Record<string, string>;
  foreground?: { pid?: number; cwd?: string; name?: string } | null;
  status?: { state?: string; app?: string } | null;
}

function parse(stdout: string, command: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch (error) {
    throw new OperatorError('HERDR_PROTOCOL', `hc ${command} printed something that is not JSON`, { cause: error });
  }
  throw new OperatorError('HERDR_PROTOCOL', `hc ${command} answered without an object`);
}

/**
 * The status the runtime reads, in herdr's words: the program's own OSC 7501 word, `unknown` when it
 * reports none (a shell, or an agent not started yet), and `blocked` for `error`, which waits on a
 * person as a dialog does and must be neither closed nor nudged.
 */
export function hcStatus(terminal: HcTerminal): string {
  const word = terminal.status?.state;
  if (!word) return 'unknown';
  return word === 'error' ? 'blocked' : word;
}

/**
 * Herdr Core (`hc`) behind the same calls as herdr. Core has no workspaces or tabs: a terminal is both,
 * its address (`t7`) stands for tab and pane, and the workspace is a label. Each terminal starts as the
 * machine's shell, so the wrapper and every typed line run as they do in a herdr pane. Core does not
 * name an agent's session, so `agentSession` answers nothing and a retry never takes a busy terminal
 * over; it has no notifications, so `notify` does nothing and the runtime's WARN line is what remains.
 */
export function createHc(project: string, exec: HcExec = defaultHcExec): Herdr {
  const get = async (address: string): Promise<HcTerminal> => {
    const terminal = parse(await exec(['get', address]), 'get') as unknown as HcTerminal;
    // A finished terminal is gone for the runtime: nothing runs in it any more.
    if (terminal.state === 'finished') throw new HerdrRefusal('pane_not_found', `hc terminal ${address} has finished`);
    return terminal;
  };
  const open = async (workspace: string, cwd: string, label: string): Promise<HerdrTab> => {
    const created = parse(await exec(['run', '--bg', '--no-parent', '--no-notify', '--outlive-parent', '--cwd', cwd,
      '--label', `${HC_LABELS.project}=${project}`, '--label', `${HC_LABELS.workspace}=${workspace}`, '--label', `${HC_LABELS.title}=${label}`, '--label', `where=${workspace} / ${label}`]), 'run');
    const address = created['address'];
    if (typeof address !== 'string' || !address) throw new OperatorError('HERDR_PROTOCOL', 'hc run returned no terminal address');
    return { tabId: address, paneId: address, workspaceId: workspace };
  };
  return {
    async available(): Promise<boolean> {
      try { await exec(['ls']); return true; } catch { return false; }
    },
    // A workspace is a label on the terminals the runtime starts, so every name exists.
    async findWorkspace(labelOrId: string): Promise<string | undefined> {
      return labelOrId;
    },
    createTab: open,
    createWorkspace: (cwd, label) => open(label, cwd, label),
    async runInPane(paneId: string, command: string): Promise<void> {
      await exec(['send', paneId, command], SEND_TIMEOUT_MS);
    },
    async setTitle(paneId: string, title: string): Promise<void> {
      const workspace = (await get(paneId)).labels?.[HC_LABELS.workspace];
      await exec(['label', paneId, `${HC_LABELS.title}=${title}`, ...(workspace ? [`where=${workspace} / ${title}`] : [])]);
    },
    async closeTab(tabId: string): Promise<'closed' | 'gone'> {
      try {
        await exec(['kill', tabId]);
      } catch (error) {
        if (error instanceof HerdrRefusal && error.reason === 'pane_not_found') return 'gone';
        // A terminal that finished by itself is removed below like one this call ended.
        if (!(error instanceof HerdrRefusal && error.reason === 'finished')) throw error;
      }
      try {
        await exec(['rm', tabId]);
      } catch (error) {
        if (!(error instanceof HerdrRefusal && error.reason === 'pane_not_found')) throw error;
      }
      return 'closed';
    },
    async agentStatus(paneId: string): Promise<string | undefined> {
      return hcStatus(await get(paneId));
    },
    async agentSession(): Promise<string | undefined> {
      return undefined;
    },
    async atShell(paneId: string): Promise<boolean | undefined> {
      const terminal = await get(paneId);
      const foreground = terminal.foreground?.pid;
      if (typeof foreground !== 'number' || typeof terminal.pid !== 'number') return undefined;
      return foreground === terminal.pid;
    },
    async notify(): Promise<void> {
      // Core has no notifications; the runtime has logged the reason as a WARN line already.
    },
  };
}

/** Every live terminal Core shows on this host, in herdr's pane shape, or undefined when hc does not answer. */
export async function listHcPanes(exec: HcExec = defaultHcExec): Promise<HerdrPane[] | undefined> {
  let listed: unknown;
  try { listed = parse(await exec(['ls']), 'ls')['terminals']; } catch { return undefined; }
  if (!Array.isArray(listed)) throw new OperatorError('HERDR_PROTOCOL', 'hc ls answered without a list of terminals');
  const panes: HerdrPane[] = [];
  for (const entry of listed as { address?: unknown; state?: unknown }[]) {
    if (typeof entry.address !== 'string' || entry.state === 'finished') continue;
    let terminal: HcTerminal;
    // A terminal that ended between the list and this read is simply no longer there.
    try { terminal = parse(await exec(['get', entry.address]), 'get') as unknown as HcTerminal; } catch { continue; }
    const fields: Record<string, string | undefined> = {
      tabId: terminal.address,
      workspaceId: terminal.labels?.[HC_LABELS.workspace],
      cwd: terminal.cwd,
      foregroundCwd: terminal.foreground?.cwd,
      agent: terminal.status?.app,
      status: hcStatus(terminal),
      title: terminal.labels?.[HC_LABELS.title] ?? terminal.title,
    };
    panes.push({ paneId: terminal.address, ...Object.fromEntries(Object.entries(fields).filter(([, value]) => typeof value === 'string' && value !== '')) });
  }
  return panes;
}
