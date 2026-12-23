import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { countingErrors, DiskReader, ErrorTally, HEALTH_EPISODES_COLLECTION, healthLine, HealthWatch, isHealthRecord, scrub, type HealthEpisode, type HostHealth } from './health.ts';
import { createLogger } from './log.ts';
import { createFileBackend } from './state/file.ts';
import type { DocStore } from './state/types.ts';

const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function store(): DocStore {
  const dir = mkdtempSync(join(tmpdir(), 'operator-health-'));
  dirs.push(dir);
  return createFileBackend(dir, 'test').docs;
}

const T0 = Date.parse('2026-12-16T12:00:00.000Z');
const at = (minutes: number): Date => new Date(T0 + minutes * 60_000);

function record(host: string, written: Date, overrides: Partial<HostHealth> = {}): HostHealth {
  return {
    schema: 1,
    host,
    at: written.toISOString(),
    startedAt: at(-600).toISOString(),
    version: '1.0.0',
    disk: { freeBytes: 50, totalBytes: 100 },
    errors: { lastHour: 0, spans: 0, recent: [] },
    starts: [],
    ...overrides,
  };
}

type Raised = { minute: number; name: string; id: string };

/** Judges every five minutes from `from` to `to`, the way the primary sweeps, and answers every event raised. */
async function sweep(watch: HealthWatch, from: number, to: number, records: (minute: number) => unknown[], hosts = ['vm1', 'vm2']): Promise<Raised[]> {
  const raised: Raised[] = [];
  for (let minute = from; minute <= to; minute += 5) {
    const items = records(minute).map((value, index) => ({ key: String((value as { host?: unknown } | null)?.host ?? index), value }));
    for (const event of await watch.judge(items, hosts, at(minute))) raised.push({ minute, name: event.name, id: event.id });
  }
  return raised;
}

const unique = (events: Raised[]): string[] => [...new Set(events.map((event) => event.id))];
const everyFive = (m: number): Date => at(m);

test('hosts that write every five minutes raise nothing', async () => {
  assert.deepEqual(await sweep(new HealthWatch(store()), 0, 120, (m) => [record('vm1', everyFive(m)), record('vm2', everyFive(m))]), []);
});

test('a host whose record stops changing is reported once its silence passes the limit, with one id for the whole silence', async () => {
  const docs = store();
  const events = await sweep(new HealthWatch(docs), 0, 60, (m) => [record('vm1', at(m)), record('vm2', at(Math.min(m, 10)))]);
  assert.equal(events[0]?.minute, 25);
  assert.deepEqual(unique(events), [`host-silent:vm2:${at(10).toISOString()}`]);
  const [episode] = (await docs.list<HealthEpisode>(HEALTH_EPISODES_COLLECTION)).map((item) => item.value);
  assert.deepEqual(episode, { host: 'vm2', name: 'host-silent', since: at(10).toISOString() });
});

test('a host that writes again ends its silence, and a later silence is a new event', async () => {
  const docs = store();
  const watch = new HealthWatch(docs);
  const written = (m: number): Date => at(m < 10 ? m : m < 40 ? 10 : m < 50 ? m : 50);
  const events = await sweep(watch, 0, 80, (m) => [record('vm2', written(m))], ['vm2']);
  assert.deepEqual(unique(events), [`host-silent:vm2:${at(10).toISOString()}`, `host-silent:vm2:${at(50).toISOString()}`]);
});

test('a host whose clock runs well behind is judged by when its record changes, never by its own time', async () => {
  assert.deepEqual(await sweep(new HealthWatch(store()), 0, 120, (m) => [record('vm1', at(m)), record('vm2', at(m - 25))]), []);
});

test('after the primary could not judge for a while, every host starts afresh, judged on its content only once it writes anew', async () => {
  const watch = new HealthWatch(store());
  await sweep(watch, 0, 10, (m) => [record('vm1', at(m)), record('vm2', at(m))]);
  // Nobody could write or judge from minute 10 to 40.
  assert.deepEqual(await watch.judge([{ key: 'vm1', value: record('vm1', at(10)) }, { key: 'vm2', value: record('vm2', at(10)) }], ['vm1', 'vm2'], at(40)), []);
  assert.deepEqual(await sweep(watch, 45, 50, (m) => [record('vm1', at(m)), record('vm2', at(10))]), []);
  assert.deepEqual(unique(await sweep(watch, 55, 55, (m) => [record('vm1', at(m)), record('vm2', at(10))])), [`host-silent:vm2:${at(10).toISOString()}`]);
});

