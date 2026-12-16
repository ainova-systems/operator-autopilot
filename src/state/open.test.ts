import { afterEach, beforeEach, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseManifest } from '../manifest.ts';
import { fileStateProblem, openState } from './open.ts';

const saved = { key: process.env['AINOFLOW_API_KEY'], home: process.env['HOME'], envFile: process.env['OPERATOR_ENV_FILE'] };
let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'operator-open-'));
  // A home of the test's own, so this host's env files never decide an outcome.
  process.env['HOME'] = join(dir, 'home');
  delete process.env['AINOFLOW_API_KEY'];
  delete process.env['OPERATOR_ENV_FILE'];
});
afterEach(() => {
  for (const [name, value] of [['AINOFLOW_API_KEY', saved.key], ['HOME', saved.home], ['OPERATOR_ENV_FILE', saved.envFile]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

const manifest = (top: string) => parseManifest(`contract: 1\nproject: p\n${top}runtime: { stateDir: ${dir} }\nworkflows:\n  w:\n    triggers: [{ on: poke, run: s }]\n    operations:\n      s: { kind: script, command: node s.mjs }\n`, join(dir, 'operator.yaml')).manifest;

test('a manifest naming no provider opens state on this host, and a live daemon runs on it', () => {
  assert.equal(openState(manifest(`state: { dir: ${join(dir, 's')} }\n`)).kind, 'file');
  process.env['AINOFLOW_API_KEY'] = 'set';
  assert.equal(openState(manifest(`state: { provider: file, dir: ${join(dir, 's')} }\n`)).kind, 'file', 'a project that chose file keeps it whatever keys are in reach');
});

test('a manifest naming no provider while an Ainoflow key is in reach is refused, so its Ainoflow state is never left behind', () => {
  const unset = (error: Error & { code?: string }): boolean => error.code === 'STATE_PROVIDER_UNSET' && /state.provider: ainoflow to keep the state already in Ainoflow/.test(error.message);
  const plain = `state: { dir: ${join(dir, 's')} }\n`;
  process.env['AINOFLOW_API_KEY'] = 'set';
  assert.throws(() => openState(manifest(plain)), unset, 'in the environment');
  delete process.env['AINOFLOW_API_KEY'];
  assert.throws(() => openState(manifest(`${plain}envKeys: [AINOFLOW_API_KEY]\n`)), unset, 'named by the manifest');
  const secrets = join(dir, 'secrets.env');
  writeFileSync(secrets, 'AINOFLOW_API_KEY=value-never-read\n');
  assert.throws(() => openState(manifest(`${plain}envFile: ${secrets}\n`)), unset, 'in the manifest\'s env file');
  // The service's env file points at the secrets; a shell that runs the CLI has neither in its environment.
  mkdirSync(join(dir, 'home', '.config', 'operator'), { recursive: true });
  writeFileSync(join(dir, 'home', '.config', 'operator', 'p.env'), `OPERATOR_MANIFEST=${join(dir, 'operator.yaml')}\nOPERATOR_ENV_FILE=${secrets}\n`);
  assert.throws(() => openState(manifest(plain)), unset, 'behind the service\'s env file');
  writeFileSync(join(dir, 'home', '.config', 'operator', 'p.env'), 'OPERATOR_ENV_FILE=~/secrets.env\n');
  writeFileSync(join(dir, 'home', 'secrets.env'), 'AINOFLOW_API_KEY=value-never-read\n');
  assert.throws(() => openState(manifest(plain)), unset, 'behind a path from the home folder');
  chmodSync(join(dir, 'home', 'secrets.env'), 0o000);
  assert.throws(() => openState(manifest(plain)), unset, 'in a file that cannot be read');
  writeFileSync(join(dir, 'home', '.config', 'operator', 'p.env'), 'OPERATOR_MANIFEST=/m\n');
  writeFileSync(join(dir, 'home', '.config', 'operator', 'p.credentials'), 'AINOFLOW_API_KEY=value-never-read\n');
  assert.throws(() => openState(manifest(plain)), unset, 'in the project\'s credentials file');
  rmSync(join(dir, 'home', '.config', 'operator', 'p.credentials'));
  writeFileSync(join(dir, 'home', '.config', 'operator', 'p.env'), `OPERATOR_ENV_FILE=${secrets}\n`);
  writeFileSync(secrets, 'OPENROUTER_API_KEY=x\n');
  assert.equal(openState(manifest(plain)).kind, 'file', 'other keys are no sign of Ainoflow');
  assert.doesNotMatch(fileStateProblem(manifest(`${plain}envKeys: [AINOFLOW_API_KEY]\n`))?.message ?? '', /value-never-read/);
});

test('state in a folder serves one host: a manifest naming several is refused, and validate says why', () => {
  const hosts = (members: string, state = ''): string => `${state}primary: vm1\npools:\n  s:\n    workspaces:\n${members}\n`;
  const several = manifest(hosts('      d1: { host: vm1 }\n      a1: { host: vm2 }'));
  assert.deepEqual(fileStateProblem(several), { code: 'FILE_STATE_SEVERAL_HOSTS', message: 'state.provider: file state stays on one host, and this manifest names several (vm1, vm2): set state.provider: ainoflow, which every host shares' });
  assert.throws(() => openState(several), (error: Error & { code?: string }) => error.code === 'FILE_STATE_SEVERAL_HOSTS');
  assert.equal(openState(several, { fileStateDir: join(dir, 'dry') }).kind, 'file', 'a dry run keeps its own folder whatever the hosts');
  assert.equal(fileStateProblem(manifest(hosts('      d1: { host: vm1 }\n      d2: { host: vm1 }'))), undefined, 'one named host is still one host');
  assert.equal(fileStateProblem(manifest(hosts('      d1: { host: vm1 }\n      a1: { host: vm2 }', 'state: { provider: ainoflow }\n'))), undefined);
});
