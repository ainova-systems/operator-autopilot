import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { OperatorError } from './errors.ts';

const run = promisify(execFile);

export type HerdrExec = (args: string[]) => Promise<string>;

export interface HerdrTab { tabId: string; paneId: string; workspaceId: string }

/** One pane as `herdr pane list` reports it, any tab's. */
export interface HerdrPane {
  paneId: string;
  tabId?: string;
  workspaceId?: string;
  cwd?: string;
  foregroundCwd?: string;
  agent?: string;
  status?: string;
  session?: string;
  title?: string;
}

/**
 * Every pane herdr shows on this host, or undefined when herdr does not answer. Read-only: the
 * runtime changes only the tabs it created itself.
 */
export async function listHerdrPanes(exec: HerdrExec = defaultHerdrExec): Promise<HerdrPane[] | undefined> {
  let stdout: string;
  try { stdout = await exec(['pane', 'list']); } catch { return undefined; }
  const listed = result(stdout, 'pane list')['panes'];
  // An answer without its list is not "no panes": nobody could tell who works where from it.
  if (!Array.isArray(listed)) throw new OperatorError('HERDR_PROTOCOL', 'herdr pane list answered without a list of panes');
  const panes = listed as Record<string, unknown>[];
  const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
  return panes.filter((pane) => text(pane['pane_id'])).map((pane) => {
    const session = (pane['agent_session'] as { value?: unknown } | undefined)?.value;
    const fields: Record<string, string | undefined> = {
      tabId: text(pane['tab_id']),
      workspaceId: text(pane['workspace_id']),
      cwd: text(pane['cwd']),
      foregroundCwd: text(pane['foreground_cwd']),
      agent: text(pane['agent']) ?? text((pane['agent_session'] as { agent?: unknown } | undefined)?.agent),
      status: text(pane['agent_status']),
      session: text(session),
      title: text(pane['title']) ?? text(pane['terminal_title_stripped']),
    };
    return { paneId: pane['pane_id'] as string, ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) };
  });
}

/** The few herdr CLI calls the runtime makes. It only ever touches tabs it created itself. */
/**
 * What a terminal is for, for a terminal that labels what it runs (hc): the project's id (tasks.ts),
 * and a job's workflow and subject. herdr has no labels and leaves them out.
 */
export interface TerminalTags { projectId?: string; workflow?: string; subject?: string }

export interface Herdr {
  available(): Promise<boolean>;
  /** Every pane on this host, in the terminal's order; undefined when it does not answer for all of them. Optional so a stand-in may leave it out. */
  listPanes?(): Promise<HerdrPane[] | undefined>;
  findWorkspace(labelOrId: string): Promise<string | undefined>;
  createTab(workspaceId: string, cwd: string, label: string, tags?: TerminalTags): Promise<HerdrTab>;
  /** Creates a workspace and answers it with its first tab; optional so a stand-in herdr may leave it out. */
  createWorkspace?(cwd: string, label: string, tags?: TerminalTags): Promise<HerdrTab>;
  /** Changes what an open terminal is labelled for, e.g. the subject a kept tab moved to; only a terminal with labels has it. */
  setTags?(paneId: string, tags: TerminalTags): Promise<void>;
  runInPane(paneId: string, command: string): Promise<void>;
  setTitle(paneId: string, title: string): Promise<void>;
  /** `gone` when the tab was already closed, for example by hand. */
  closeTab(tabId: string): Promise<'closed' | 'gone'>;
  /**
   * The agent's status in herdr's words. With `error`, a program that reports its turn ended on an
   * error reads `error`, where it otherwise reads `blocked`; a terminal that cannot tell them apart
   * ignores it.
   */
  agentStatus(paneId: string, options?: { error?: boolean }): Promise<string | undefined>;
  /** The id of the agent session herdr detected in the pane; undefined when it names none. */
  agentSession(paneId: string): Promise<string | undefined>;
  /**
   * True when the pane's shell holds its terminal, false when a program it started does - an agent
   * session included. Undefined when this herdr does not say.
   */
  atShell(paneId: string): Promise<boolean | undefined>;
  /** What the agent waits on, in its own words (`permission: trust this folder`); undefined when the terminal does not say. */
  agentDetail?(paneId: string): Promise<string | undefined>;
  notify(title: string, body: string): Promise<void>;
}

/** herdr refused a call and named the reason, for example `tab_not_found`. */
export class HerdrRefusal extends OperatorError {
  readonly reason: string;

  constructor(reason: string, message: string, options?: { cause?: unknown }) {
    super('HERDR_REFUSED', message, options);
    this.reason = reason;
  }
}