test('errors a host logged within an hour of failing to write its record are the state backend\'s, and are not reported', async () => {
  const outage = { lastHour: 100, spans: 3, recent: ['tick failed; retrying next tick: backend unreachable'] };
  // A nine-minute outage: the primary judged at 90 and 99, too short a gap to start afresh.
  const watch = new HealthWatch(store());
  await sweep(watch, 0, 90, (m) => [record('vm1', at(m))], ['vm1']);
  assert.deepEqual(await watch.judge([{ key: 'vm1', value: record('vm1', at(99), { errors: outage, writeFailedAt: at(96).toISOString() }) }], ['vm1'], at(99)), []);
  const later = await sweep(watch, 104, 164, (m) => [record('vm1', at(m), { errors: outage, writeFailedAt: at(96).toISOString() })], ['vm1']);
  assert.equal(later[0]?.minute, 159);
  assert.deepEqual(unique(later), [`errors:vm1:${at(159).toISOString()}`], 'errors that go on an hour after the backend came back are the host\'s');
  const same = new HealthWatch(store());
  await sweep(same, 0, 90, (m) => [record('vm1', at(m))], ['vm1']);
  assert.equal((await same.judge([{ key: 'vm1', value: record('vm1', at(99), { errors: outage }) }], ['vm1'], at(99))).length, 1, 'the same errors with every write landing are reported');
});

test('a primary that just started gives each host the full limit, and raises an episode another primary opened under the same id', async () => {
  const docs = store();
  const first = await sweep(new HealthWatch(docs), 0, 20, () => [record('vm2', at(-120))], ['vm2']);
  const second = await sweep(new HealthWatch(docs), 30, 50, () => [record('vm2', at(-120))], ['vm2']);
  assert.deepEqual(first.map((event) => event.minute), [15, 20]);
  assert.deepEqual(second.map((event) => event.minute), [45, 50]);
  assert.deepEqual(unique([...first, ...second]), [`host-silent:vm2:${at(-120).toISOString()}`]);
});

test('a standing low disk keeps its one event across a primary restart', async () => {
  const docs = store();
  const low = { freeBytes: 8, totalBytes: 100 };
  const first = await sweep(new HealthWatch(docs), 0, 30, (m) => [record('vm1', at(m), { disk: low })], ['vm1']);
  const second = await sweep(new HealthWatch(docs), 40, 70, (m) => [record('vm1', at(m), { disk: low })], ['vm1']);
  assert.deepEqual(unique([...first, ...second]), [`disk-low:vm1:${at(5).toISOString()}`]);
  assert.ok(second.length > 0, 'the restarted primary still sees it, under the same id');
});

test('a dead host\'s last record is not judged on its content after a primary restart', async () => {
  const docs = store();
  const stale = record('vm2', at(-120), { disk: { freeBytes: 1, totalBytes: 100 }, errors: { lastHour: 50, spans: 9, recent: ['x'] } });
  const events = await sweep(new HealthWatch(docs), 0, 30, () => [stale], ['vm2']);
  assert.deepEqual([...new Set(events.map((event) => event.name))], ['host-silent']);
});

test('a low disk is one event per episode, and one hovering around the limit does not flap', async () => {
  const watch = new HealthWatch(store());
  const free = (m: number): number => (m < 30 ? 9 : m < 50 ? 11 : m < 70 ? 9.5 : m < 90 ? 13 : 8);
  const events = await sweep(watch, 0, 100, (m) => [record('vm1', at(m), { disk: { freeBytes: free(m), totalBytes: 100 } })], ['vm1']);
  assert.deepEqual(unique(events), [`disk-low:vm1:${at(5).toISOString()}`, `disk-low:vm1:${at(90).toISOString()}`]);
});

test('a disk that cannot be read is reported with why, as one event', async () => {
  const watch = new HealthWatch(store());
  const unreadable = { error: 'reading the disk did not answer within 10 s' };
  const events = await sweep(watch, 0, 30, (m) => [record('vm1', at(m), { disk: unreadable })], ['vm1']);
  assert.deepEqual(unique(events), [`disk-unreadable:vm1:${at(5).toISOString()}`]);
});

test('errors are reported when they recur over three five-minute spans, not for one burst', async () => {
  const watch = new HealthWatch(store());
  const errors = (m: number): HostHealth['errors'] => (m <= 65 ? { lastHour: 0, spans: 0, recent: [] } : m === 70 ? { lastHour: 40, spans: 2, recent: ['tick failed'] } : { lastHour: 3, spans: 3, recent: ['a', 'b', 'c'] });
  const events = await sweep(watch, 0, 80, (m) => [record('vm1', at(m), { errors: errors(m) })], ['vm1']);
  assert.deepEqual(events.map((event) => [event.minute, event.name]), [[75, 'errors'], [80, 'errors']]);
  assert.deepEqual(unique(events), [`errors:vm1:${at(75).toISOString()}`]);
});

