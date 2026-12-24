import { afterEach, beforeEach, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseManifest } from '../manifest.ts';
import { fileStateProblem, openState } from './open.ts';

const savedKey = process.env['AINOFLOW_API_KEY'];
let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'operator-open-'));
  delete process.env['AINOFLOW_API_KEY'];
});
afterEach(() => {
  if (savedKey === undefined) delete process.env['AINOFLOW_API_KEY']; else process.env['AINOFLOW_API_KEY'] = savedKey;
  rmSync(dir, { recursive: true, force: true });
});

const manifest = (top: string) => parseManifest(`contract: 1\nproject: p\n${top}runtime: { stateDir: ${dir} }\nworkflows:\n  w:\n    triggers: [{ on: poke, run: s }]\n    operations:\n      s: { kind: script, command: node s.mjs }\n`, join(dir, 'operator.yaml')).manifest;

test('a manifest naming file state opens it on this host, whatever Ainoflow key is in reach', () => {
  process.env['AINOFLOW_API_KEY'] = 'set';
  assert.equal(openState(manifest(`state: { provider: file, dir: ${join(dir, 's')} }\n`)).kind, 'file');
});

test('state in a folder serves one host: a manifest naming several is refused, and validate says why', () => {
  const hosts = (members: string, state = 'state: { provider: file }\n'): string => `${state}primary: vm1\npools:\n  s:\n    workspaces:\n${members}\n`;
  const several = manifest(hosts('      d1: { host: vm1 }\n      a1: { host: vm2 }'));
  assert.deepEqual(fileStateProblem(several), { code: 'FILE_STATE_SEVERAL_HOSTS', message: 'state.provider: file state stays on one host, and this manifest names several (vm1, vm2): set state.provider: ainoflow, which every host shares' });
  assert.throws(() => openState(several), (error: Error & { code?: string }) => error.code === 'FILE_STATE_SEVERAL_HOSTS');
  assert.equal(openState(several, { fileStateDir: join(dir, 'dry') }).kind, 'file', 'a dry run keeps its own folder whatever the hosts');
  assert.equal(fileStateProblem(manifest(hosts('      d1: { host: vm1 }\n      d2: { host: vm1 }'))), undefined, 'one named host is still one host');
  assert.equal(fileStateProblem(manifest(hosts('      d1: { host: vm1 }\n      a1: { host: vm2 }', 'state: { provider: ainoflow }\n'))), undefined);
});

test('the key is read from the environment it is given, not the process\'s, when one is given', () => {
  process.env['AINOFLOW_API_KEY'] = 'in-the-process';
  const ainoflow = manifest('state: { provider: ainoflow }\n');
  assert.throws(() => openState(ainoflow, { env: {} }), /AINOFLOW_API_KEY is not set/);
  assert.equal(openState(ainoflow, { env: { AINOFLOW_API_KEY: 'given' } }).kind, 'ainoflow');
});
