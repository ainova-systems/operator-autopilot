import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { lastAssistantMessage, readActivity } from './activity.ts';
import { listHerdrPanes, type HerdrPane } from './herdr.ts';
import { CLI_ENTRY } from './launch.ts';

function fixture(): { root: string; work: string; projects: string; env: Record<string, string>; done: () => void } {
  // The real path: on macOS the temporary folder is reached through a symlink (/var -> /private/var).
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'operator-activity-')));
  const work = join(root, 'work', 'member-1');
  mkdirSync(work, { recursive: true });
  const config = join(root, 'claude');
  const projects = join(config, 'projects');
  mkdirSync(projects, { recursive: true });
  return { root, work, projects, env: { CLAUDE_CONFIG_DIR: config }, done: () => rmSync(root, { recursive: true, force: true }) };
}

const line = (entry: unknown): string => `${JSON.stringify(entry)}\n`;
const assistant = (id: string, content: unknown, extra: Record<string, unknown> = {}) => line({ type: 'assistant', ...extra, message: { id, role: 'assistant', content } });
const user = (text: string, cwd?: string) => line({ type: 'user', ...(cwd ? { cwd } : {}), message: { role: 'user', content: text } });

function transcript(projects: string, cwd: string, session: string, body: string, mtime = new Date()): string {
  const dir = join(projects, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${session}.jsonl`);
  writeFileSync(path, body);
  utimesSync(path, mtime, mtime);
  return path;
}

test('the panes working in a directory decide whether it is live; a pane at a dialog is not, and without herdr nobody can tell', async () => {
  const f = fixture();
  try {
    const panes: HerdrPane[] = [
      { paneId: 'p1', tabId: 't1', cwd: f.work, agent: 'claude', status: 'idle', session: 's-1' },
      { paneId: 'p2', cwd: join(f.work, 'sub'), agent: 'claude', status: 'blocked' },
      { paneId: 'p3', cwd: `${f.work}-other`, agent: 'claude', status: 'working' },
      { paneId: 'p4', cwd: f.root, foregroundCwd: f.work, status: 'unknown' },
    ];
    const quiet = await readActivity(f.work, { panes: async () => panes, env: f.env });
    assert.deepEqual(quiet.panes.map((p) => p.pane), ['p1', 'p2', 'p4'], 'a sibling directory sharing the prefix is not inside');
    assert.equal(quiet.live, false, 'idle, blocked and unknown are not live');
    assert.equal(quiet.herdr, true);
    const busy = await readActivity(f.work, { panes: async () => [...panes, { paneId: 'p5', cwd: f.work, status: 'working' }], env: f.env });
    assert.equal(busy.live, true);
    const unknown = await readActivity(f.work, { panes: async () => undefined, env: f.env });
    assert.deepEqual([unknown.herdr, unknown.panes, unknown.live], [false, [], null]);
  } finally {
    f.done();
  }
});

test('a directory reached through a symlink matches the panes that name its real path', async () => {
  const f = fixture();
  try {
    const link = join(f.root, 'link');
    symlinkSync(f.work, link);
    const activity = await readActivity(link, { panes: async () => [{ paneId: 'p1', cwd: f.work, status: 'working' }], env: f.env });
    assert.equal(activity.dir, f.work);
    assert.equal(activity.live, true);
  } finally {
    f.done();
  }
});

test('the newest session in the directory or below it gives the last activity and its last message; a sibling does not count', async () => {
  const f = fixture();
  try {
    transcript(f.projects, f.work, 'older', user('Start.', f.work) + assistant('m0', [{ type: 'text', text: 'Earlier reply.' }]), new Date('2026-01-10T08:00:00Z'));
    transcript(f.projects, `${f.work}-other`, 'sibling', user('Start.', `${f.work}-other`) + assistant('m9', [{ type: 'text', text: 'Not this directory.' }]), new Date('2026-01-12T00:00:00Z'));
    mkdirSync(join(f.work, 'sub'));
    transcript(f.projects, join(f.work, 'sub'), 'below', [
      user('Change the retry.', join(f.work, 'sub')),
      assistant('m1', [{ type: 'text', text: 'Stopped.' }]),
      assistant('m1', [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }]),
      line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } }),
      assistant('m2', [{ type: 'text', text: 'Two options:' }]),
      assistant('m2', [{ type: 'text', text: 'Which one?' }]),
      assistant('sub-1', [{ type: 'text', text: 'A sub-agent reply.' }], { isSidechain: true }),
      assistant('err', [{ type: 'text', text: 'API Error: overloaded' }], { isApiErrorMessage: true }),
      '{"type":"assistant","message":{"id":"m3"', // a line still being written
    ].join(''), new Date('2026-01-10T10:00:00Z'));
    const activity = await readActivity(f.work, { panes: async () => [], env: f.env, now: new Date('2026-01-14T00:00:00Z') });
    assert.deepEqual(activity.sessions.map((s) => s.session), ['below', 'older']);
    assert.equal(activity.lastActivityAt, '2026-01-10T10:00:00.000Z');
    assert.equal(activity.lastMessage, 'Two options:\nWhich one?');
    assert.equal(activity.at, '2026-01-14T00:00:00.000Z');
  } finally {
    f.done();
  }
});

test('a directory without sessions reports no activity time and no message', async () => {
  const f = fixture();
  try {
    const activity = await readActivity(f.work, { panes: async () => [], env: f.env });
    assert.equal(activity.lastActivityAt, undefined);
    assert.equal(activity.lastMessage, undefined);
    assert.deepEqual(activity.sessions, []);
  } finally {
    f.done();
  }
});

test('what cannot be read is an error, not an empty answer', async () => {
  const f = fixture();
  try {
    await assert.rejects(readActivity(join(f.root, 'missing'), { panes: async () => [], env: f.env }), /does not exist on this host/);
    await assert.rejects(readActivity(f.work, { panes: async () => [], env: { CLAUDE_CONFIG_DIR: 'relative/claude' } }), /CLAUDE_CONFIG_DIR is relative/);
  } finally {
    f.done();
  }
});

test('a long last message keeps its end, a huge last entry widens the read, and no reply means no message', () => {
  const f = fixture();
  try {
    const long = transcript(f.projects, f.work, 'long', assistant('m', `${'x'.repeat(5000)} the question?`));
    const message = lastAssistantMessage(long)!;
    assert.ok(message.startsWith('…') && message.endsWith('the question?') && message.length === 3001);
    const huge = transcript(f.projects, f.work, 'huge', assistant('m', [{ type: 'text', text: 'Asked first?' }]) + user('y'.repeat(700 * 1024)));
    assert.equal(lastAssistantMessage(huge), 'Asked first?');
    // More than every bounded read without a reply: the whole file is read.
    const vast = transcript(f.projects, f.work, 'vast', assistant('m', [{ type: 'text', text: 'Asked long ago?' }]) + user('z'.repeat(9 * 1024 * 1024)));
    assert.equal(lastAssistantMessage(vast), 'Asked long ago?');
    const silent = transcript(f.projects, f.work, 'silent', user('hello') + assistant('m', [{ type: 'tool_use', id: 't', name: 'Read', input: {} }]));
    assert.equal(lastAssistantMessage(silent), undefined);
  } finally {
    f.done();
  }
});

test("a directory path longer than claude's project name limit is found by its prefix and its transcripts' cwd", async () => {
  const f = fixture();
  try {
    const deep = join(f.work, 'd'.repeat(220));
    mkdirSync(deep, { recursive: true });
    const name = deep.replace(/[^a-zA-Z0-9]/g, '-');
    const own = join(f.projects, `${name.slice(0, 200)}-abc123`);
    mkdirSync(own);
    writeFileSync(join(own, 'deep.jsonl'), user('Go.', deep) + assistant('m', [{ type: 'text', text: 'Deep.' }]));
    const other = join(f.projects, `${name.slice(0, 200)}-def456`);
    mkdirSync(other);
    writeFileSync(join(other, 'other.jsonl'), user('Go.', `${deep}x`) + assistant('m', [{ type: 'text', text: 'Another directory.' }]));
    utimesSync(join(other, 'other.jsonl'), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    const activity = await readActivity(deep, { panes: async () => [], env: f.env });
    assert.deepEqual(activity.sessions.map((s) => s.session), ['deep']);
    assert.equal(activity.lastMessage, 'Deep.');
  } finally {
    f.done();
  }
});

test('what cannot be told about a session errs toward busy, and a lossy name is told apart by the transcript', async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.work, 'sub'));
    // A first entry of megabytes of pasted text still names where the session ran.
    transcript(f.projects, join(f.work, 'sub'), 'pasted', user('p'.repeat(3 * 1024 * 1024), join(f.work, 'sub')) + assistant('m', [{ type: 'text', text: 'Read it?' }], { timestamp: '2026-01-10T10:00:00Z' }), new Date('2026-01-10T10:00:00Z'));
    // A transcript that never says where it ran counts as this directory's.
    transcript(f.projects, join(f.work, 'sub'), 'nameless', assistant('m', [{ type: 'text', text: 'Older.' }]), new Date('2026-01-09T10:00:00Z'));
    // <dir>-b and <dir>/b share a project name; the transcript tells them apart.
    mkdirSync(`${f.work}-b`);
    transcript(f.projects, `${f.work}-b`, 'sibling', user('Go.', `${f.work}-b`) + assistant('m', [{ type: 'text', text: 'Elsewhere.' }]), new Date('2026-01-11T10:00:00Z'));
    const activity = await readActivity(f.work, { panes: async () => [], env: f.env });
    assert.deepEqual(activity.sessions.map((s) => s.session), ['pasted', 'nameless']);
    assert.equal(activity.lastMessage, 'Read it?');
    assert.equal(activity.lastMessageAt, '2026-01-10T10:00:00.000Z');
    assert.equal(activity.projects, f.projects);
  } finally {
    f.done();
  }
});

test('a project named after the symlink a session was started through is found', async () => {
  const f = fixture();
  try {
    const link = join(f.root, 'link');
    symlinkSync(f.work, link);
    transcript(f.projects, link, 'via-link', user('Go.', link) + assistant('m', [{ type: 'text', text: 'Via the link.' }]));
    const activity = await readActivity(link, { panes: async () => [], env: f.env });
    assert.equal(activity.lastMessage, 'Via the link.');
  } finally {
    f.done();
  }
});

test('a projects directory that cannot be read is an error; one claude never made is no sessions', async () => {
  const f = fixture();
  try {
    const none = await readActivity(f.work, { panes: async () => [], env: { CLAUDE_CONFIG_DIR: join(f.root, 'never') } });
    assert.deepEqual([none.sessions, none.projects], [[], join(f.root, 'never', 'projects')]);
    writeFileSync(join(f.root, 'file'), '');
    await assert.rejects(readActivity(f.work, { panes: async () => [], env: { CLAUDE_CONFIG_DIR: join(f.root, 'file') } }), /ENOTDIR/);
  } finally {
    f.done();
  }
});

test('a sub-agent writing under its session keeps the session active, and odd lines neither crash nor count', async () => {
  const f = fixture();
  try {
    transcript(f.projects, f.work, 'parent', user('Go.', f.work) + assistant('m', [{ type: 'text', text: 'Delegating.' }]) + 'null\n42\n[1]\n"x"\n', new Date('2026-01-10T08:00:00Z'));
    const below = join(f.projects, f.work.replace(/[^a-zA-Z0-9]/g, '-'), 'parent', 'subagents');
    mkdirSync(below, { recursive: true });
    writeFileSync(join(below, 'agent-1.jsonl'), user('Work.'));
    utimesSync(join(below, 'agent-1.jsonl'), new Date('2026-01-10T09:30:00Z'), new Date('2026-01-10T09:30:00Z'));
    utimesSync(below, new Date('2026-01-10T08:00:00Z'), new Date('2026-01-10T08:00:00Z'));
    utimesSync(join(below, '..'), new Date('2026-01-10T08:00:00Z'), new Date('2026-01-10T08:00:00Z'));
    const activity = await readActivity(f.work, { panes: async () => [], env: f.env });
    assert.equal(activity.lastActivityAt, '2026-01-10T09:30:00.000Z');
    assert.equal(activity.lastMessage, 'Delegating.');
  } finally {
    f.done();
  }
});

test('a herdr answer without its list of panes is an error, not an empty slot', async () => {
  await assert.rejects(listHerdrPanes(async () => JSON.stringify({ result: { type: 'pane_list' } })), /without a list of panes/);
});

test('herdr pane list is read into panes, and an unreachable herdr reads as none', async () => {
  const listed = JSON.stringify({ id: 'cli:pane:list', result: { type: 'pane_list', panes: [
    { pane_id: 'w1:p2', tab_id: 'w1:t2', workspace_id: 'w1', cwd: '/w/m1', foreground_cwd: '/w/m1', agent: 'claude', agent_status: 'idle', agent_session: { agent: 'claude', value: 's-1' }, terminal_title_stripped: 'A task' },
    { pane_id: 'w1:p1', cwd: '/w', agent_status: 'unknown', terminal_title_stripped: '' },
    { tab_id: 'no-pane' },
  ] } });
  const panes = await listHerdrPanes(async (args) => { assert.deepEqual(args, ['pane', 'list']); return listed; });
  assert.deepEqual(panes, [
    { paneId: 'w1:p2', tabId: 'w1:t2', workspaceId: 'w1', cwd: '/w/m1', foregroundCwd: '/w/m1', agent: 'claude', status: 'idle', session: 's-1', title: 'A task' },
    { paneId: 'w1:p1', cwd: '/w', status: 'unknown' },
  ]);
  assert.equal(await listHerdrPanes(async () => { throw new Error('no socket'); }), undefined);
});

test('operator activity prints the reading as JSON, and fails on a directory that is not there', async () => {
  const f = fixture();
  const run = promisify(execFile);
  // No manifest and no terminal on PATH: the reading still answers, with liveness unknown.
  const env: Record<string, string | undefined> = { ...process.env, ...f.env, HERDR_SOCKET_PATH: join(f.root, 'no-herdr.sock'), PATH: join(f.root, 'no-bin') };
  delete env['OPERATOR_MANIFEST'];
  try {
    transcript(f.projects, f.work, 's', user('Go.', f.work) + assistant('m', [{ type: 'text', text: 'Done?' }]));
    const { stdout } = await run(process.execPath, [CLI_ENTRY, 'activity', f.work, '--json'], { env });
    const activity = JSON.parse(stdout) as { dir: string; lastMessage: string; sessions: unknown[]; live: unknown };
    assert.equal(activity.dir, f.work);
    assert.equal(activity.live, null);
    assert.equal(activity.lastMessage, 'Done?');
    assert.equal(activity.sessions.length, 1);
    await assert.rejects(run(process.execPath, [CLI_ENTRY, 'activity', join(f.root, 'missing')], { env }), (error: { code?: number; stderr?: string }) => error.code === 1 && /does not exist on this host/.test(error.stderr ?? ''));
  } finally {
    f.done();
  }
});
