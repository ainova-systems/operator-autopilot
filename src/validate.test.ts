import { after, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { absentHerdr, createTestProject, type TestProject } from './test-support/project.ts';
import { baseInUse, validateProject } from './validate.ts';

const projects: TestProject[] = [];
after(async () => { for (const p of projects) await p.cleanup(); });

async function reviewProject(definition: string | undefined): Promise<TestProject> {
  const p = await createTestProject({ extraOperations: '      review: { kind: agent, engine: codex, agent: code-reviewer }' });
  projects.push(p);
  if (definition !== undefined) {
    await mkdir(join(p.root, '.codex', 'agents'), { recursive: true });
    await writeFile(join(p.root, '.codex', 'agents', 'code-reviewer.toml'), definition);
  }
  return p;
}

async function agentProblems(p: TestProject): Promise<string[]> {
  const report = await validateProject(p.manifest, [], { herdr: absentHerdr, describe: false });
  return report.problems.filter((problem) => problem.includes('operations.review'));
}

test('a codex operation needs its agent definition, and one the runtime can read', async () => {
  assert.deepEqual(await agentProblems(await reviewProject('model = "gpt-6.1-sol"\ndeveloper_instructions = """\nReview.\n"""\n')), []);
  assert.match((await agentProblems(await reviewProject(undefined)))[0] ?? '', /agent code-reviewer has no \.codex\/agents\/code-reviewer\.toml/);
  assert.match((await agentProblems(await reviewProject('model = "a"\ntools = ["x"]\n')))[0] ?? '', /unsupported value for tools on line 2/);
});

test('a codex operation with fallback: claude needs the claude engine too, and warns when Claude lacks its agent', async () => {
  const p = await createTestProject({ extraOperations: '      review: { kind: agent, engine: codex, agent: code-reviewer, schema: review.json, fallback: claude }' });
  projects.push(p);
  await writeFile(join(p.root, 'review.json'), '{"type":"object"}');
  await mkdir(join(p.root, '.codex', 'agents'), { recursive: true });
  await writeFile(join(p.root, '.codex', 'agents', 'code-reviewer.toml'), 'model = "gpt-test"\n');
  const bin = join(p.root, 'bin');
  await mkdir(bin);
  await symlink('/bin/sh', join(bin, 'sh'));
  await writeFile(join(bin, 'codex'), '#!/bin/sh\n');
  await chmod(join(bin, 'codex'), 0o755);
  const path = process.env['PATH'];
  process.env['PATH'] = bin;
  try {
    const report = await validateProject(p.manifest, [], { herdr: absentHerdr, describe: false });
    assert.deepEqual(report.problems.filter((problem) => problem.includes('operations.review')), []);
    assert.ok(report.warnings.includes('engine claude is not on PATH for this user'));
    assert.ok(!report.warnings.includes('engine codex is not on PATH for this user'));
    assert.ok(report.warnings.some((warning) => warning.includes('operations.review: the claude fallback runs without agent code-reviewer')));
    await mkdir(join(p.root, '.claude', 'agents'), { recursive: true });
    await writeFile(join(p.root, '.claude', 'agents', 'code-reviewer.md'), '---\nname: code-reviewer\n---\n');
    const defined = await validateProject(p.manifest, [], { herdr: absentHerdr, describe: false });
    assert.ok(!defined.warnings.some((warning) => warning.includes('the claude fallback runs without agent')));
  } finally {
    process.env['PATH'] = path;
  }
});

test('the demo project validates without problems', async () => {
  const p = await createTestProject();
  projects.push(p);
  const report = await validateProject(p.manifest, [], { herdr: absentHerdr, describe: true });
  assert.deepEqual(report.problems, []);
});

test('a host no workspace names is warned that the workspaces of the named hosts were not checked', async () => {
  const p = await createTestProject({
    pools: '  host-slot:\n    workspaces:\n      h: { count: 1, host: vm1, cwd: "../missing-{name}" }\n      u: { count: 1, cwd: "../unhosted-{name}" }\n',
    extraOperations: '      hosted: { kind: agent, engine: command, command: node scripts/fake-agent.mjs, pool: host-slot, timeout: 30m }',
  });
  projects.push(p);
  const saved = process.env['OPERATOR_HOST'];
  try {
    process.env['OPERATOR_HOST'] = 'laptop';
    const elsewhere = await validateProject(p.manifest, [], { herdr: absentHerdr, describe: false });
    assert.match(elsewhere.warnings.join('\n'), /no workspace names host laptop \(hosts: vm1\), so the directories of workspaces on those hosts were not checked/);
    assert.deepEqual(elsewhere.problems.filter((problem) => problem.includes('missing-h1')), []);
    assert.match(elsewhere.problems.join('\n'), /fake-agent\.mjs does not exist in .*unhosted-u1/, 'a member without a host is checked on every host');
    process.env['OPERATOR_HOST'] = 'vm1';
    const here = await validateProject(p.manifest, [], { herdr: absentHerdr, describe: false });
    assert.equal(here.warnings.some((warning) => warning.includes('no workspace names host')), false);
    assert.match(here.problems.join('\n'), /fake-agent\.mjs does not exist in .*missing-h1/);
  } finally {
    if (saved === undefined) delete process.env['OPERATOR_HOST']; else process.env['OPERATOR_HOST'] = saved;
  }
});

test('a primary that is neither this machine nor OPERATOR_HOST is warned about, a declared worker is not', async () => {
  const saved = process.env['OPERATOR_HOST'];
  try {
    delete process.env['OPERATOR_HOST'];
    const p = await createTestProject({ topLevel: 'primary: elsewhere-host' });
    projects.push(p);
    const warned = (await validateProject(p.manifest, [], { herdr: absentHerdr, describe: false, home: p.root })).warnings;
    assert.ok(warned.some((warning) => /primary names host elsewhere-host, which is neither this machine \(.*\) nor OPERATOR_HOST, so a daemon here stays idle/.test(warning)), warned.join('\n'));
    process.env['OPERATOR_HOST'] = 'elsewhere-host';
    assert.ok(!(await validateProject(p.manifest, [], { herdr: absentHerdr, describe: false, home: p.root })).warnings.some((warning) => warning.startsWith('primary names')));
    const two = await createTestProject({ topLevel: 'primary: vm1', pools: '  far:\n    workspaces:\n      d1: { host: vm1 }\n      a1: { host: vm2 }' });
    projects.push(two);
    process.env['OPERATOR_HOST'] = 'vm2';
    assert.ok(!(await validateProject(two.manifest, [], { herdr: absentHerdr, describe: false, home: two.root })).warnings.some((warning) => warning.startsWith('primary names')), 'a worker host expects the primary elsewhere');
  } finally {
    if (saved === undefined) delete process.env['OPERATOR_HOST'];
    else process.env['OPERATOR_HOST'] = saved;
  }
});

test('a secret in the service env file is warned about with how to move it, and never shown', async () => {
  const p = await createTestProject();
  projects.push(p);
  const quiet = await validateProject(p.manifest, [], { herdr: absentHerdr, describe: false, home: p.root });
  assert.ok(!quiet.warnings.some((warning) => warning.includes("service's env file")));
  await mkdir(join(p.root, '.config', 'operator'), { recursive: true });
  await writeFile(join(p.root, '.config', 'operator', `${p.manifest.project}.env`), 'OPERATOR_MANIFEST=/m\nAINOFLOW_API_KEY=secret-value\n');
  const warned = (await validateProject(p.manifest, [], { herdr: absentHerdr, describe: false, home: p.root })).warnings.find((warning) => warning.includes("service's env file"));
  assert.match(warned ?? '', /holds AINOFLOW_API_KEY: .*Move that line to .*\.credentials \(chmod 600\)/);
  assert.doesNotMatch(warned ?? '', /secret-value/);
});

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim();
}

