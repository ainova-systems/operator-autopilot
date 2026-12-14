import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { claudeProjectName, PROJECT_DIR_LIMIT } from './claude-session.ts';
import { OperatorError } from './errors.ts';
import type { HerdrPane } from './herdr.ts';

/** How much of a transcript's end is read for its last message, and how far a read widens. */
const TAIL_BYTES = [512 * 1024, 8 * 1024 * 1024];
/** How much of a transcript's start is read for the directory its session ran in. */
const HEAD_BYTES = 64 * 1024;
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
 * there, a runtime run's own included.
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
}

export interface ActivityOptions {
  /** herdr's panes, or undefined when herdr is not reachable on this host. */
  panes: () => Promise<HerdrPane[] | undefined>;
  env: Record<string, string | undefined>;
  now?: Date;
}

function real(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

function inside(path: string | undefined, dir: string): boolean {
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

/** The directory a transcript's session ran in, from the first entry near its start that names one. */
function transcriptCwd(path: string): string | undefined {
  for (const line of readRange(path, 0, HEAD_BYTES).split('\n')) {
    try {
      const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
      if (typeof cwd === 'string' && cwd) return cwd;
    } catch { /* a line cut by the read, or not JSON */ }
  }
  return undefined;
}

interface Transcript { session: string; path: string; mtimeMs: number }

function transcriptsIn(project: string): Transcript[] {
  return readdirSync(project)
    .filter((file) => file.endsWith('.jsonl'))
    .flatMap((file) => {
      const path = join(project, file);
      try { return [{ session: file.slice(0, -'.jsonl'.length), path, mtimeMs: statSync(path).mtimeMs }]; } catch { return []; }
    });
}

/**
 * The Claude transcripts of sessions started in `dir` or below it, newest first. claude names a
 * project directory after the session's cwd (`claudeProjectName`), so a name beginning with the
 * directory's own and a `-` may be a subdirectory - or a sibling such as `<dir>-other`; a candidate
 * counts only when its transcripts say they ran inside `dir`.
 */
function transcriptsFor(dir: string, env: Record<string, string | undefined>): Transcript[] {
  const configured = env['CLAUDE_CONFIG_DIR'];
  if (configured && !isAbsolute(configured)) throw new OperatorError('ACTIVITY_UNKNOWN', `CLAUDE_CONFIG_DIR is relative (${configured}); where claude keeps its sessions is not documented then`);
  const projects = join(configured || env['HOME'] || homedir(), ...(configured ? [] : ['.claude']), 'projects');
  let names: string[];
  try { names = readdirSync(projects); } catch { return []; }
  const own = claudeProjectName(dir);
  const found: Transcript[] = [];
  for (const name of names) {
    const exact = name === own || (own.length > PROJECT_DIR_LIMIT && name.startsWith(`${own.slice(0, PROJECT_DIR_LIMIT)}-`));
    const below = !exact && name.startsWith(`${own.slice(0, PROJECT_DIR_LIMIT)}-`);
    if (!exact && !below) continue;
    let transcripts: Transcript[];
    try { transcripts = transcriptsIn(join(projects, name)); } catch { continue; }
    // A shortened name, or a longer one, is the same prefix for many directories: the transcript decides.
    const verify = below || own.length > PROJECT_DIR_LIMIT;
    found.push(...(verify ? transcripts.filter((t) => inside(transcriptCwd(t.path), dir)) : transcripts));
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

interface TranscriptEntry { type?: string; isSidechain?: boolean; isApiErrorMessage?: boolean; message?: { id?: string; content?: unknown } }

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
 * it when that holds no message - a single huge entry can fill the first read.
 */
export function lastAssistantMessage(path: string): string | undefined {
  const size = statSync(path).size;
  for (const bytes of TAIL_BYTES) {
    const start = Math.max(0, size - bytes);
    const text = readRange(path, start, size - start);
    // A read that starts mid-file starts mid-line: that first piece is not a record.
    const lines = (start === 0 ? text : text.slice(text.indexOf('\n') + 1)).split('\n');
    const entries: TranscriptEntry[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try { entries.push(JSON.parse(line) as TranscriptEntry); } catch { /* a line still being written */ }
    }
    const last = entries.findLastIndex(said);
    if (last >= 0) {
      const id = entries[last]!.message?.id;
      let first = last;
      while (id && first > 0 && entries[first - 1]!.type === 'assistant' && entries[first - 1]!.message?.id === id) first -= 1;
      const message = entries.slice(first, last + 1).filter(said).map(textOf).join('\n').trim();
      return message.length > MESSAGE_LIMIT ? `…${message.slice(-MESSAGE_LIMIT)}` : message;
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
    throw new OperatorError('ACTIVITY_NO_DIRECTORY', `${absolute} does not exist on this host`, { cause: error });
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
  const sessions = transcriptsFor(dir, options.env);
  const newest = sessions[0];
  const lastMessage = newest ? lastAssistantMessage(newest.path) : undefined;
  return {
    dir,
    at: now.toISOString(),
    herdr: listed !== undefined,
    panes,
    sessions: sessions.slice(0, SESSION_LIMIT).map((s) => ({ agent: 'claude', session: s.session, updatedAt: new Date(s.mtimeMs).toISOString() })),
    ...(newest ? { lastActivityAt: new Date(newest.mtimeMs).toISOString() } : {}),
    live: listed === undefined ? null : panes.some((pane) => pane.status === 'working'),
    ...(lastMessage ? { lastMessage } : {}),
  };
}
