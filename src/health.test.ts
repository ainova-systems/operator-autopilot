import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { tmpdir } from 'node:os';
import { countingErrors, diskUsage, ErrorTally, HOST_SILENT_MS, healthEvents, type HostHealth } from './health.ts';
import { createLogger } from './log.ts';

const NOW = new Date('2026-12-16T12:00:00.000Z');

function record(host: string, overrides: Partial<HostHealth> = {}): HostHealth {
  return {
    host,
    at: NOW.toISOString(),
    version: '1.0.0',
    disk: { path: '/work', freeBytes: 50, totalBytes: 100 },
    errors: { lastHour: 0, recent: [] },
    ...overrides,
  };
}

test('a healthy host raises nothing', () => {
  assert.deepEqual(healthEvents([record('vm1'), record('vm2')], ['vm1', 'vm2'], NOW), []);
});

test('a host not heard from past the silence limit is reported once per silence', () => {
  const lastHeard = new Date(NOW.getTime() - HOST_SILENT_MS).toISOString();
  const events = healthEvents([record('vm1'), record('vm2', { at: lastHeard })], ['vm1', 'vm2'], NOW);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.name, 'host-silent');
  assert.equal(events[0]?.subject, 'host-vm2');
  assert.equal(events[0]?.detail['lastHeard'], lastHeard);
  const later = healthEvents([record('vm2', { at: lastHeard })], ['vm2'], new Date(NOW.getTime() + 3_600_000));
  assert.equal(later[0]?.id, events[0]?.id, 'the same silence keeps its event id');
  const justHeard = new Date(NOW.getTime() - HOST_SILENT_MS + 1_000).toISOString();
  assert.deepEqual(healthEvents([record('vm2', { at: justHeard })], ['vm2'], NOW), []);
});

test('a silent host is not judged on its stale disk or errors', () => {
  const stale = record('vm2', { at: new Date(NOW.getTime() - 2 * HOST_SILENT_MS).toISOString(), disk: { path: '/', freeBytes: 1, totalBytes: 100 }, errors: { lastHour: 9, recent: ['x'] } });
  assert.deepEqual(healthEvents([stale], ['vm2'], NOW).map((event) => event.name), ['host-silent']);
});

test('a disk below a tenth free and repeated errors are each reported once a day per host', () => {
  const sick = record('vm1', { disk: { path: '/work', freeBytes: 9, totalBytes: 100 }, errors: { lastHour: 3, recent: ['a', 'b', 'c'] } });
  const events = healthEvents([sick], ['vm1'], NOW);
  assert.deepEqual(events.map((event) => event.name), ['disk-low', 'errors']);
  assert.deepEqual(events.map((event) => event.id), ['disk-low:vm1:2026-12-16', 'errors:vm1:2026-12-16']);
  assert.deepEqual(events[1]?.detail['recent'], ['a', 'b', 'c']);
  const fine = record('vm1', { disk: { path: '/work', freeBytes: 10, totalBytes: 100 }, errors: { lastHour: 2, recent: ['a', 'b'] } });
  assert.deepEqual(healthEvents([fine], ['vm1'], NOW), []);
});

test('a host the manifest no longer names is not judged', () => {
  const gone = record('old', { at: new Date(NOW.getTime() - 10 * HOST_SILENT_MS).toISOString() });
  assert.deepEqual(healthEvents([gone], ['vm1'], NOW), []);
});

test('the error tally counts the last hour, keeps the newest three, and sees errors of child loggers', () => {
  const tally = new ErrorTally();
  const lines: string[] = [];
  const log = countingErrors(createLogger({ write: (line) => lines.push(line) }), tally);
  const start = Date.now();
  log.error('tick failed; retrying next tick', { error: 'backend answered 500' });
  log.child({ job: 'j1' }).error('observing a running job failed');
  log.warn('not an error');
  log.error('third');
  log.error('fourth');
  assert.equal(lines.length, 5, 'every line is still written');
  const now = tally.lastHour(start);
  assert.equal(now.lastHour, 4);
  assert.deepEqual(now.recent, ['observing a running job failed', 'third', 'fourth']);
  tally.record('old', start - 3_600_000);
  assert.equal(tally.lastHour(start).lastHour, 4, 'an error older than an hour no longer counts');
  assert.equal(tally.lastHour(start + 3_600_000 + 60_000).lastHour, 0);
});

test('the disk usage of a real directory', () => {
  const disk = diskUsage(tmpdir());
  assert.ok(disk.totalBytes > 0);
  assert.ok(disk.freeBytes >= 0 && disk.freeBytes <= disk.totalBytes);
});
