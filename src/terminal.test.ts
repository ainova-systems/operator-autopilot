import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { installedTerminals } from './terminal.ts';

test('the terminals installed are the ones whose command is on PATH, hc first', () => {
  const root = mkdtempSync(join(tmpdir(), 'operator-terminal-'));
  try {
    const [a, b] = [join(root, 'a'), join(root, 'b')];
    for (const dir of [a, b]) mkdirSync(dir);
    const put = (dir: string, name: string): void => { writeFileSync(join(dir, name), '#!/bin/sh\n'); chmodSync(join(dir, name), 0o755); };
    assert.deepEqual(installedTerminals([a, b].join(delimiter)), []);
    put(a, 'herdr');
    assert.deepEqual(installedTerminals([a, b].join(delimiter)), ['herdr']);
    put(b, 'hc');
    assert.deepEqual(installedTerminals([a, b].join(delimiter)), ['hc', 'herdr']);
    assert.deepEqual(installedTerminals(undefined), installedTerminals(process.env['PATH']));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
