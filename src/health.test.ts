import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { countingErrors, DiskReader, ErrorTally, HEALTH_SWEEP_MS, healthLine, HealthWatch, HOST_SILENT_MS, isHealthRecord, scrub, type HostHealth } from './health.ts';
import { createLogger } from './log.ts';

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
    ...overrides,
  };
}

/** Judges every five minutes from `from` to `to`, the way the primary sweeps, and answers every event raised. */
function sweep(watch: HealthWatch, from: number, to: number, records: (minute: number) => unknown[], hosts = ['vm1', 'vm2']): { minute: number; name: string; id: string }[] {
  const raised: { minute: number; name: string; id: string }[] = [];
  for (let minute = from; minute <= to; minute += HEALTH_SWEEP_MS / 60_000) {
    for (const event of watch.judge(records(minute), hosts, at(minute))) raised.push({ minute, name: event.name, id: event.id });
  }
  return raised;
}

const unique = (events: { id: string }[]): string[] => [...new Set(events.map((event) => event.id))];

test('hosts that write every five minutes raise nothing', () => {
  const watch = new HealthWatch();
  assert.deepEqual(sweep(watch, 0, 120, (m) => [record('vm1', at(m)), record('vm2', at(m))]), []);
});

test('a host whose record stops changing is reported once its silence passes the limit, with one id for the whole silence', () => {
  const watch = new HealthWatch();
  const events = sweep(watch, 0, 60, (m) => [record('vm1', at(m)), record('vm2', at(Math.min(m, 10)))]);
  assert.equal(events[0]?.minute, 10 + HOST_SILENT_MS / 60_000);
  assert.deepEqual(unique(events), [`host-silent:vm2:${at(10).toISOString()}`]);
  assert.ok(events.every((event) => event.name === 'host-silent'));
});

test('a host whose clock runs well behind is judged by when its record changes, never by its own time', () => {
  const watch = new HealthWatch();
  assert.deepEqual(sweep(watch, 0, 120, (m) => [record('vm1', at(m)), record('vm2', at(m - 25))]), []);
});

test('after the primary could not judge for a while, every host starts afresh', () => {
  const watch = new HealthWatch();
  sweep(watch, 0, 10, (m) => [record('vm1', at(m)), record('vm2', at(m))]);
  // The state backend was out from minute 10 to 40: nobody wrote, nobody judged.
  assert.deepEqual(watch.judge([record('vm1', at(10)), record('vm2', at(10))], ['vm1', 'vm2'], at(40)), []);
  assert.deepEqual(sweep(watch, 45, 50, (m) => [record('vm1', at(m)), record('vm2', at(m))]), []);
});

test('a primary that just started gives each host the full limit before calling it silent', () => {
  const watch = new HealthWatch();
  const events = sweep(watch, 0, 20, () => [record('vm2', at(-120))], ['vm2']);
  assert.deepEqual(events.map((event) => event.minute), [15, 20]);
  assert.deepEqual(unique(events), [`host-silent:vm2:${at(-120).toISOString()}`], 'the id a restarted primary raises is the one it raised before');
});

test('a low disk is one event per episode: again only after it recovered and ran low anew', () => {
  const watch = new HealthWatch();
  const low = { freeBytes: 9, totalBytes: 100 };
  const disk = (m: number): HostHealth['disk'] => (m < 30 || m >= 60 ? low : { freeBytes: 40, totalBytes: 100 });
  const events = sweep(watch, 0, 90, (m) => [record('vm1', at(m), { disk: disk(m) })]);
  assert.deepEqual(unique(events), [`disk-low:vm1:${at(0).toISOString()}`, `disk-low:vm1:${at(60).toISOString()}`]);
});

test('a disk that cannot be read is reported with why', () => {
  const watch = new HealthWatch();
  const [event, ...rest] = watch.judge([record('vm1', at(0), { disk: { error: 'reading the disk did not answer within 10 s' } })], ['vm1'], at(0));
  assert.equal(rest.length, 0);
  assert.equal(event?.name, 'disk-unreadable');
  assert.equal(event?.detail['error'], 'reading the disk did not answer within 10 s');
});

