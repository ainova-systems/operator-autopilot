import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { OperatorError } from './errors.ts';
import type { Logger } from './log.ts';
import { HerdrRefusal, type Herdr, type HerdrPane, type HerdrTab, type TerminalTags } from './herdr.ts';

const run = promisify(execFile);

/** Runs one `hc` command; `timeoutMs` for one that may wait on a person's unsent draft. */
export type HcExec = (args: string[], timeoutMs?: number) => Promise<string>;

/** Labels the runtime puts on every terminal it starts, so `hc ls --label operator.project=<project>` lists them. */
export const HC_LABELS = { project: 'operator.project', workspace: 'operator.workspace', title: 'operator.title', projectId: 'operator.projectId', workflow: 'operator.workflow', subject: 'operator.subject' } as const;

/** The labels a terminal's tags become (docs/tasks.md); an empty or missing value is left out. */
export function tagLabels(tags: TerminalTags | undefined): string[] {
  const pairs: [string, string | undefined][] = [[HC_LABELS.projectId, tags?.projectId], [HC_LABELS.workflow, tags?.workflow], [HC_LABELS.subject, tags?.subject]];
  return pairs.flatMap(([name, value]) => (value ? [name + '=' + value] : []));
}

/**
 * The labels Herdr App reads: a terminal with `herdr.space=<id>` shows in that space of the App, and
 * `herdr.tab=<id>` places it in that tab. An id the App does not know becomes a new space or tab: the App
 * names a space after its first terminal's folder, and leaves a tab unnamed, which the runtime then
 * names after its title (`nameAppTab`). A terminal without them stays hidden.
 */
export const APP_LABELS = { space: 'herdr.space', tab: 'herdr.tab' } as const;

/**
 * The Core document where Herdr App keeps each machine's spaces and tabs. The runtime reads it, and
 * writes only the `name` of a tab its own terminal stands in (`nameAppTab`).
 */
export const APP_LAYOUT_DOC = 'herdr-app';

/** Reads one Core document's value, or undefined when Core does not answer or holds none. */
export type HcDocReader = (name: string) => Promise<unknown>;

/**
 * A Core document with its version, read and written compare-and-set: `set` writes only while the
 * version is still the one read, answers `conflict` when someone wrote in between, and `failure`
 * when Core does not answer. Best effort: neither ever throws.
 */
export interface HcDocs {
  get(name: string): Promise<{ value: unknown; version: number } | undefined>;
  set(name: string, value: unknown, version: number): Promise<'ok' | 'conflict' | 'failure'>;
}

/** How long a new terminal's App tab is waited for before the runtime leaves it the App's own name. */
const NAMING_WINDOW_MS = 120_000;
const NAMING_RETRY_MS = 3_000;
/** Writes tried against a document the App keeps changing before this attempt gives up. */
const NAMING_WRITES = 3;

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
  status?: { state?: string; app?: string; kind?: string; msg?: string } | null;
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
 * person as a dialog does and must never be closed or reused. Asked with `error`, it reads `error`:
 * unlike a dialog, a turn that ended on an error (`Send a message to try again`) takes a typed
 * message, so the idle nudge may ask it to go on.
 */
export function hcStatus(terminal: HcTerminal, options: { error?: boolean } = {}): string {
  const word = terminal.status?.state;
  if (!word) return 'unknown';
  return word === 'error' && !options.error ? 'blocked' : word;
}

/** One reply of Core's JSON-RPC: its result, or its error kind. */
type RpcReply = { result: unknown } | { error: string };

/**
 * One JSON-RPC call over `hc connect`, the protocol the App itself speaks; undefined when Core does
 * not answer within 5 s or the call cannot be made.
 */
