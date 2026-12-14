import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { HerdrPane } from './herdr.ts';
import { claudeProjectDirs } from './claude-session.ts';

/** How much of a transcript's end is read for its last message. */
const TAIL_BYTES = 512 * 1024;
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
 * it, the newest Claude sessions started there, and the last message the newest one wrote. `live` is
 * true while a pane there reads `working`. A pane at a dialog reads `blocked` and is not live: it
 * waits for a person.
 */
export interface Activity {
  dir: string;
  at: string;
  herdr: boolean;
  panes: PaneActivity[];
  sessions: SessionActivity[];
  lastActivityAt?: string;
  live: boolean;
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
  return resolved === dir || resolved.startsWith(`${dir}/`);
}

function newestSessions(dir: string, env: Record<string, string | undefined>): { session: string; path: string; mtimeMs: number }[] {
  const configured = env['CLAUDE_CONFIG_DIR'];
  if (configured && !isAbsolute(configured)) return [];
  const projects = join(configured || env['HOME'] || homedir(), ...(configured ? [] : ['.claude']), 'projects');
  const found: { session: string; path: string; mtimeMs: number }[] = [];
  for (const project of claudeProjectDirs(projects, dir)) {
    let files: string[];
    try { files = readdirSync(project); } catch { continue; }
    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue;
      const path = join(project, file);
      try { found.push({ session: file.slice(0, -'.jsonl'.length), path, mtimeMs: statSync(path).mtimeMs }); } catch { /* removed meanwhile */ }
    }
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function tail(path: string): string {
  const size = statSync(path).size;
  const start = Math.max(0, size - TAIL_BYTES);
  const buffer = Buffer.alloc(size - start);
  const fd = openSync(path, 'r');
  try { readSync(fd, buffer, 0, buffer.length, start); } finally { closeSync(fd); }
  const text = buffer.toString('utf8');
  // A tail that starts mid-file starts mid-line: that first piece is not a record.
  return start === 0 ? text : text.slice(text.indexOf('\n') + 1);
}

interface TranscriptEntry { type?: string; message?: { id?: string; content?: unknown } }

function textOf(entry: TranscriptEntry): string {
  const content = entry.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is { type: string; text: string } => typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'text' && typeof (part as { text?: unknown }).text === 'string')
    .map((part) => part.text)
    .join('\n');
}

/**
 * The text of the last assistant message in a Claude transcript, cut to its last
 * `MESSAGE_LIMIT` characters, or undefined when the end read holds none. claude writes one message
 * as several entries sharing its id, so the entries of that message are joined.
 */
export function lastAssistantMessage(path: string): string | undefined {
  let text: string;
  try { text = tail(path); } catch { return undefined; }
  const entries: TranscriptEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { entries.push(JSON.parse(line) as TranscriptEntry); } catch { /* a line still being written */ }
  }
  const last = entries.findLastIndex((entry) => entry.type === 'assistant' && textOf(entry).trim() !== '');
  if (last < 0) return undefined;
  const id = entries[last]!.message?.id;
  let first = last;
  while (id && first > 0 && entries[first - 1]!.type === 'assistant' && entries[first - 1]!.message?.id === id) first -= 1;
  const message = entries.slice(first, last + 1).map(textOf).filter((part) => part.trim()).join('\n').trim();
  return message.length > MESSAGE_LIMIT ? `…${message.slice(-MESSAGE_LIMIT)}` : message;
}

/** Reads what works in `dir` on this host (see `Activity`). */
export async function readActivity(dirGiven: string, options: ActivityOptions): Promise<Activity> {
  const dir = real(dirGiven);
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
  const sessions = newestSessions(dir, options.env);
  const newest = sessions[0];
  const lastMessage = newest ? lastAssistantMessage(newest.path) : undefined;
  return {
    dir,
    at: now.toISOString(),
    herdr: listed !== undefined,
    panes,
    sessions: sessions.slice(0, SESSION_LIMIT).map((s) => ({ agent: 'claude', session: s.session, updatedAt: new Date(s.mtimeMs).toISOString() })),
    ...(newest ? { lastActivityAt: new Date(newest.mtimeMs).toISOString() } : {}),
    live: panes.some((pane) => pane.status === 'working'),
    ...(lastMessage ? { lastMessage } : {}),
  };
}
