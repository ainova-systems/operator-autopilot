import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lastAssistantMessage, readActivity } from './activity.ts';
import { listHerdrPanes, type HerdrPane } from './herdr.ts';

function fixture(): { root: string; slot: string; projects: string; env: Record<string, string>; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'operator-activity-'));
  const slot = join(root, 'work', 'slot-a2');
  mkdirSync(slot, { recursive: true });
  const config = join(root, 'claude');
  const projects = join(config, 'projects');
  mkdirSync(projects, { recursive: true });
  return { root, slot, projects, env: { CLAUDE_CONFIG_DIR: config }, done: () => rmSync(root, { recursive: true, force: true }) };
}

const line = (entry: unknown): string => `${JSON.stringify(entry)}\n`;
const assistant = (id: string, content: unknown) => line({ type: 'assistant', message: { id, role: 'assistant', content } });
const user = (text: string) => line({ type: 'user', message: { role: 'user', content: text } });

function transcript(projects: string, cwd: string, session: string, body: string, mtime: Date): string {
  const dir = join(projects, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${session}.jsonl`);
  writeFileSync(path, body);
  utimesSync(path, mtime, mtime);
  return path;
}

test('the panes working in a directory decide whether it is live, and a pane at a dialog is not', async () => {
  const f = fixture();
  try {
    const panes: HerdrPane[] = [
      { paneId: 'w4:p1A', tabId: 'w4:t1A', cwd: f.slot, agent: 'claude', status: 'idle', session: 's-1' },
      { paneId: 'w4:p1B', cwd: join(f.slot, 'Source'), agent: 'claude', status: 'blocked' },
      { paneId: 'w5:p1', cwd: `${f.slot}-other`, agent: 'claude', status: 'working' },
      { paneId: 'w4:p2', cwd: f.root, foregroundCwd: f.slot, status: 'unknown' },
    ];
    const quiet = await readActivity(f.slot, { panes: async () => panes, env: f.env });
    assert.deepEqual(quiet.panes.map((p) => p.pane), ['w4:p1A', 'w4:p1B', 'w4:p2'], 'a sibling directory sharing the prefix is not inside');
    assert.equal(quiet.live, false, 'idle, blocked and unknown are not live');
    assert.equal(quiet.herdr, true);
    const busy = await readActivity(f.slot, { panes: async () => [...panes, { paneId: 'w4:p1C', cwd: f.slot, status: 'working' }], env: f.env });
    assert.equal(busy.live, true);
    const none = await readActivity(f.slot, { panes: async () => undefined, env: f.env });
    assert.deepEqual([none.herdr, none.panes, none.live], [false, [], false]);
  } finally {
    f.done();
  }
});

test('the newest session started in the directory gives the last activity and its last message', async () => {
  const f = fixture();
  try {
    transcript(f.projects, f.slot, 'older', assistant('m0', [{ type: 'text', text: 'Earlier session.' }]), new Date('2026-12-10T18:00:00Z'));
    transcript(f.projects, `${f.slot}-other`, 'elsewhere', assistant('m9', [{ type: 'text', text: 'Not this slot.' }]), new Date('2026-12-12T00:00:00Z'));
    transcript(f.projects, f.slot, 'newest', [
      user('db migration not critical but n8n is'),
      assistant('m1', [{ type: 'text', text: 'Agreed, stopped.' }]),
      assistant('m1', [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }]),
      line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } }),
      assistant('m2', [{ type: 'text', text: 'Retry in the backend instead:' }]),
      assistant('m2', [{ type: 'text', text: 'Do it this way: 3 days, once a day?' }]),
      '{"type":"assistant","message":{"id":"m3"', // a line still being written
    ].join(''), new Date('2026-12-10T20:50:00Z'));
    const activity = await readActivity(f.slot, { panes: async () => [], env: f.env, now: new Date('2026-12-14T21:00:00Z') });
    assert.deepEqual(activity.sessions.map((s) => s.session), ['newest', 'older']);
    assert.equal(activity.lastActivityAt, '2026-12-10T20:50:00.000Z');
    assert.equal(activity.lastMessage, 'Retry in the backend instead:\nDo it this way: 3 days, once a day?');
    assert.equal(activity.at, '2026-12-14T21:00:00.000Z');
  } finally {
    f.done();
  }
});

test('a directory without sessions reports no activity time and no message', async () => {
  const f = fixture();
  try {
    const activity = await readActivity(f.slot, { panes: async () => [], env: f.env });
    assert.equal(activity.lastActivityAt, undefined);
    assert.equal(activity.lastMessage, undefined);
    assert.deepEqual(activity.sessions, []);
  } finally {
    f.done();
  }
});

test('a long last message keeps its end, and a transcript with no assistant text has no message', () => {
  const f = fixture();
  try {
    const long = transcript(f.projects, f.slot, 'long', assistant('m', `${'x'.repeat(5000)} the question?`), new Date());
    const message = lastAssistantMessage(long)!;
    assert.ok(message.startsWith('…') && message.endsWith('the question?') && message.length === 3001);
    const silent = transcript(f.projects, f.slot, 'silent', user('hello') + assistant('m', [{ type: 'tool_use', id: 't', name: 'Read', input: {} }]), new Date());
    assert.equal(lastAssistantMessage(silent), undefined);
  } finally {
    f.done();
  }
});

test('a slot path longer than claude\'s project name limit is found by its prefix', async () => {
  const f = fixture();
  try {
    const deep = join(f.slot, 'd'.repeat(220));
    mkdirSync(deep, { recursive: true });
    const name = deep.replace(/[^a-zA-Z0-9]/g, '-');
    const dir = join(f.projects, `${name.slice(0, 200)}-abc123`);
    mkdirSync(dir);
    writeFileSync(join(dir, 'deep.jsonl'), assistant('m', [{ type: 'text', text: 'Deep.' }]));
    const activity = await readActivity(deep, { panes: async () => [], env: f.env });
    assert.equal(activity.lastMessage, 'Deep.');
  } finally {
    f.done();
  }
});

test('herdr pane list is read into panes, and an unreachable herdr reads as none', async () => {
  const listed = JSON.stringify({ id: 'cli:pane:list', result: { type: 'pane_list', panes: [
    { pane_id: 'w4:p1A', tab_id: 'w4:t1A', workspace_id: 'w4', cwd: '/w/a2', foreground_cwd: '/w/a2', agent: 'claude', agent_status: 'idle', agent_session: { agent: 'claude', value: 's-1' }, terminal_title_stripped: 'Operator-implement' },
    { pane_id: 'w1:p1', cwd: '/w', agent_status: 'unknown', terminal_title_stripped: '' },
    { tab_id: 'no-pane' },
  ] } });
  const panes = await listHerdrPanes(async (args) => { assert.deepEqual(args, ['pane', 'list']); return listed; });
  assert.deepEqual(panes, [
    { paneId: 'w4:p1A', tabId: 'w4:t1A', workspaceId: 'w4', cwd: '/w/a2', foregroundCwd: '/w/a2', agent: 'claude', status: 'idle', session: 's-1', title: 'Operator-implement' },
    { paneId: 'w1:p1', cwd: '/w', status: 'unknown' },
  ]);
  assert.equal(await listHerdrPanes(async () => { throw new Error('no socket'); }), undefined);
});
