import { afterEach, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseManifest } from '../manifest.ts';
import { fileStateProblem, openState } from './open.ts';

const key = process.env['AINOFLOW_API_KEY'];
afterEach(() => { if (key === undefined) delete process.env['AINOFLOW_API_KEY']; else process.env['AINOFLOW_API_KEY'] = key; });

const manifest = (state: string, dir: string) => parseManifest(`contract: 1\nproject: p\n${state}runtime: { stateDir: ${dir} }\nworkflows:\n  w:\n    triggers: [{ on: poke, run: s }]\n    operations:\n      s: { kind: script, command: node s.mjs }\n`, join(dir, 'operator.yaml')).manifest;

test('a manifest naming no provider opens state on this host, and a live daemon runs on it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operator-open-'));
  try {
    delete process.env['AINOFLOW_API_KEY'];
    assert.equal(openState(manifest(`state: { dir: ${join(dir, 's')} }\n`, dir)).kind, 'file');
    process.env['AINOFLOW_API_KEY'] = 'set';
    assert.equal(openState(manifest(`state: { provider: file, dir: ${join(dir, 's')} }\n`, dir)).kind, 'file', 'a project that chose file keeps it whatever keys are set');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a manifest naming no provider while an Ainoflow key is set is refused, so its Ainoflow state is never left behind', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operator-open-'));
  try {
    process.env['AINOFLOW_API_KEY'] = 'set';
    assert.throws(() => openState(manifest(`state: { dir: ${join(dir, 's')} }\n`, dir)), (error: Error & { code?: string }) => error.code === 'STATE_PROVIDER_UNSET' && /state.provider: ainoflow to keep the state already in Ainoflow/.test(error.message));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('state in a folder serves one host: a manifest naming several is refused, and validate says why', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operator-open-'));
  try {
    delete process.env['AINOFLOW_API_KEY'];
    const hosts = (members: string, state = ''): string => `contract: 1\nproject: p\n${state}primary: vm1\nruntime: { stateDir: ${dir} }\npools:\n  s:\n    workspaces:\n${members}\nworkflows:\n  w:\n    triggers: [{ on: poke, run: s }]\n    operations:\n      s: { kind: script, command: node s.mjs }\n`;
    const several = parseManifest(hosts('      d1: { host: vm1 }\n      a1: { host: vm2 }'), join(dir, 'operator.yaml')).manifest;
    assert.equal(fileStateProblem(several), 'state.provider: file state stays on one host, and this manifest names several (vm1, vm2): set state.provider: ainoflow, which every host shares');
    assert.throws(() => openState(several), (error: Error & { code?: string }) => error.code === 'FILE_STATE_SEVERAL_HOSTS');
    assert.equal(openState(several, { fileStateDir: join(dir, 'dry') }).kind, 'file', 'a dry run keeps its own folder whatever the hosts');
    const one = parseManifest(hosts('      d1: { host: vm1 }\n      d2: { host: vm1 }'), join(dir, 'operator.yaml')).manifest;
    assert.equal(fileStateProblem(one), undefined, 'one named host is still one host');
    assert.equal(fileStateProblem(parseManifest(hosts('      d1: { host: vm1 }\n      a1: { host: vm2 }', 'state: { provider: ainoflow }\n'), join(dir, 'operator.yaml')).manifest), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