test('a host whose daemons started three times within an hour is in a restart loop, raised once across a primary restart', async () => {
  const docs = store();
  const starts = (m: number): string[] => [m - 10, m - 5, m].filter((s) => s >= 0).map((s) => at(s).toISOString());
  const first = await sweep(new HealthWatch(docs), 0, 30, (m) => [record('vm1', at(m), { startedAt: at(m).toISOString(), starts: starts(m) })], ['vm1']);
  const second = await sweep(new HealthWatch(docs), 40, 70, (m) => [record('vm1', at(m), { startedAt: at(m).toISOString(), starts: starts(m) })], ['vm1']);
  assert.equal(first[0]?.minute, 10);
  assert.deepEqual(unique([...first, ...second]), [`restarts:vm1:${at(10).toISOString()}`]);
  assert.deepEqual(await sweep(new HealthWatch(store()), 0, 60, (m) => [record('vm1', at(m), { starts: [at(0).toISOString()] })], ['vm1']), [], 'one long-running daemon is no loop');
});

test('the primary judges its own record, just written, at once: a primary that keeps restarting is seen', async () => {
  const looping = record('vm1', at(0), { starts: [at(-4), at(-2), at(0)].map((d) => d.toISOString()) });
  const events = await new HealthWatch(store()).judge([{ key: 'vm1', value: looping }, { key: 'vm2', value: record('vm2', at(0), { starts: looping.starts }) }], ['vm1', 'vm2'], at(0), 'vm1');
  assert.deepEqual(events.map((event) => event.id), [`restarts:vm1:${at(0).toISOString()}`], 'another host\'s record waits until it is seen written anew');
});

test('a host whose judgement fails keeps no other host from being judged', async () => {
  const docs = store();
  const failing: DocStore = { ...docs, create: async (collection, key, value, ttl) => { if (key.endsWith('.vm1')) throw new Error('backend answered 500'); return docs.create(collection, key, value, ttl); } };
  const lines: string[] = [];
  const watch = new HealthWatch(failing, createLogger({ write: (line) => lines.push(line) }));
  const low = { freeBytes: 1, totalBytes: 100 };
  const events = await sweep(watch, 0, 5, (m) => [record('vm1', at(m), { disk: low }), record('vm2', at(m), { disk: low })]);
  assert.deepEqual(unique(events), [`disk-low:vm2:${at(5).toISOString()}`]);
  assert.equal(lines.filter((line) => line.includes('judging a host')).length, 1);
});

test('a condition that comes and goes is one episode until it has stayed gone for an hour', async () => {
  const watch = new HealthWatch(store());
  // Errors that cross the limit every 25 minutes for three hours, then stop; then come back.
  const errors = (m: number): HostHealth['errors'] => ((m < 180 && m % 25 < 15) || m >= 300 ? { lastHour: 3, spans: 3, recent: ['x'] } : { lastHour: 2, spans: 2, recent: ['x'] });
  const disk = (m: number): HostHealth['disk'] => (m < 100 && m % 10 === 0 ? { error: 'stale file handle' } : { freeBytes: 50, totalBytes: 100 });
  const events = await sweep(watch, 0, 320, (m) => [record('vm1', at(m), { errors: errors(m), disk: disk(m) })], ['vm1']);
  assert.deepEqual(unique(events.filter((event) => event.name === 'errors')), [`errors:vm1:${at(5).toISOString()}`, `errors:vm1:${at(300).toISOString()}`]);
  assert.deepEqual(unique(events.filter((event) => event.name === 'disk-unreadable')), [`disk-unreadable:vm1:${at(10).toISOString()}`]);
});

test('records of hosts the manifest no longer names, and records this runtime cannot read, are skipped with one warning', async () => {
  const lines: string[] = [];
  const watch = new HealthWatch(store(), createLogger({ write: (line) => lines.push(line) }));
  const foreign = { host: 'vm1', at: at(0).toISOString(), disk: 'full' };
  assert.equal(isHealthRecord(foreign), false);
  assert.equal(isHealthRecord(record('vm1', at(0))), true);
  const misfiled = record('vm1', at(-500));
  let minute = -5;
  const items = (): { key: string; value: unknown }[] => [{ key: 'old', value: record('old', at(-500)) }, { key: 'vm1', value: foreign }, { key: 'copy', value: misfiled }];
  for (minute = 0; minute <= 60; minute += 5) assert.deepEqual(await watch.judge(items(), ['vm1'], at(minute)), []);
  assert.equal(lines.filter((line) => line.includes('not one this runtime reads')).length, 2, 'one warning for each unreadable record, the one under another host\'s key included');
});

