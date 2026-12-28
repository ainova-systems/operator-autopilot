import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { claudeProjectName, PROJECT_DIR_LIMIT } from './claude-session.ts';
import { OperatorError } from './errors.ts';
import type { HerdrPane } from './herdr.ts';

/** How much of a transcript's end is read for its last message, widening up to the whole file. */
const TAIL_BYTES = [512 * 1024, 8 * 1024 * 1024, Infinity];
/** How much of a transcript's start is read, at most, for the directory its session ran in. */
const HEAD_BYTES = 16 * 1024 * 1024;
const HEAD_STEP = 256 * 1024;
/** The last message is cut to its end: a question closes a turn. */
const MESSAGE_LIMIT = 3000;
/** How many of a directory's newest sessions are listed. */
const SESSION_LIMIT = 5;

export interface PaneActivity {
  pane: string;
  tab?: string;
  workspace?: string;
  agent?: string;
  status?: string;
  session?: string;
  title?: string;
}

export interface SessionActivity {
  agent: 'claude';
  session: string;
  updatedAt: string;
}

/**
 * What works in a directory on this host right now: the herdr panes whose working directory is in
 * it, the newest Claude sessions started in it or below it, and the last message the newest one
 * wrote. `live` is true while a pane there reads `working`, false when none does, and null when herdr
 * did not answer: then nobody can tell, and `lastActivityAt` is the only evidence. A pane at a dialog
 * reads `blocked`, which waits for a person and is not live. `lastActivityAt` counts every session
 * there, a runtime run's own included, and so may `lastMessage`; `lastMessageAt` is when it was written.
 * `projects` is the Claude projects directory read. A session whose directory cannot be told from its
 * transcript counts as the directory's: what cannot be read errs toward busy.
 */
export interface Activity {
  dir: string;
  at: string;
  herdr: boolean;
  panes: PaneActivity[];
  sessions: SessionActivity[];
  lastActivityAt?: string;
  live: boolean | null;
  lastMessage?: string;
  lastMessageAt?: string;
  projects: string;
}

export interface ActivityOptions {
  /** herdr's panes, or undefined when herdr is not reachable on this host. */
  panes: () => Promise<HerdrPane[] | undefined>;
  env: Record<string, string | undefined>;
  now?: Date;
}

export function real(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

/** Whether a path lies in a directory, both as they resolve on disk; `dir` is already resolved. */
export function inside(path: string | undefined, dir: string): boolean {
  if (!path) return false;
  const resolved = real(path);
  return resolved === dir || resolved.startsWith(dir.endsWith('/') ? dir : `${dir}/`);
}

function readRange(path: string, start: number, length: number): string {
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  let read: number;
  try { read = readSync(fd, buffer, 0, length, start); } finally { closeSync(fd); }
  return buffer.subarray(0, read).toString('utf8');
}

const missing = (error: unknown): boolean => (error as { code?: unknown } | undefined)?.code === 'ENOENT';

/**
 * The directory a transcript's session ran in, from the first entry that names one, read line by line
 * from the start - a first entry can be megabytes of pasted text. Undefined when none is found within
 * `HEAD_BYTES`.
 */
function transcriptCwd(path: string): string | undefined {
  const cwdOf = (line: Buffer): string | undefined => {
    try {
      const cwd = (JSON.parse(line.toString('utf8')) as { cwd?: unknown }).cwd;
      return typeof cwd === 'string' && cwd ? cwd : undefined;
    } catch { return undefined; }
  };
  const fd = openSync(path, 'r');
  try {
    let pending = Buffer.alloc(0);
    for (let offset = 0; offset < HEAD_BYTES;) {
      const chunk = Buffer.alloc(HEAD_STEP);
      const read = readSync(fd, chunk, 0, HEAD_STEP, offset);
      if (read === 0) break;
      offset += read;
      // Lines are split on raw bytes, so a character cut by the read is never decoded on its own.
      let data = Buffer.concat([pending, chunk.subarray(0, read)]);
      for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10)) {
        const cwd = cwdOf(data.subarray(0, end));
        if (cwd) return cwd;
        data = data.subarray(end + 1);
      }
      pending = data;
    }
    return cwdOf(pending);
  } finally {
    closeSync(fd);
  }
}