/** Reads the reason a failed herdr call prints as JSON on stderr, so "already gone" differs from "not reachable". */
export function herdrRefusal(error: unknown, args: string[] = []): HerdrRefusal | undefined {
  const stderr = (error as { stderr?: unknown } | undefined)?.stderr;
  if (typeof stderr !== 'string') return undefined;
  let parsed: { error?: { code?: unknown; message?: unknown } };
  try {
    parsed = JSON.parse(stderr) as typeof parsed;
  } catch {
    // Not herdr's JSON answer: the caller rethrows the original failure unchanged.
    return undefined;
  }
  const reason = parsed.error?.code;
  if (typeof reason !== 'string') return undefined;
  const detail = typeof parsed.error?.message === 'string' ? parsed.error.message : reason;
  return new HerdrRefusal(reason, args.length > 0 ? `herdr ${args.join(' ')}: ${detail}` : detail, { cause: error });
}

export const defaultHerdrExec: HerdrExec = async (args) => {
  try {
    const { stdout } = await run('herdr', args, { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    throw herdrRefusal(error, args) ?? error;
  }
};

function result(stdout: string, command: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(stdout) as { result?: Record<string, unknown> };
    if (parsed.result) return parsed.result;
  } catch (error) {
    throw new OperatorError('HERDR_PROTOCOL', `herdr ${command} printed something that is not JSON`, { cause: error });
  }
  throw new OperatorError('HERDR_PROTOCOL', `herdr ${command} answered without a result`);
}

export function createHerdr(exec: HerdrExec = defaultHerdrExec): Herdr {
  return {
    async available(): Promise<boolean> {
      try { await exec(['workspace', 'list']); return true; } catch { return false; }
    },
    listPanes: () => listHerdrPanes(exec),
    async findWorkspace(labelOrId: string): Promise<string | undefined> {
      const list = result(await exec(['workspace', 'list']), 'workspace list');
      const workspaces = (list['workspaces'] ?? []) as { workspace_id: string; label?: string }[];
      return workspaces.find((w) => w.workspace_id === labelOrId || w.label === labelOrId)?.workspace_id;
    },
    async createTab(workspaceId: string, cwd: string, label: string): Promise<HerdrTab> {
      const created = result(await exec(['tab', 'create', '--workspace', workspaceId, '--cwd', cwd, '--label', label, '--no-focus']), 'tab create');
      const pane = created['root_pane'] as { pane_id?: string; tab_id?: string } | undefined;
      if (!pane?.pane_id || !pane.tab_id) throw new OperatorError('HERDR_PROTOCOL', 'herdr tab create returned no pane');
      return { tabId: pane.tab_id, paneId: pane.pane_id, workspaceId };
    },
    async createWorkspace(cwd: string, label: string): Promise<HerdrTab> {
      const created = result(await exec(['workspace', 'create', '--cwd', cwd, '--label', label, '--no-focus']), 'workspace create');
      const workspaceId = (created['workspace'] as { workspace_id?: unknown } | undefined)?.workspace_id;
      const pane = created['root_pane'] as { pane_id?: string; tab_id?: string } | undefined;
      if (typeof workspaceId !== 'string' || !workspaceId || !pane?.pane_id || !pane.tab_id) throw new OperatorError('HERDR_PROTOCOL', 'herdr workspace create returned no workspace or pane');
      return { workspaceId, tabId: pane.tab_id, paneId: pane.pane_id };
    },
    async runInPane(paneId: string, command: string): Promise<void> {
      await exec(['pane', 'run', paneId, command]);
    },
    async setTitle(paneId: string, title: string): Promise<void> {
      // herdr reads the pane id only before the options here.
      await exec(['pane', 'report-metadata', paneId, '--source', 'operator', '--title', title]);
    },
    async closeTab(tabId: string): Promise<'closed' | 'gone'> {
      try {
        await exec(['tab', 'close', tabId]);
        return 'closed';
      } catch (error) {
        if (error instanceof HerdrRefusal && error.reason === 'tab_not_found') return 'gone';
        throw error;
      }
    },
    async agentStatus(paneId: string): Promise<string | undefined> {
      const info = result(await exec(['pane', 'get', paneId]), 'pane get');
      return (info['pane'] as { agent_status?: string } | undefined)?.agent_status;
    },
    async agentSession(paneId: string): Promise<string | undefined> {
      const info = result(await exec(['pane', 'get', paneId]), 'pane get');
      const session = (info['pane'] as { agent_session?: { value?: unknown } } | undefined)?.agent_session?.value;
      return typeof session === 'string' && session ? session : undefined;
    },
    async atShell(paneId: string): Promise<boolean | undefined> {
      const info = result(await exec(['pane', 'process-info', '--pane', paneId]), 'pane process-info');
      const process = info['process_info'] as { shell_pid?: unknown; foreground_process_group_id?: unknown } | undefined;
      if (typeof process?.shell_pid !== 'number' || typeof process.foreground_process_group_id !== 'number') return undefined;
      return process.foreground_process_group_id === process.shell_pid;
    },
    async notify(title: string, body: string): Promise<void> {
      await exec(['notification', 'show', title, '--body', body, '--sound', 'request']);
    },
  };
}

/** Quotes one argument for the POSIX shell a herdr pane runs. */
export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}