test('error text is scrubbed of credentials before it leaves the host', () => {
  const cases: [string, string][] = [
    ['GET https://user:pass@example.com/x answered 401 (Authorization: Bearer abc.def)', 'GET https://[redacted]@example.com/x answered 401 (Authorization: [redacted])'],
    ['https://user:p@ss@host/x failed', 'https://[redacted]@host/x failed'],
    ['sent Bearer abc.def and Basic dXNlcjpw', 'sent Bearer [redacted] and Basic [redacted]'],
    ['Authorization: token ghp_x and more', 'Authorization: [redacted]'],
    ['Cookie: a=b; c=d', 'Cookie: [redacted]'],
    ['api_key=s3cret&page=2 TOKEN=xyz', 'api_key=[redacted]&page=2 TOKEN=[redacted]'],
    ['x-api-key: abc password: hunter2 x-auth: q session=s1 sig=zz', 'x-api-key: [redacted] password: [redacted] x-auth: [redacted] session=[redacted] sig=[redacted]'],
    ['password: "my secret pass" next', 'password: "[redacted]" next'],
    ['password=ab,cd', 'password=[redacted]'],
    ['failed: password=hunter2; error: "token=abc"', 'failed: password=[redacted]; error: "token=[redacted]"'],
    ['{\\"password\\":\\"hunter2\\",\\"ok\\":1}', '{"password":"[redacted]","ok":1}'],
    ['ran --password "two words" --pass x passphrase=y', 'ran --password "[redacted]" --pass [redacted] passphrase=[redacted]'],
    ['key wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY and eyJhbGciOi-J9_abcDEF0123456789xyzXYZ7', 'key [redacted] and [redacted]'],
    ['GET /api/v1/storage/json/operator-demo-namespace/jobs-and-more-12 for job 3f2b8c1e-9a4d-4c2b-8e1f-0a1b2c3d4e5f', 'GET /api/v1/storage/json/operator-demo-namespace/jobs-and-more-12 for job 3f2b8c1e-9a4d-4c2b-8e1f-0a1b2c3d4e5f'],
    ['{"apiKey":"abc","password":"x","ok":1}', '{"apiKey":"[redacted]","password":"[redacted]","ok":1}'],
    ['ran tool --token abc --name job', 'ran tool --token [redacted] --name job'],
    ['GET /f?X-Amz-Credential=AKIA1&X-Amz-Signature=deadbeef&a=1', 'GET /f?X-Amz-Credential=[redacted]&X-Amz-Signature=[redacted]&a=1'],
    ['leaked ghp_abcdefghijklmnopqrstuvwxyz0123 and sk-abcdefghij0123456789xyz', 'leaked [redacted] and [redacted]'],
    ['body: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 ends', 'body: [redacted] ends'],
    ['Token expired; duplicate key value violates unique constraint', 'Token expired; duplicate key value violates unique constraint'],
    ['Ainoflow POST /api/v1/storage/json/op-demo.jobs/j1 answered 500', 'Ainoflow POST /api/v1/storage/json/op-demo.jobs/j1 answered 500'],
  ];
  for (const [text, clean] of cases) assert.equal(scrub(text), clean, text);
  assert.equal(scrub('x '.repeat(400)).length, 300);
  for (const unit of ['key', 'a', 'a=', 'eyJ-', 'eyJa.', ' ', 'Bearer ', '://', '--token ', 'password: "', '\\"', 'x'.repeat(31) + ' ']) {
    const started = performance.now();
    scrub(unit.repeat(50_000));
    assert.ok(performance.now() - started < 100, `${JSON.stringify(unit)} repeated costs no time`);
  }
});