/** A test project that is a git checkout on main, pushed to a bare origin beside it. */
async function checkoutProject(topLevel?: string): Promise<TestProject> {
  const p = await createTestProject(topLevel ? { topLevel } : {});
  projects.push(p);
  const remote = join(p.root, '.origin.git');
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', remote]);
  gitIn(p.root, 'init', '--quiet', '--initial-branch=main');
  await writeFile(join(p.root, '.git', 'info', 'exclude'), '.state/\n.runtime/\ndata/\n.origin.git/\n');
  gitIn(p.root, 'add', '.');
  gitIn(p.root, 'commit', '--quiet', '-m', 'start');
  gitIn(p.root, 'remote', 'add', 'origin', remote);
  gitIn(p.root, 'push', '--quiet', 'origin', 'main');
  return p;
}

test('a base origin lacks is a problem, checked only online; a main checkout off the base is a warning', async () => {
  const p = await checkoutProject('base: main');
  const check = async (offline: boolean): Promise<{ problems: string[]; warnings: string[] }> => {
    const report = await validateProject(p.manifest, [], { herdr: absentHerdr, describe: false, home: p.root, offline });
    return { problems: report.problems.filter((line) => line.startsWith('base')), warnings: report.warnings.filter((line) => line.startsWith('base')) };
  };
  assert.deepEqual(await check(false), { problems: [], warnings: [] });
  gitIn(p.root, 'switch', '--quiet', '-c', 'feature-x');
  assert.deepEqual((await check(false)).warnings, ['base: the main checkout is on feature-x, not the base main; a daemon starts no job until it is back on main']);
  gitIn(p.root, 'switch', '--quiet', '--detach', 'main');
  assert.match((await check(false)).warnings[0] ?? '', /^base: the main checkout is on a detached HEAD at [0-9a-f]+, not the base main/);
  const missing = { ...p.manifest, base: 'dev' };
  gitIn(p.root, 'switch', '--quiet', '-c', 'dev');
  const online = await validateProject(missing, [], { herdr: absentHerdr, describe: false, home: p.root });
  assert.deepEqual(online.problems.filter((line) => line.startsWith('base')), ['base: dev does not exist on origin; slots would not be prepared']);
  const offline = await validateProject(missing, [], { herdr: absentHerdr, describe: false, home: p.root, offline: true });
  assert.deepEqual(offline.problems.filter((line) => line.startsWith('base')), []);
});

test('the base in use is the manifest\'s, else the branch or commit the main checkout holds', async () => {
  const p = await checkoutProject();
  assert.deepEqual(await baseInUse({ root: p.root, base: 'dev' }), { base: 'dev', source: 'manifest', text: 'base dev, configured in the manifest: slots start from origin/dev, freshly fetched' });
  const taken = await baseInUse(p.manifest);
  assert.equal(taken.base, 'main');
  assert.equal(taken.source, 'main checkout');
  assert.match(taken.text, /^base main, taken from the branch the main checkout holds because the manifest names no base/);
  gitIn(p.root, 'switch', '--quiet', '--detach', 'main');
  const detached = await baseInUse(p.manifest);
  assert.equal(detached.base, undefined);
  assert.match(detached.text, /^base: the detached HEAD at [0-9a-f]+, taken from the main checkout/);
});