test('errors are reported when they recur over three five-minute spans, not for one burst', () => {
  const watch = new HealthWatch();
  const burst = { lastHour: 40, spans: 2, recent: ['tick failed'] };
  assert.deepEqual(watch.judge([record('vm1', at(0), { errors: burst })], ['vm1'], at(0)), []);
  const recurring = { lastHour: 3, spans: 3, recent: ['a', 'b', 'c'] };
  const [event] = watch.judge([record('vm1', at(5), { errors: recurring })], ['vm1'], at(5));
  assert.equal(event?.name, 'errors');
  assert.deepEqual(event?.detail['recent'], ['a', 'b', 'c']);
});

test('a daemon started three times within an hour is a restart loop', () => {
  const watch = new HealthWatch();
  const starts = [at(-1), at(4), at(9)];
  const events = sweep(watch, 0, 10, (m) => [record('vm1', at(m), { startedAt: starts[m / 5]?.toISOString() ?? '' })], ['vm1']);
  assert.deepEqual(events.map((event) => [event.minute, event.name]), [[10, 'restarts']]);
  assert.deepEqual(sweep(new HealthWatch(), 0, 60, (m) => [record('vm1', at(m))], ['vm1']), [], 'one long-running daemon is no loop');
});

test('records of hosts the manifest no longer names, and records this runtime cannot read, are skipped', () => {
  const watch = new HealthWatch();
  const foreign = { host: 'vm1', at: at(0).toISOString(), disk: 'full' };
  assert.equal(isHealthRecord(foreign), false);
  assert.equal(isHealthRecord(record('vm1', at(0))), true);
  assert.deepEqual(sweep(watch, 0, 60, () => [record('old', at(-500)), foreign, null, 'x'], ['vm1']), []);
});

test('error text is scrubbed of credentials before it leaves the host', () => {
  assert.equal(scrub('GET https://user:pass@example.com/x answered 401 (Authorization: Bearer abc.def)'), 'GET https://[redacted]@example.com/x answered 401 (Authorization: Bearer [redacted])');
  assert.equal(scrub('api_key=s3cret&page=2 TOKEN=xyz'), 'api_key=[redacted]&page=2 TOKEN=[redacted]');
  assert.equal(scrub('Ainoflow POST /api/v1/storage/json/op-demo.jobs/j1 answered 500'), 'Ainoflow POST /api/v1/storage/json/op-demo.jobs/j1 answered 500');
});

test('the error tally counts the last hour and its spans, keeps the newest three, and sees errors of child loggers', () => {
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
  tally.record('too old', now - 61 * 60_000);
  const hour = tally.lastHour(now);
  assert.equal(hour.lastHour, 6);
  assert.ok(hour.spans >= 3);
  assert.equal(tally.lastHour(now + 61 * 60_000).lastHour, 0);
  const scrubbed = new ErrorTally();
  countingErrors(createLogger({ write: () => undefined }), scrubbed).error('failed', { error: 'password=hunter2' });
  assert.deepEqual(scrubbed.lastHour(Date.now()).recent, ['failed: password=[redacted]']);
});

test('the disk reader answers for a real directory, and fails for a missing one without holding the next read', async () => {
  const reader = new DiskReader();
  const disk = await reader.read(tmpdir());
  assert.ok(disk.totalBytes > 0);
  assert.ok(disk.freeBytes >= 0 && disk.freeBytes <= disk.totalBytes);
  await assert.rejects(reader.read(join(tmpdir(), 'no-such-directory-for-operator-health')));
  assert.ok((await reader.read(tmpdir())).totalBytes > 0);
});

test('the health line says when a host has not been heard from', () => {
  const fresh = healthLine(record('vm1', at(0)), at(1).getTime());
  assert.match(fresh, /^vm1 health \(recorded .*\): operator 1\.0\.0, started .*, disk 50% used, 0 error\(s\) in the last hour$/);
  assert.match(healthLine(record('vm2', at(0)), at(20).getTime()), /^vm2 health: NOT HEARD FROM since /);
  assert.match(healthLine(record('vm1', at(0), { disk: { error: 'gone' } }), at(1).getTime()), /disk unreadable \(gone\)/);
});