test('the error tally counts the last hour per span, keeps the newest three, survives a flood, and sees child loggers', () => {
  const tally = new ErrorTally();
  const lines: string[] = [];
  const log = countingErrors(createLogger({ write: (line) => lines.push(line) }), tally);
  log.error('tick failed; retrying next tick', { error: 'backend answered 500 (token=abc)' });
  log.child({ job: 'j1' }).error('observing a running job failed');
  log.warn('not an error');
  log.error('third');
  log.error('fourth');
  assert.equal(lines.length, 5, 'every line is still written');
  const now = Date.now();
  assert.equal(tally.lastHour(now).lastHour, 4);
  assert.deepEqual(tally.lastHour(now).recent, ['observing a running job failed', 'third', 'fourth']);
  tally.record('earlier', now - 20 * 60_000);
  tally.record('earlier still', now - 40 * 60_000);
  tally.record('too old', now - 70 * 60_000);
  for (let i = 0; i < 1000; i += 1) tally.record(`flood ${i}`, now);
  const hour = tally.lastHour(now);
  assert.equal(hour.lastHour, 1006);
  assert.equal(hour.spans, 3, 'a flood never pushes the older spans out');
  assert.equal(tally.lastHour(now + 70 * 60_000).lastHour, 0);
  const scrubbed = new ErrorTally();
  countingErrors(createLogger({ write: () => undefined }), scrubbed).error('failed', { error: 'password=hunter2' });
  assert.deepEqual(scrubbed.lastHour(Date.now()).recent, ['failed: password=[redacted]']);
});

test('the disk reader answers for a real directory and fails for a missing one', async () => {
  const reader = new DiskReader();
  const disk = await reader.read(tmpdir());
  assert.ok(disk.totalBytes > 0);
  assert.ok(disk.freeBytes >= 0 && disk.freeBytes <= disk.totalBytes);
  await assert.rejects(reader.read(join(tmpdir(), 'no-such-directory-for-operator-health')));
  assert.ok((await reader.read(tmpdir())).totalBytes > 0);
});

test('a disk read that hangs fails after its timeout, and no second read starts until it answers', async () => {
  let release: (() => void) | undefined;
  let calls = 0;
  const reader = new DiskReader(() => {
    calls += 1;
    return calls === 1 ? new Promise((resolve) => { release = () => resolve({ bavail: 1, bsize: 1, blocks: 2 }); }) : Promise.resolve({ bavail: 3, bsize: 1, blocks: 4 });
  });
  await assert.rejects(reader.read('/hung', 20), /did not answer within/);
  await assert.rejects(reader.read('/hung', 20), /previous read of the disk has not answered/);
  assert.equal(calls, 1);
  release?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await reader.read('/hung', 20), { freeBytes: 3, totalBytes: 4 });
});

test('the health line shows the primary\'s judgement, not the host\'s own clock', () => {
  const line = healthLine(record('vm1', at(0)));
  assert.match(line, /^vm1 health \(recorded .*\): operator 1\.0\.0, started .*, disk 50% used, 0 error\(s\) in the last hour$/);
  assert.match(healthLine(record('vm1', at(0), { starts: [at(-5).toISOString(), at(0).toISOString()], writeFailedAt: at(-2).toISOString() })), /\(2 starts in the last hour\).*could not record its health at /);
  const episodes: HealthEpisode[] = [{ host: 'vm2', name: 'host-silent', since: at(0).toISOString() }, { host: 'vm2', name: 'disk-low', since: at(-5).toISOString() }];
  const silent = healthLine(record('vm2', at(0)), episodes);
  assert.match(silent, /SILENT since then by the primary's judgement/);
  assert.match(silent, /\n {2}disk-low since /);
  assert.match(healthLine(record('vm1', at(0), { disk: { error: 'gone' } })), /disk unreadable \(gone\)/);
});

test('a silence-only watch - a worker watching the primary - raises the silence and nothing of the record\'s content', async () => {
  const docs = store();
  const watch = new HealthWatch(docs, undefined, { silenceOnly: true });
  const bad = { disk: { freeBytes: 2, totalBytes: 100 }, errors: { lastHour: 40, spans: 6, recent: ['x'] }, starts: [at(0).toISOString(), at(1).toISOString(), at(2).toISOString(), at(3).toISOString()] };
  const writing = await sweep(watch, 0, 30, (m) => [record('vm1', at(m), bad)], ['vm1']);
  assert.deepEqual(writing, [], 'a primary that keeps writing is the primary\'s own to judge');
  const quiet = await sweep(watch, 35, 60, () => [record('vm1', at(30), bad)], ['vm1']);
  assert.deepEqual(unique(quiet), [`host-silent:vm1:${at(30).toISOString()}`]);
  await sweep(watch, 65, 70, (m) => [record('vm1', at(m), bad)], ['vm1']);
  assert.equal((await docs.list(HEALTH_EPISODES_COLLECTION)).length, 0, 'the silence ends once the primary writes again, and no other episode opened');
});