interface Transcript { session: string; path: string; mtimeMs: number }

/** The newest mtime of a session's own directory and the files in it, one level of subdirectories deep; 0 when it has none. */
function newestBelow(dir: string): number {
  let newest = 0;
  const visit = (path: string, depth: number): void => {
    let entries: import('node:fs').Dirent[];
    try {
      newest = Math.max(newest, statSync(path).mtimeMs);
      entries = readdirSync(path, { withFileTypes: true });
    } catch (error) {
      if (missing(error) || (error as { code?: unknown }).code === 'ENOTDIR') return;
      throw error;
    }
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.isDirectory() && depth > 0) visit(child, depth - 1);
      else if (entry.isFile()) {
        try { newest = Math.max(newest, statSync(child).mtimeMs); } catch (error) { if (!missing(error)) throw error; }
      }
    }
  };
  visit(dir, 1);
  return newest;
}

function transcriptsIn(project: string): Transcript[] {
  return readdirSync(project)
    .filter((file) => file.endsWith('.jsonl'))
    .flatMap((file) => {
      const path = join(project, file);
      try {
        const session = file.slice(0, -'.jsonl'.length);
        // A session's sub-agents write beside it, under <session>/, while its own transcript stays still.
        return [{ session, path, mtimeMs: Math.max(statSync(path).mtimeMs, newestBelow(join(project, session))) }];
      } catch (error) {
        if (missing(error)) return []; // removed while listed
        throw error;
      }
    });
}

/** Where claude keeps its projects for this environment: `<CLAUDE_CONFIG_DIR or ~/.claude>/projects`. */
function projectsDir(env: Record<string, string | undefined>): string {
  const configured = env['CLAUDE_CONFIG_DIR'];
  if (configured && !isAbsolute(configured)) throw new OperatorError('ACTIVITY_UNKNOWN', `CLAUDE_CONFIG_DIR is relative (${configured}); where claude keeps its sessions is not documented then`);
  return join(configured || env['HOME'] || homedir(), ...(configured ? [] : ['.claude']), 'projects');
}

/**
 * The Claude transcripts of sessions started in `dir` or below it, newest first. claude names a
 * project directory after the session's cwd (`claudeProjectName`): its real path, or the name it was
 * given (`names`). Every directory whose name is one of those, or begins with one and a `-`, is a
 * candidate - the naming is lossy, so `<dir>-other` and `<dir>/other` share it - and a transcript
 * counts when it says it ran inside `dir`, or says nothing readable about where it ran.
 */
