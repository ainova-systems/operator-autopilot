import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commonFolder, credentialsFileFor, ensureCredentialsFile, envFileFor, manifestName, preflight, scaffold, starterBase, trustAdvice, untrustedByClaude } from './init.ts';
import { parseManifest } from './manifest.ts';
import { absentHerdr } from './test-support/project.ts';

const herdr = { ...absentHerdr, available: async () => true };

test('a project name is made from the directory name', () => {
  assert.equal(manifestName('My_Repo.v2', 'project'), 'my-repo-v2');
  assert.equal(manifestName('2026-site', 'project'), 'project-2026-site');
  assert.equal(manifestName('___', 'project'), 'project');
});

test('the preflight requires git, the terminal (hc unless named) and claude, the Ainoflow key only for Ainoflow state, and only reports codex and intelligence', async () => {
  const home = mkdtempSync(join(tmpdir(), 'operator-init-'));
  try {
    const installed = new Set(['git', 'claude']);
    const exec = async (file: string, args: string[]): Promise<string> => {
      if (!installed.has(file)) throw new Error(`${file}: not found`);
      return file === 'git' ? (args.at(-1) === '--show-toplevel' ? home : '') : `${file} 1.0`;
    };
    const names = (checks: { name: string; ok: boolean }[], ok: boolean): string[] => checks.filter((check) => check.ok === ok).map((check) => check.name);
    let checks = await preflight(home, 'acme', { herdr, exec, env: {}, home });
    assert.deepEqual(names(checks, false), ['codex', 'intelligence'], 'state on this host needs no key');
    assert.match(checks.find((check) => check.name === 'state')?.detail ?? '', /on this host/);
    const core = await preflight(home, 'acme', { herdr: absentHerdr, terminal: 'hc', exec, env: {}, home });
    assert.match(core.find((check) => check.name === 'hc')?.detail ?? '', /install Herdr Core/, 'the check names the terminal the project uses');
    checks = await preflight(home, 'acme', { herdr, exec, env: {}, home, state: 'ainoflow' });
    assert.deepEqual(names(checks, false), ['codex', 'intelligence', 'state key']);
    assert.ok(checks.filter((check) => !check.ok && check.required).every((check) => check.name === 'state key'));
    assert.match(checks.find((check) => check.name === 'state key')?.detail ?? '', /AINOFLOW_API_KEY=<your key> into .*acme\.credentials/);

    checks = await preflight(home, 'acme', { herdr, exec, env: { AINOFLOW_API_KEY: 'x' }, home, state: 'ainoflow' });
    assert.equal(checks.find((check) => check.name === 'state key')?.ok, true);
    assert.doesNotMatch(JSON.stringify(checks), /"x"/, 'the key is never echoed');

    const file = credentialsFileFor('acme', home);
    mkdirSync(join(home, '.config', 'operator'), { recursive: true });
    writeFileSync(file, 'AINOFLOW_API_KEY=secret-value\n');
    chmodSync(file, 0o644);
    checks = await preflight(home, 'acme', { herdr, exec, env: {}, home, state: 'ainoflow' });
    assert.match(checks.find((check) => check.name === 'state key')?.detail ?? '', /readable by others: chmod 600/);
    chmodSync(file, 0o600);
    checks = await preflight(home, 'acme', { herdr: absentHerdr, exec, env: {}, home, state: 'ainoflow' });
    assert.deepEqual(checks.filter((check) => check.required && !check.ok).map((check) => check.name), ['hc'], 'Herdr Core when no terminal is named');
    assert.doesNotMatch(JSON.stringify(checks), /secret-value/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the starter is written once, parses, and runs its tasks in managed worktrees', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operator-init-'));
  try {
    const repo = join(dir, 'acme');
    mkdirSync(repo);
    writeFileSync(join(repo, 'README.md'), 'mine\n');
    assert.deepEqual(await scaffold(repo, 'acme'), ['operator.yaml', join('operator', 'discover.mjs'), join('operator', 'root.md'), join('tasks', '.gitkeep')]);
    writeFileSync(join(repo, 'operator', 'root.md'), 'edited\n');
    assert.deepEqual(await scaffold(repo, 'acme'), [], 'existing files are kept');
    assert.equal(readFileSync(join(repo, 'operator', 'root.md'), 'utf8'), 'edited\n');
    const { manifest } = parseManifest(readFileSync(join(repo, 'operator.yaml'), 'utf8'), join(repo, 'operator.yaml'));
    assert.equal(manifest.project, 'acme');
    assert.equal(manifest.primary, undefined, 'no machine\'s name is committed: the host it runs on is the primary');
    assert.doesNotMatch(readFileSync(join(repo, 'operator.yaml'), 'utf8'), /^primary:/m);
    assert.equal(manifest.herdr.workspace, 'acme');
    assert.equal(manifest.terminal, 'hc', 'a new project opens its sessions in Herdr Core');
    const legacy = join(dir, 'legacy');
    mkdirSync(legacy);
    await scaffold(legacy, 'acme', 'file', undefined, 'herdr');
    const herdrManifest = parseManifest(readFileSync(join(legacy, 'operator.yaml'), 'utf8'), join(legacy, 'operator.yaml')).manifest;
    assert.equal(herdrManifest.terminal, 'herdr');
    assert.equal(herdrManifest.herdr.workspace, 'acme', 'the herdr workspace is the project\'s name by default');
    assert.doesNotMatch(readFileSync(join(legacy, 'operator.yaml'), 'utf8'), /^herdr:/m, 'so init does not write it');
    assert.equal(manifest.state.provider, 'file', 'a new project keeps its state on this host');
    assert.equal(manifest.envFile, undefined);
    assert.equal(manifest.base, undefined, 'outside a git checkout no base is known');
    assert.match(readFileSync(join(repo, 'operator.yaml'), 'utf8'), /^# No base: .*\n# Name the branch work integrates into, such as base: main/m);
    assert.equal(manifest.rootSessions?.instructions, join(repo, 'operator', 'root.md'));
    assert.ok(manifest.workflows.get('root')?.operations.has('monitor'));
    const work = manifest.workflows.get('tasks')?.operations.get('work');
    assert.equal(work?.kind, 'interactive', 'a task runs as a session the person can steer in its tab');
    assert.equal(work?.placement, 'herdr');
    const pool = manifest.pools.get('slot');
    assert.equal(pool?.kind, 'workspaces');
    if (pool?.kind === 'workspaces') assert.deepEqual(pool.members.map((member) => [member.name, member.cwd, member.herdr, Boolean(member.worktree)]), [['w1', join(dir, 'acme-w1'), 'acme-w1', true], ['w2', join(dir, 'acme-w2'), 'acme-w2', true]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a starter for several hosts keeps its state in Ainoflow, its key read from a private file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operator-init-'));
  try {
    await scaffold(dir, 'acme', 'ainoflow');
    const { manifest } = parseManifest(readFileSync(join(dir, 'operator.yaml'), 'utf8'), join(dir, 'operator.yaml'));
    assert.equal(manifest.state.provider, 'ainoflow');
    assert.equal(manifest.envFile, credentialsFileFor('acme'), 'the key is read from the credentials file, never the service env file');
    assert.notEqual(manifest.envFile, envFileFor('acme'));
    assert.equal(manifest.primary, undefined);
    assert.deepEqual(manifest.envKeys, ['AINOFLOW_API_KEY']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the starter discovery asks for each task once, skips held subjects and puts priorities first', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operator-init-'));
  try {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'tasks'), { recursive: true });
    writeFileSync(join(repo, 'tasks', 'a.md'), 'do a\n');
    writeFileSync(join(repo, 'tasks', 'b.md'), 'do b\n');
    writeFileSync(join(repo, 'tasks', 'c.md'), 'do c\n');
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    // A stand-in operator CLI that answers `operator state list directives`.
    writeFileSync(join(bin, 'operator'), `#!/bin/sh\necho '[{"key":"a","value":{"hold":true}},{"key":"c","value":{"priority":5}}]'\n`);
    chmodSync(join(bin, 'operator'), 0o755);
    writeFileSync(join(dir, 'input.json'), '{}');
    const script = join(import.meta.dirname, '..', 'templates', 'init', 'discover.mjs');
    const run = (path: string): { message: string; next: { subject: string; key: string; input: { task: string } }[] } => {
      execFileSync(process.execPath, [script], { env: { PATH: path, OPERATOR_INPUT: join(dir, 'input.json'), OPERATOR_RESULT: join(dir, 'result.json'), OPERATOR_MANIFEST: join(repo, 'operator.yaml') } });
      return JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'));
    };
    const directed = run(`${bin}:/usr/bin:/bin`);
    assert.equal(directed.message, '2 task(s), 1 on hold');
    assert.deepEqual(directed.next.map((request) => request.subject), ['c', 'b']);
    assert.equal(directed.next[0]?.input.task, join(repo, 'tasks', 'c.md'));
    const plain = run('/usr/bin:/bin');
    assert.deepEqual(plain.next.map((request) => request.subject), ['a', 'b', 'c'], 'without the CLI there are no directives');
    assert.equal(plain.next[1]?.key, directed.next[1]?.key, 'the key is the task, not its place in the order');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the folders Claude Code would ask to trust are those not under a trusted folder, the home folder aside', () => {
  const home = mkdtempSync(join(tmpdir(), 'operator-home-'));
  try {
    const config = (projects: object): void => writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects }));
    config({ '/work': { hasTrustDialogAccepted: true }, '/other/x': { hasTrustDialogAccepted: false } });
    assert.deepEqual(untrustedByClaude(['/work/acme', '/work/acme-w1', '/other/x', '/other/y'], { home, env: {} }), ['/other/x', '/other/y']);
    config({ [home]: { hasTrustDialogAccepted: true } });
    assert.deepEqual(untrustedByClaude([join(home, 'acme')], { home, env: {} }), [join(home, 'acme')], 'the home folder\'s trust is never recorded');
    assert.equal(untrustedByClaude(['/work/acme'], { home: join(home, 'none'), env: {} }), undefined);
    assert.equal(commonFolder(['/work/acme', '/work/acme-w1', '/work/acme-w2']), '/work');
    config({});
    assert.match(trustAdvice(['/work/acme', '/work/acme-w1'], { home, env: {} }) ?? '', /Run claude once in \/work and trust it/);
    // Beside each other in the home folder, the slots share no folder whose trust Claude records.
    const beside = trustAdvice([join(home, 'acme'), join(home, 'acme-w1')], { home, env: {} }) ?? '';
    assert.doesNotMatch(beside, new RegExp(`Run claude once in ${home} and`));
    assert.match(beside, /Run claude once in each and trust it, or keep the checkout and its slots in one folder below your home folder/);
    config({ '/work': { hasTrustDialogAccepted: true } });
    assert.equal(trustAdvice(['/work/acme', '/work/acme-w1'], { home, env: {} }), undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the credentials file is created private and empty of values, and never overwritten', () => {
  const home = mkdtempSync(join(tmpdir(), 'operator-init-'));
  try {
    assert.equal(ensureCredentialsFile('acme', home), true);
    const file = credentialsFileFor('acme', home);
    assert.equal(file, join(home, '.config', 'operator', 'acme.credentials'));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /^\s*[A-Z_]+\s*=/m, 'no variable is set, only explained');
    writeFileSync(file, 'AINOFLOW_API_KEY=secret-value\n');
    assert.equal(ensureCredentialsFile('acme', home), false);
    assert.equal(readFileSync(file, 'utf8'), 'AINOFLOW_API_KEY=secret-value\n', 'an existing file is left as it is');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a key still in the service env file works for an existing manifest, and init says how to move it', async () => {
  const home = mkdtempSync(join(tmpdir(), 'operator-init-'));
  try {
    const exec = async (file: string, args: string[]): Promise<string> => (file === 'git' ? (args.at(-1) === '--show-toplevel' ? home : '') : `${file} 1.0`);
    const legacy = envFileFor('acme', home);
    mkdirSync(join(home, '.config', 'operator'), { recursive: true });
    writeFileSync(legacy, 'OPERATOR_MANIFEST=/x/operator.yaml\nAINOFLOW_API_KEY=secret-value\n', { mode: 0o600 });
    const keyCheck = async () => (await preflight(home, 'acme', { herdr, exec, env: {}, home, state: 'ainoflow', privilege: () => undefined })).find((check) => check.name === 'state key');
    let check = await keyCheck();
    assert.equal(check?.ok, false, 'a new manifest reads the credentials file, where the key is not yet');
    assert.match(check?.detail ?? '', /move the AINOFLOW_API_KEY line from .*acme\.env.* to .*acme\.credentials \(chmod 600\) and set envFile: ~\/\.config\/operator\/acme\.credentials/);
    writeFileSync(join(home, 'operator.yaml'), 'project: acme\n');
    check = await keyCheck();
    assert.equal(check?.ok, true, 'an existing manifest keeps reading the key where it is');
    assert.match(check?.detail ?? '', /move the AINOFLOW_API_KEY line/);
    assert.doesNotMatch(JSON.stringify(check), /secret-value/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the preflight warns about administrator rights without requiring their absence', async () => {
  const home = mkdtempSync(join(tmpdir(), 'operator-init-'));
  try {
    const exec = async (file: string, args: string[]): Promise<string> => (file === 'git' ? (args.at(-1) === '--show-toplevel' ? home : '') : `${file} 1.0`);
    const user = async (privilege: 'root' | 'passwordless-sudo' | undefined) => (await preflight(home, 'acme', { herdr, exec, env: {}, home, privilege: () => privilege })).find((check) => check.name === 'user');
    assert.deepEqual(await user(undefined), { name: 'user', required: false, ok: true, detail: 'no administrator rights' });
    const root = await user('root');
    assert.equal(root?.ok, false);
    assert.equal(root?.required, false);
    assert.match(root?.detail ?? '', /runs as root: .*dedicated user without sudo/);
    assert.match((await user('passwordless-sudo'))?.detail ?? '', /sudo without a password/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the starter names origin\'s default branch as its base, else the branch the checkout is on', async () => {
  const answers = (remote: string | undefined, local: string | undefined) => async (_file: string, args: string[]): Promise<string> => {
    const answer = args.includes('refs/remotes/origin/HEAD') ? remote : local;
    if (answer === undefined) throw new Error('fatal: not a symbolic ref');
    return answer;
  };
  assert.equal(await starterBase('/repo', answers('origin/dev', 'feature-x')), 'dev');
  assert.equal(await starterBase('/repo', answers(undefined, 'feature-x')), 'feature-x');
  assert.equal(await starterBase('/repo', answers(undefined, undefined)), undefined);
  const dir = mkdtempSync(join(tmpdir(), 'operator-init-'));
  try {
    const remote = join(dir, 'origin.git');
    const repo = join(dir, 'acme');
    execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=dev', remote]);
    execFileSync('git', ['init', '--quiet', '--initial-branch=dev', repo]);
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'start']);
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', remote]);
    execFileSync('git', ['-C', repo, 'push', '--quiet', 'origin', 'dev']);
    execFileSync('git', ['-C', repo, 'remote', 'set-head', 'origin', 'dev']);
    execFileSync('git', ['-C', repo, 'switch', '--quiet', '-c', 'feature-x']);
    await scaffold(repo, 'acme');
    const text = readFileSync(join(repo, 'operator.yaml'), 'utf8');
    assert.match(text, /^base: dev$/m);
    assert.equal(parseManifest(text, join(repo, 'operator.yaml')).manifest.base, 'dev');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
