import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { RUNTIME_VERSION } from './version.ts';

test('the runtime version is the package version', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.equal(RUNTIME_VERSION, pkg.version);
  assert.match(RUNTIME_VERSION, /^\d+\.\d+\.\d+/);
});