function transcriptsFor(dir: string, names: string[], projects: string): Transcript[] {
  let entries: string[];
  try {
    entries = readdirSync(projects);
  } catch (error) {
    if (missing(error)) return []; // claude never ran in this environment
    throw error;
  }
  const prefixes = [...new Set(names.map((name) => claudeProjectName(name).slice(0, PROJECT_DIR_LIMIT)))];
  const found: Transcript[] = [];
  for (const entry of entries) {
    if (!prefixes.some((prefix) => entry === prefix || entry.startsWith(`${prefix}-`))) continue;
    let transcripts: Transcript[];
    try {
      transcripts = transcriptsIn(join(projects, entry));
    } catch (error) {
      if (missing(error)) continue;
      throw error;
    }
    found.push(...transcripts.filter((t) => {
      let cwd: string | undefined;
      try {
        cwd = transcriptCwd(t.path);
      } catch (error) {
        if (missing(error)) return false; // removed since it was listed
        throw error;
      }
      return cwd === undefined || inside(cwd, dir);
    }));
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

interface TranscriptEntry { type?: string; timestamp?: unknown; isSidechain?: boolean; isApiErrorMessage?: boolean; message?: { id?: string; content?: unknown } }

function textOf(entry: TranscriptEntry): string {
  const content = entry.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is { type: string; text: string } => typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'text' && typeof (part as { text?: unknown }).text === 'string')
    .map((part) => part.text)
    .join('\n');
}

/** The session's own reply: not a sub-agent's, not an API error claude wrote in its place. */
const said = (entry: TranscriptEntry): boolean => entry.type === 'assistant' && !entry.isSidechain && !entry.isApiErrorMessage && textOf(entry).trim() !== '';

/**
 * The text of the last assistant message in a Claude transcript, cut to its last `MESSAGE_LIMIT`
 * characters, or undefined when it holds none. claude writes one message as several entries sharing
 * its id, so the entries of that message are joined. The end of the file is read first, and more of
 * it, up to all of it, when that holds no message - a single huge entry can fill the first read.
 */
export function lastAssistantMessage(path: string): string | undefined {
  return lastAssistantEntry(path)?.text;
}

/** The last assistant message of a transcript with when it was written, when the entry says. */
function lastAssistantEntry(path: string): { text: string; at?: string } | undefined {
  let size: number;
  try {
    size = statSync(path).size;
  } catch (error) {
    if (missing(error)) return undefined; // removed since it was listed
    throw error;
  }
  for (const bytes of TAIL_BYTES) {
    const start = Math.max(0, size - bytes);
    const text = readRange(path, start, size - start);
    // A read that starts mid-file starts mid-line: that first piece is not a record.
    const lines = (start === 0 ? text : text.slice(text.indexOf('\n') + 1)).split('\n');
    const entries: TranscriptEntry[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) entries.push(parsed as TranscriptEntry);
      } catch { /* a line still being written */ }
    }
    const last = entries.findLastIndex(said);
    if (last >= 0) {
      const id = entries[last]!.message?.id;
      let first = last;
      while (id && first > 0 && entries[first - 1]!.type === 'assistant' && entries[first - 1]!.message?.id === id) first -= 1;
      const message = entries.slice(first, last + 1).filter(said).map(textOf).join('\n').trim();
      const stamp = entries[last]!.timestamp;
      const at = typeof stamp === 'string' && !Number.isNaN(Date.parse(stamp)) ? new Date(stamp).toISOString() : undefined;
      return { text: message.length > MESSAGE_LIMIT ? `…${message.slice(-MESSAGE_LIMIT)}` : message, ...(at ? { at } : {}) };
    }
    if (start === 0) return undefined;
  }
  return undefined;
}

/** Reads what works in `dir` on this host (see `Activity`). */
export async function readActivity(dirGiven: string, options: ActivityOptions): Promise<Activity> {
  const absolute = resolve(dirGiven);
  try {
    if (!statSync(absolute).isDirectory()) throw new OperatorError('ACTIVITY_NO_DIRECTORY', `${absolute} is not a directory`);
  } catch (error) {
    if (error instanceof OperatorError) throw error;
    throw new OperatorError('ACTIVITY_NO_DIRECTORY', missing(error) ? `${absolute} does not exist on this host` : `${absolute} cannot be read on this host: ${(error as Error).message}`, { cause: error });
  }
  const dir = real(absolute);
  const now = options.now ?? new Date();
  const listed = await options.panes();
  const panes: PaneActivity[] = (listed ?? [])
    .filter((pane) => inside(pane.cwd, dir) || inside(pane.foregroundCwd, dir))
    .map((pane) => ({
      pane: pane.paneId,
      ...(pane.tabId ? { tab: pane.tabId } : {}),
      ...(pane.workspaceId ? { workspace: pane.workspaceId } : {}),
      ...(pane.agent ? { agent: pane.agent } : {}),
      ...(pane.status ? { status: pane.status } : {}),
      ...(pane.session ? { session: pane.session } : {}),
      ...(pane.title ? { title: pane.title } : {}),
    }));
  const projects = projectsDir(options.env);
  const sessions = transcriptsFor(dir, [dir, absolute], projects);
  const newest = sessions[0];
  const last = newest ? lastAssistantEntry(newest.path) : undefined;
  return {
    dir,
    at: now.toISOString(),
    herdr: listed !== undefined,
    panes,
    sessions: sessions.slice(0, SESSION_LIMIT).map((s) => ({ agent: 'claude', session: s.session, updatedAt: new Date(s.mtimeMs).toISOString() })),
    ...(newest ? { lastActivityAt: new Date(newest.mtimeMs).toISOString() } : {}),
    live: listed === undefined ? null : panes.some((pane) => pane.status === 'working'),
    ...(last?.text ? { lastMessage: last.text } : {}),
    ...(last?.text && last.at ? { lastMessageAt: last.at } : {}),
    projects,
  };
}