function hcRpc(method: string, params: Record<string, unknown>): Promise<RpcReply | undefined> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try { child = spawn('hc', ['connect'], { stdio: ['pipe', 'pipe', 'ignore'] }); } catch { resolve(undefined); return; }
    let buffer = '';
    let settled = false;
    const finish = (value: RpcReply | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), 5_000);
    child.on('error', () => finish(undefined));
    child.on('close', () => finish(undefined));
    child.stdin?.on('error', () => finish(undefined));
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const reply = JSON.parse(line) as { id?: unknown; result?: unknown; error?: { message?: unknown; data?: { kind?: unknown } } };
          if (reply.id !== 1) continue;
          if (reply.error) finish({ error: typeof reply.error.data?.kind === 'string' ? reply.error.data.kind : String(reply.error.message ?? 'error') });
          else finish({ result: reply.result });
        } catch { /* not a reply line */ }
      }
    });
    child.stdin?.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })}\n`);
  });
}

/** Asks Core for one document's value; undefined on any failure. */
export const defaultHcDocReader: HcDocReader = async (name) => {
  const reply = await hcRpc('doc.get', { name });
  return reply && 'result' in reply ? (reply.result as { value?: unknown } | undefined)?.value : undefined;
};

/** Core's documents over `hc connect`, with their versions. */
export const defaultHcDocs: HcDocs = {
  async get(name) {
    const reply = await hcRpc('doc.get', { name });
    if (!reply || !('result' in reply)) return undefined;
    const result = reply.result as { value?: unknown; version?: unknown } | undefined;
    return typeof result?.version === 'number' ? { value: result.value, version: result.version } : undefined;
  },
  async set(name, value, version) {
    const reply = await hcRpc('doc.set', { name, value, version });
    if (!reply) return 'failure';
    if ('result' in reply) return 'ok';
    return reply.error === 'conflict' ? 'conflict' : 'failure';
  },
};

/**
 * The App layout with one tab named, or why it stays as it is: `absent` while the App has not adopted
 * the terminal into the tab, `person` when someone gave the tab a name the runtime did not write,
 * `named` when it already carries the title. Only that tab's `name` changes; every other byte of the
 * layout is copied as it was, and no space or tab is ever added or removed.
 */
export function nameAppTab(layout: unknown, tabId: string, title: string, ours: ReadonlySet<string>): { layout: unknown } | 'absent' | 'person' | 'named' {
  const spaces = (layout as { spaces?: unknown } | undefined)?.spaces;
  if (!Array.isArray(spaces)) return 'absent';
  for (const [spaceIndex, space] of (spaces as { tabs?: unknown }[]).entries()) {
    if (!Array.isArray(space?.tabs)) continue;
    for (const [tabIndex, tab] of (space.tabs as { id?: unknown; name?: unknown }[]).entries()) {
      if (tab?.id !== tabId) continue;
      const name = typeof tab.name === 'string' ? tab.name : '';
      if (name === title) return 'named';
      if (name !== '' && !ours.has(name)) return 'person';
      const copy = structuredClone(layout) as { spaces: { tabs: { name?: unknown }[] }[] };
      const target = copy.spaces[spaceIndex]?.tabs[tabIndex];
      if (!target) return 'absent';
      target.name = title;
      return { layout: copy };
    }
  }
  return 'absent';
}

/**
 * The App layout with one space named after the workspace, or why it stays as it is: `absent` while
 * the App has not created the space, `person` when it carries a name that is neither empty nor the
 * folder the App names a new space after (one of `folders`, the folders the runtime started terminals
 * from), `named` when it already carries the name. Only that space's `name` changes.
 */
export function nameAppSpace(layout: unknown, spaceId: string, name: string, folders: ReadonlySet<string>): { layout: unknown } | 'absent' | 'person' | 'named' {
  const spaces = (layout as { spaces?: unknown } | undefined)?.spaces;
  if (!Array.isArray(spaces)) return 'absent';
  const index = (spaces as { id?: unknown }[]).findIndex((space) => space?.id === spaceId);
  if (index < 0) return 'absent';
  const current = (spaces as { name?: unknown }[])[index]?.name;
  const shown = typeof current === 'string' ? current : '';
  if (shown === name) return 'named';
  if (shown !== '' && !folders.has(shown)) return 'person';
  const copy = structuredClone(layout) as { spaces: { name?: unknown }[] };
  const target = copy.spaces[index];
  if (!target) return 'absent';
  target.name = name;
  return { layout: copy };
}

/** A space of the runtime's own to name after its workspace, with the folders its terminals started from. */
export interface SpaceNaming { id: string; name: string; folders: ReadonlySet<string> }

/**
 * Names one App tab: reads the layout, and writes it back at the version read; a write someone beat
 * is read and tried again, a few times. `written`: this call named it; `failure`: Core did not answer.
 */
export async function nameAppTabOnce(docs: HcDocs, tabId: string, title: string, ours: ReadonlySet<string>, space?: SpaceNaming): Promise<'written' | 'named' | 'absent' | 'person' | 'conflict' | 'failure'> {
  for (let write = 0; write < NAMING_WRITES; write += 1) {
    const doc = await docs.get(APP_LAYOUT_DOC).catch(() => undefined);
    if (!doc) return 'failure';
    const named = nameAppTab(doc.value, tabId, title, ours);
    // The tab's space, when the runtime made it, is named in the same write; it never decides the outcome.
    const spaced = space ? nameAppSpace(typeof named === 'string' ? doc.value : named.layout, space.id, space.name, space.folders) : 'named';
    const layout = typeof spaced === 'object' ? spaced.layout : typeof named === 'object' ? named.layout : undefined;
    if (layout === undefined) return named as 'named' | 'absent' | 'person';
    const outcome = await docs.set(APP_LAYOUT_DOC, layout, doc.version).catch(() => 'failure' as const);
    if (outcome === 'ok') return typeof named === 'object' ? 'written' : named;
    if (outcome === 'failure') return 'failure';
  }
  return 'conflict';
}

/**
 * The App space a workspace's terminals go to: the space the person named after the workspace when
 * there is one, else a space of the runtime's own, the same id for the same project and workspace on
 * every start, which the App creates on first sight.
 */
export function appSpace(layout: unknown, project: string, workspace: string): string {
  const spaces = (layout as { spaces?: unknown } | undefined)?.spaces;
  if (Array.isArray(spaces)) {
    for (const space of spaces as { id?: unknown; name?: unknown }[]) {
      if (typeof space.id === 'string' && space.id && space.name === workspace) return space.id;
    }
  }
  return `sp${createHash('sha256').update(`operator:${project}:${workspace}`).digest('hex').slice(0, 32)}`;
}

/**
 * Herdr Core (`hc`) behind the same calls as herdr. Core has no workspaces or tabs: a terminal is both,
 * its address (`t7`) stands for tab and pane, and the workspace is a label. Each terminal starts as the
 * machine's shell, so the wrapper and every typed line run as they do in a herdr pane. Core does not
 * name an agent's session, so `agentSession` answers nothing and a retry never takes a busy terminal
 * over.
 *
 * Every terminal carries Herdr App's labels, so it shows in the App as a tab of the workspace's space,
 * where a person watches it, types into it and gets the App's own alerts when its agent is done or
 * blocked; `notify` therefore adds nothing here, and what needs the person also goes to the root inbox.
 * Each is started with `--keep`: a terminal lost to a restart comes back at the same address with a
 * shell in its folder, where the runtime resumes its session as it does in a herdr pane.
 *
 * With `naming`, the App tab of each terminal the runtime opens carries the runtime's title for it
 * (`item-1 op:plan`, `operator: root`) rather than its position: the App adopts a terminal into a tab
 * a moment after it starts, so the tab is named once it appears, tried again for a bounded time, and a
 * name a person gave it is never replaced.
 */
export function createHc(project: string, exec: HcExec = defaultHcExec, readDoc: HcDocReader = defaultHcDocReader, naming?: { docs: HcDocs; log?: Logger; windowMs?: number; retryMs?: number }): Herdr {
  /** Terminals whose App tab is being named: the tab, the title it should carry, and the names the runtime gave it. */
  interface Naming { tabId: string; title: string; ours: Set<string>; space?: SpaceNaming; deadline: number; busy: Promise<void>; done: boolean; timer?: ReturnType<typeof setTimeout> }
  const namings = new Map<string, Naming>();
  /** The folders this runtime started terminals from: the App names a new space after one of them. */
  const folders = new Set<string>();
  const attemptNaming = async (address: string, entry: Naming): Promise<void> => {
    if (!naming || namings.get(address) !== entry || entry.done) return;
    const title = entry.title;
    const outcome = await nameAppTabOnce(naming.docs, entry.tabId, title, entry.ours, entry.space);
    if (namings.get(address) !== entry) return;
    if (outcome === 'written' || outcome === 'named') {
      entry.ours.add(title);
      if (outcome === 'written') naming.log?.info('named the Herdr App tab of a terminal', { terminal: address, tab: entry.tabId, title });
      if (title === entry.title) entry.done = true;
      return;
    }
    if (outcome === 'person') {
      entry.done = true;
      naming.log?.info('a person named the Herdr App tab of a terminal; the runtime leaves that name', { terminal: address, tab: entry.tabId, title });
      return;
    }
    if (Date.now() >= entry.deadline) {
      entry.done = true;
      const why = outcome === 'absent' ? 'Herdr App has not shown the terminal as a tab' : outcome === 'conflict' ? 'the App layout kept changing under each write' : 'Herdr Core did not answer';
      naming.log?.info('gave up naming the Herdr App tab of a terminal; it keeps the App\'s own name', { terminal: address, tab: entry.tabId, title, why });
      return;
    }
    // Not adopted yet, or the write lost a race: a later try, as long as the window lasts. One chain
    // per terminal: an attempt queued while another was in flight replaces that one's timer.
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => { entry.busy = entry.busy.then(() => attemptNaming(address, entry)); }, naming.retryMs ?? NAMING_RETRY_MS);
    entry.timer.unref?.();
  };
  /** Starts naming a terminal's App tab after `title`; `previous` is a title the runtime gave it before. */
  const nameTab = (address: string, tabId: string, title: string, previous?: string, space?: SpaceNaming): void => {
    if (!naming) return;
    let entry = namings.get(address);
    if (!entry || entry.tabId !== tabId) {
      if (entry?.timer) clearTimeout(entry.timer);
      entry = { tabId, title, ours: new Set(), deadline: 0, busy: Promise.resolve(), done: false };
      namings.set(address, entry);
    }
    if (space) entry.space = space;
    if (previous && previous !== title) entry.ours.add(previous);
    if (entry.timer) clearTimeout(entry.timer);
    entry.title = title;
    entry.deadline = Date.now() + (naming.windowMs ?? NAMING_WINDOW_MS);
    entry.done = false;
    const current = entry;
    current.busy = current.busy.then(() => attemptNaming(address, current)).catch(() => undefined);
  };
  const forgetNaming = (address: string): void => {
    const entry = namings.get(address);
    if (entry?.timer) clearTimeout(entry.timer);
    namings.delete(address);
  };
  const get = async (address: string): Promise<HcTerminal> => {
    const terminal = parse(await exec(['get', address]), 'get') as unknown as HcTerminal;
    // A finished terminal is gone for the runtime: nothing runs in it any more.
    if (terminal.state === 'finished') throw new HerdrRefusal('pane_not_found', `hc terminal ${address} has finished`);
    return terminal;
  };
  const open = async (workspace: string, cwd: string, label: string, tags?: TerminalTags): Promise<HerdrTab> => {
    const space = appSpace(await readDoc(APP_LAYOUT_DOC).catch(() => undefined), project, workspace);
    folders.add(basename(cwd));
    const tab = `tb${randomBytes(16).toString('hex')}`;
    const created = parse(await exec(['run', '--bg', '--no-parent', '--no-notify', '--outlive-parent', '--keep', '--cwd', cwd,
      '--label', `${APP_LABELS.space}=${space}`, '--label', `${APP_LABELS.tab}=${tab}`, '--label', `${HC_LABELS.project}=${project}`, '--label', `${HC_LABELS.workspace}=${workspace}`, '--label', `${HC_LABELS.title}=${label}`, '--label', `where=${workspace} / ${label}`, ...tagLabels(tags).flatMap((tag) => ['--label', tag])]), 'run');
    const address = created['address'];
    if (typeof address !== 'string' || !address) throw new OperatorError('HERDR_PROTOCOL', 'hc run returned no terminal address');
    // A space of the runtime's own carries the workspace's name; one a person named keeps theirs.
    nameTab(address, tab, label, undefined, { id: space, name: workspace, folders });
    return { tabId: address, paneId: address, workspaceId: workspace };
  };
  return {
    async available(): Promise<boolean> {
      try { await exec(['ls']); return true; } catch { return false; }
    },
    listPanes: () => listHcPanes(exec, { complete: true }),
    // A workspace is a label on the terminals the runtime starts, so every name exists.
    async findWorkspace(labelOrId: string): Promise<string | undefined> {
      return labelOrId;
    },
    createTab: open,
    createWorkspace: (cwd, label, tags) => open(label, cwd, label, tags),
    async setTags(paneId: string, tags: TerminalTags): Promise<void> {
      const labels = tagLabels(tags);
      if (labels.length > 0) await exec(['label', paneId, ...labels]);
    },
    async runInPane(paneId: string, command: string): Promise<void> {
      await exec(['send', paneId, command], SEND_TIMEOUT_MS);
    },
    async setTitle(paneId: string, title: string): Promise<void> {
      const labels = (await get(paneId)).labels;
      const workspace = labels?.[HC_LABELS.workspace];
      await exec(['label', paneId, `${HC_LABELS.title}=${title}`, ...(workspace ? [`where=${workspace} / ${title}`] : [])]);
      // Only a terminal this runtime labelled for the App has a tab it may name.
      const tab = labels?.[APP_LABELS.tab];
      if (tab && labels?.[HC_LABELS.project] === project) nameTab(paneId, tab, title, labels[HC_LABELS.title]);
    },
    async closeTab(tabId: string): Promise<'closed' | 'gone'> {
      forgetNaming(tabId);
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
    async agentStatus(paneId: string, options?: { error?: boolean }): Promise<string | undefined> {
      return hcStatus(await get(paneId), options);
    },
    async agentDetail(paneId: string): Promise<string | undefined> {
      const status = (await get(paneId)).status;
      const detail = [status?.kind, status?.msg].filter((part): part is string => typeof part === 'string' && part !== '').join(': ');
      return detail || undefined;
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
      // Herdr App alerts the person itself from the agent's own status; the root inbox carries the rest.
    },
  };
}

/**
 * Every live terminal Core shows on this host, in herdr's pane shape, or undefined when hc does not
 * answer. With `complete`, one terminal hc gives no answer about makes the whole list no answer, for a
 * caller to whom a missing terminal means a closed one.
 */
export async function listHcPanes(exec: HcExec = defaultHcExec, options: { complete?: boolean } = {}): Promise<HerdrPane[] | undefined> {
  let listed: unknown;
  try { listed = parse(await exec(['ls']), 'ls')['terminals']; } catch { return undefined; }
  if (!Array.isArray(listed)) throw new OperatorError('HERDR_PROTOCOL', 'hc ls answered without a list of terminals');
  const panes: HerdrPane[] = [];
  for (const entry of listed as { address?: unknown; state?: unknown }[]) {
    if (typeof entry.address !== 'string' || entry.state === 'finished') continue;
    let terminal: HcTerminal;
    // A terminal that ended between the list and this read is simply no longer there.
    try { terminal = parse(await exec(['get', entry.address]), 'get') as unknown as HcTerminal; } catch (error) {
      if (options.complete && !(error instanceof HerdrRefusal && (error.reason === 'pane_not_found' || error.reason === 'finished'))) return undefined;
      continue;
    }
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
