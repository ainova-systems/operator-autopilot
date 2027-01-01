import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { ManifestError, manifestDigest, parseManifest } from './manifest.ts';

const VALID = `
contract: 1
project: project-a
state: { provider: ainoflow }
pools:
  codex-review: { limit: 3, shared: true }
  claude-slot: { workspaces: [d1] }
workflows:
  development:
    timezone: Europe/Helsinki
    triggers:
      - every: 5m
        run: discover-development
    operations:
      discover-development: { kind: script, command: node scripts/discover.mjs }
      review: { kind: agent, engine: codex, agent: code-reviewer, schema: review.json, thread: per-subject, pool: codex-review, placement: herdr, then: review-verdict }
      review-verdict: { kind: agent, engine: claude, skill: post-review, pool: claude-slot }
  staging:
    enabled: false
    triggers: [{ cron: "0 6 * * 1-5", run: discover-staging }]
`;

test('reads the plan example: pools, workflows, defaults and a disabled sketch', () => {
  const { manifest, warnings } = parseManifest(VALID, '/repo/operator.yaml');
  assert.equal(manifest.project, 'project-a');
  assert.equal(manifest.state.namespace, 'op-project-a');
  assert.deepEqual(manifest.pools.get('codex-review'), { kind: 'limit', name: 'codex-review', limit: 3, slotTtlMs: 4 * 3_600_000, shared: true, perHost: false });
  assert.deepEqual(manifest.pools.get('claude-slot'), { kind: 'workspaces', name: 'claude-slot', members: [{ name: 'd1', cwd: '/repo', herdr: 'd1' }] });
  const development = manifest.workflows.get('development');
  assert.equal(development?.triggers[0]?.kind, 'every');
  const review = development?.operations.get('review');
  assert.equal(review?.placement, 'herdr');
  assert.equal(review?.thread, 'per-subject');
  assert.equal(development?.operations.get('discover-development')?.placement, 'headless');
  assert.equal(development?.operations.get('discover-development')?.timeoutMs, 15 * 60_000);
  assert.equal(manifest.workflows.get('staging')?.enabled, false);
  assert.deepEqual(warnings, ['workflows.staging.triggers[0].run: unknown operation "discover-staging" (workflow disabled)']);
});

test('reports every unresolved reference of an enabled workflow with its path', () => {
  const broken = VALID.replace('pool: codex-review, placement', 'pool: nowhere, placement').replace('run: discover-development', 'run: discover');
  assert.throws(() => parseManifest(broken, 'operator.yaml'), (error: unknown) => {
    assert.ok(error instanceof ManifestError);
    assert.deepEqual(error.problems, [
      'workflows.development.operations.review.pool: unknown pool "nowhere"',
      'workflows.development.triggers[0].run: unknown operation "discover"',
    ]);
    return true;
  });
});

test('refuses unknown fields, a wrong contract and engine misuse', () => {
  const text = `
contract: 2
project: Bad_Name
workflows:
  w:
    operations:
      a: { kind: agent, engine: claude, placement: nowhere, colour: red }
      b: { kind: script, command: x, then: a }
`;
  assert.throws(() => parseManifest(text, 'm.yaml'), (error: unknown) => {
    assert.ok(error instanceof ManifestError);
    const all = error.problems.join('\n');
    assert.match(all, /contract: this runtime speaks contract 1/);
    assert.match(all, /manifest\.project: "Bad_Name" must match/);
    assert.match(all, /operations\.a\.colour: unknown field/);
    assert.match(all, /operations\.a: a claude operation needs skill or prompt/);
    assert.match(all, /operations\.a\.placement: expected headless or herdr/);
    assert.match(all, /operations\.b\.then: then is for codex schema operations/);
    return true;
  });
});

test('caps Guard slot leases at Ainoflow\'s 24 hours', () => {
  assert.throws(() => parseManifest(VALID.replace('{ limit: 3, shared: true }', '{ limit: 3, slotTtl: 2d }'), 'm.yaml'), /slotTtl: Guard slot leases cannot exceed 24h/);
});

test('a bad runtime value is reported, not replaced by its default', () => {
  const text = VALID.replace('state: { provider: ainoflow }', 'state: { provider: ainoflow }\nruntime: { tick: nope, leaseTtl: -1 }');
  assert.throws(() => parseManifest(text, 'm.yaml'), (error: unknown) => {
    assert.ok(error instanceof ManifestError);
    assert.equal(error.problems.length, 2);
    assert.match(error.problems.join('\n'), /runtime\.tick: expected a duration/);
    assert.match(error.problems.join('\n'), /runtime\.leaseTtl: expected a duration/);
    return true;
  });
});

test('runs may not wait on the person in their own session unless the manifest says they may', () => {
  const at = (value: string) => parseManifest(VALID.replace('state: { provider: ainoflow }', `state: { provider: ainoflow }\nruntime: { sessionQuestions: ${value} }`), 'm.yaml').manifest.runtime.sessionQuestions;
  assert.equal(parseManifest(VALID, 'm.yaml').manifest.runtime.sessionQuestions, false);
  assert.equal(at('true'), true);
  assert.throws(() => at('"yes"'), /runtime\.sessionQuestions: expected true or false/);
});

test('an interactive claude operation that starts in plan mode is warned about unless sessions may ask', () => {
  const warned = (args: string, kind = 'interactive', runtime = '') => parseManifest(`contract: 1
project: demo
state: { provider: ainoflow }
${runtime}
workflows:
  w:
    operations:
      task: { kind: ${kind}, engine: claude, prompt: work, placement: herdr, args: ${args} }
`, 'm.yaml').warnings.filter((warning) => warning.includes('workflows.w.operations.task: starts in plan mode')).length;
  assert.equal(warned("['--permission-mode', plan]"), 1);
  assert.equal(warned("['--permission-mode=plan']"), 1);
  assert.equal(warned("['--permission-mode', auto]"), 0);
  assert.equal(warned("['--permission-mode', plan]", 'agent'), 0);
  assert.equal(warned("['--permission-mode', plan]", 'interactive', 'runtime: { sessionQuestions: true }'), 0);
});

test('runtime.pinnedWait defaults to an hour, reads a duration and turns off', () => {
  const at = (runtime: string) => parseManifest(VALID.replace('state: { provider: ainoflow }', `state: { provider: ainoflow }\nruntime: ${runtime}`), 'm.yaml').manifest.runtime.pinnedWaitMs;
  assert.equal(parseManifest(VALID, 'm.yaml').manifest.runtime.pinnedWaitMs, 3_600_000);
  assert.equal(at('{ pinnedWait: 3h }'), 3 * 3_600_000);
  assert.equal(at('{ pinnedWait: off }'), Infinity);
  assert.throws(() => at('{ pinnedWait: soon }'), /runtime\.pinnedWait: expected a duration/);
});

test('enabled must be a boolean, not a string that looks like one', () => {
  assert.throws(() => parseManifest(VALID.replace('    enabled: false', '    enabled: "false"'), 'm.yaml'), /workflows\.staging\.enabled: expected true or false/);
});

test('an operation that can outlive its Guard slot is refused', () => {
  const text = VALID.replace('{ limit: 3, shared: true }', '{ limit: 3, slotTtl: 1h, shared: true }');
  assert.throws(() => parseManifest(text, 'm.yaml'), /operations\.review\.timeout: 14400s exceeds pool codex-review slotTtl 3600s/);
});

test('an interactive operation needs a terminal placement and runs claude or a command', () => {
  const text = `
contract: 1
project: demo
state: { provider: file }
workflows:
  w:
    operations:
      plan: { kind: interactive, engine: claude, skill: plan-change }
      review: { kind: interactive, engine: codex, agent: reviewer, placement: herdr }
      mode: { kind: session, command: x }
`;
  assert.throws(() => parseManifest(text, 'm.yaml'), (error: unknown) => {
    assert.ok(error instanceof ManifestError);
    const all = error.problems.join('\n');
    assert.match(all, /operations\.plan\.placement: an interactive operation needs a terminal placement/);
    assert.match(all, /operations\.review\.engine: an interactive operation runs claude or a command/);
    assert.match(all, /operations\.mode\.kind: expected one of script, agent, interactive/);
    return true;
  });
});

test('a claude agent placed in a tab is a warning, since nobody can talk to it; interactive, headless and the headless monitor are not', () => {
  const { manifest, warnings } = parseManifest(`
contract: 1
project: demo
state: { provider: file }
herdr: { workspace: demo }
root: {}
workflows:
  w:
    operations:
      watched: { kind: agent, engine: claude, prompt: 'Do {subject}', placement: herdr }
      quiet: { kind: agent, engine: claude, prompt: 'Do {subject}' }
      steered: { kind: interactive, engine: claude, prompt: 'Do {subject}', placement: herdr }
      checked: { kind: agent, engine: command, command: 'true', placement: herdr }
`, '/repo/operator.yaml');
  const monitor = manifest.workflows.get('root')?.operations.get('monitor');
  assert.equal(monitor?.kind, 'agent');
  assert.equal(monitor?.placement, 'headless', 'the runtime\'s own monitor is a claude agent, so it opens no tab nobody can talk to');
  assert.equal(monitor?.keepTabMs, 0);
  assert.deepEqual(warnings, ['workflows.w.operations.watched: kind agent with engine claude in a herdr tab shows claude -p output nobody can talk to; use kind: interactive for work a person should steer']);
});

test('notify defaults to an agent\'s questions and failures, and takes only result statuses', () => {
  const text = (notify: string): string => `
contract: 1
project: demo
state: { provider: file }
workflows:
  w:
    operations:
      scan: { kind: script, command: x }
      plan: { kind: interactive, engine: claude, skill: plan-change, placement: herdr, timeout: 2h }
      verify: { kind: agent, engine: claude, skill: verify-change${notify} }
`;
  const operations = parseManifest(text(''), 'm.yaml').manifest.workflows.get('w')?.operations;
  assert.deepEqual(operations?.get('scan')?.notify, []);
  assert.deepEqual(operations?.get('plan')?.notify, ['needs-input', 'failed']);
  assert.equal(operations?.get('plan')?.kind, 'interactive');
  assert.equal(operations?.get('plan')?.timeoutMs, 2 * 3_600_000);
  assert.deepEqual(operations?.get('verify')?.notify, ['needs-input', 'failed']);
  const chosen = parseManifest(text(', notify: [done, failed]'), 'm.yaml').manifest.workflows.get('w')?.operations;
  assert.deepEqual(chosen?.get('verify')?.notify, ['done', 'failed']);
  assert.deepEqual(parseManifest(text(', notify: []'), 'm.yaml').manifest.workflows.get('w')?.operations.get('verify')?.notify, []);
  assert.throws(() => parseManifest(text(', notify: [blocked]'), 'm.yaml'), /operations\.verify\.notify: expected a list of result statuses/);
});

test('limit names a limit pool, and read access needs a workspaces pool', () => {
  const text = (review: string): string => `
contract: 1
project: demo
state: { provider: file }
pools:
  slots: { workspaces: [d1, d2] }
  codex: { limit: 2, slotTtl: 1h }
workflows:
  w:
    operations:
      review: ${review}
`;
  const review = parseManifest(text('{ kind: agent, engine: command, command: x, pool: slots, access: read, limit: codex, timeout: 45m }'), 'm.yaml').manifest.workflows.get('w')?.operations.get('review');
  assert.equal(review?.access, 'read');
  assert.equal(review?.limit, 'codex');
  assert.equal(parseManifest(text('{ kind: script, command: x }'), 'm.yaml').manifest.workflows.get('w')?.operations.get('review')?.access, 'write');
  assert.throws(() => parseManifest(text('{ kind: agent, engine: command, command: x, pool: codex, access: read, limit: slots, timeout: 2h }'), 'm.yaml'), (error: unknown) => {
    assert.ok(error instanceof ManifestError);
    const all = error.problems.join('\n');
    assert.match(all, /operations\.review\.limit: pool slots is a workspaces pool/);
    assert.match(all, /operations\.review\.access: read access places a run in a workspace member/);
    assert.match(all, /operations\.review\.timeout: 7200s exceeds pool codex slotTtl 3600s/);
    return true;
  });
  assert.throws(() => parseManifest(text('{ kind: agent, engine: command, command: x, pool: slots, access: write-ish }'), 'm.yaml'), /operations\.review\.access: expected write or read/);
});

test('keepTab keeps a herdr tab open after its run, and needs a herdr placement', () => {
  const text = (op: string): string => `
contract: 1
project: demo
state: { provider: file }
workflows:
  w:
    operations:
      plan: ${op}
`;
  assert.equal(parseManifest(text('{ kind: interactive, engine: claude, skill: plan-change, placement: herdr, keepTab: 30m }'), 'm.yaml').manifest.workflows.get('w')?.operations.get('plan')?.keepTabMs, 30 * 60_000);
  assert.equal(parseManifest(text('{ kind: interactive, engine: claude, skill: plan-change, placement: herdr }'), 'm.yaml').manifest.workflows.get('w')?.operations.get('plan')?.keepTabMs, 0);
  assert.throws(() => parseManifest(text('{ kind: agent, engine: claude, skill: plan-change, keepTab: 30m }'), 'm.yaml'), /operations\.plan\.keepTab: keepTab keeps a herdr tab open; the placement is headless/);
});

test('tabs per-subject keeps one herdr tab for the subject, needs a herdr placement, and replaces keepTab', () => {
  const text = (op: string): string => `
contract: 1
project: demo
state: { provider: file }
workflows:
  w:
    operations:
      plan: ${op}
`;
  const tabs = (op: string) => parseManifest(text(op), 'm.yaml').manifest.workflows.get('w')?.operations.get('plan')?.tabs;
  assert.equal(tabs('{ kind: interactive, engine: claude, skill: plan-change, placement: herdr, tabs: per-subject }'), 'per-subject');
  assert.equal(tabs('{ kind: interactive, engine: claude, skill: plan-change, placement: herdr }'), 'per-job');
  assert.throws(() => parseManifest(text('{ kind: agent, engine: claude, skill: plan-change, tabs: per-subject }'), 'm.yaml'), /operations\.plan\.tabs: a per-subject tab is a herdr tab; the placement is headless/);
  assert.throws(() => parseManifest(text('{ kind: interactive, engine: claude, skill: plan-change, placement: herdr, tabs: per-subject, keepTab: 30m }'), 'm.yaml'), /operations\.plan\.keepTab: a per-subject tab stays open until its subject ends/);
  assert.throws(() => parseManifest(text('{ kind: interactive, engine: claude, skill: plan-change, placement: herdr, tabs: forever }'), 'm.yaml'), /operations\.plan\.tabs: expected per-job or per-subject/);
});


test('Codex fallback is explicit and refuses untranslatable Claude restrictions', () => {
  const text = (args: string, extra = '') => `contract: 1
project: demo
state: { provider: file }
workflows:
  w:
    operations:
      task: { kind: agent, engine: claude, prompt: 'Do work', fallback: codex, args: ${args}${extra} }
`;
  assert.equal(parseManifest(text("['--permission-mode', auto, '--verbose']"), 'm.yaml').manifest.workflows.get('w')?.operations.get('task')?.fallback, 'codex');
  assert.equal(parseManifest(text('[]').replace(', fallback: codex', ''), 'm.yaml').manifest.workflows.get('w')?.operations.get('task')?.fallback, undefined);
  for (const args of ["['--allowedTools', Read]", "['--disallowedTools', Bash]", "['--permission-mode', plan]", "['--settings', policy.json]"]) {
    assert.throws(() => parseManifest(text(args), 'm.yaml'), /cannot translate Claude argument/);
  }
  assert.throws(() => parseManifest(text('[]').replace('engine: claude', 'engine: codex'), 'm.yaml'), /only claude operations/);
});

test('Claude fallback is explicit and only for codex agent operations with a schema', () => {
  const text = (op: string) => `contract: 1
project: demo
state: { provider: file }
workflows:
  w:
    operations:
      review: ${op}
      verdict: { kind: script, command: 'true' }
`;
  const fallback = (op: string) => parseManifest(text(op), 'm.yaml').manifest.workflows.get('w')?.operations.get('review')?.fallback;
  assert.equal(fallback("{ kind: agent, engine: codex, agent: code-reviewer, schema: review.json, fallback: claude, args: ['-c', 'approval_policy=on-request'], then: verdict }"), 'claude');
  assert.equal(fallback('{ kind: agent, engine: codex, agent: code-reviewer, schema: review.json }'), undefined);
  assert.throws(() => parseManifest(text('{ kind: agent, engine: codex, agent: code-reviewer, fallback: claude }'), 'm.yaml'), /review\.fallback: only codex agent operations with a schema may opt into fallback: claude/);
  assert.throws(() => parseManifest(text('{ kind: agent, engine: claude, prompt: Work, fallback: claude }'), 'm.yaml'), /only codex agent operations with a schema/);
  assert.throws(() => parseManifest(text('{ kind: agent, engine: codex, agent: code-reviewer, schema: review.json, fallback: gemini }'), 'm.yaml'), /review\.fallback: expected codex \(for a claude operation\) or claude \(for a codex schema operation\)/);
});

/** The manifest's problems, joined; fails when it parses. */
function problemsOf(text: string): string {
  try { parseManifest(text, 'm.yaml'); } catch (error) { if (error instanceof ManifestError) return error.problems.join('\n'); throw error; }
  assert.fail('the manifest parsed');
}

test('root sessions add the reserved root workflow with its monitor, in the project\'s herdr workspace unless one is named', () => {
  const text = (extra: string, herdr = 'herdr: { workspace: acme }'): string => `
contract: 1
project: acme
state: { provider: file }
${herdr}
${extra}
workflows:
  tasks: { operations: { discover: { kind: script, command: 'true' } } }
`;
  const { manifest } = parseManifest(text("root: { instructions: operator/root.md, model: opus, monitor: { stuckAfter: 3h } }"), '/repo/operator.yaml');
  assert.deepEqual(manifest.rootSessions, { args: [], model: 'opus', instructions: '/repo/operator/root.md', monitor: { stuckAfterMs: 3 * 3_600_000, timeoutMs: 3_600_000 } });
  const monitor = manifest.workflows.get('root')?.operations.get('monitor');
  assert.equal(monitor?.engine, 'claude');
  assert.equal(monitor?.exclusive, true);
  assert.match(monitor?.prompt ?? '', /templates\/root\/monitor\.md and this project's instructions in \/repo\/operator\/root\.md/);
  assert.equal(parseManifest(text('root: { monitor: false }'), '/repo/operator.yaml').manifest.rootSessions?.monitor, undefined);
  assert.equal(parseManifest(text(''), '/repo/operator.yaml').manifest.workflows.has('root'), false);
  const unnamed = parseManifest(text('terminal: herdr\nroot: {}', ''), '/repo/operator.yaml').manifest;
  assert.deepEqual(unnamed.herdr, { workspace: 'acme' }, 'herdr root sessions need no workspace written');
  assert.ok(unnamed.rootSessions);
  const unknown = problemsOf(text('root: { colour: red, monitor: { every: 1m } }'));
  assert.match(unknown, /root\.colour: unknown field/);
  assert.match(unknown, /root\.monitor\.every: unknown field/);
});

test('terminal names where watched runs open: hc when left out, and either labels its sessions with the project unless herdr.workspace names one', () => {
  const text = (extra: string): string => `
contract: 1
project: acme
state: { provider: file }
${extra}
workflows:
  tasks: { operations: { discover: { kind: script, command: 'true' } } }
`;
  const unset = parseManifest(text('root: {}'), '/repo/operator.yaml').manifest;
  assert.equal(unset.terminal, 'hc', 'Herdr Core when the manifest names no terminal');
  assert.deepEqual(unset.herdr, { workspace: 'acme' }, 'Core has no workspaces: the root needs none named');
  const herdr = parseManifest(text('terminal: herdr\nroot: {}'), '/repo/operator.yaml').manifest;
  assert.equal(herdr.terminal, 'herdr', 'herdr stays a choice');
  assert.deepEqual(herdr.herdr, { workspace: 'acme' }, 'its workspace is the project\'s name by default');
  assert.deepEqual(parseManifest(text('terminal: hc\nherdr: { workspace: other }'), '/repo/operator.yaml').manifest.herdr, { workspace: 'other' });
  assert.equal(parseManifest(text('terminal: herdr\nherdr: { workspace: acme }'), '/repo/operator.yaml').manifest.terminal, 'herdr');
  assert.match(problemsOf(text('terminal: orca')), /terminal: expected herdr or hc/);
});

test('primary names a declared host, and root sessions on several hosts need one', () => {
  const text = (extra: string): string => `
contract: 1
project: acme
state: { provider: file }
herdr: { workspace: acme }
${extra}
pools:
  slot: { workspaces: { w1: { cwd: ., host: host-a }, w2: { cwd: ., host: host-b } } }
workflows:
  tasks: { operations: { discover: { kind: script, command: 'true' } } }
`;
  assert.equal(parseManifest(text('primary: host-a\nroot: {}'), 'm.yaml').manifest.primary, 'host-a');
  assert.match(problemsOf(text('primary: host-c')), /primary: "host-c" is not a host any workspace names \(host-a, host-b\)/);
  assert.match(problemsOf(text('root: {}')), /root: a manifest that names hosts names its primary/);
});

test('a managed worktree member needs a cwd, and clean paths need a managed worktree', () => {
  const text = (member: string): string => `
contract: 1
project: acme
state: { provider: file }
pools:
  slot: { workspaces: { ${member} } }
workflows:
  tasks: { operations: { discover: { kind: script, command: 'true' } } }
`;
  const pool = parseManifest(text("w: { count: 2, cwd: '../acme-{name}', herdr: acme, worktree: true, clean: [Temp] }"), '/repo/operator.yaml').manifest.pools.get('slot');
  assert.equal(pool?.kind, 'workspaces');
  if (pool?.kind !== 'workspaces') return;
  assert.deepEqual(pool.members.map((member) => [member.name, member.cwd, member.worktree]), [['w1', '/acme-w1', { clean: ['Temp'] }], ['w2', '/acme-w2', { clean: ['Temp'] }]]);
  assert.deepEqual(pool.groups, [{ prefix: 'w', cwd: '../acme-{name}', herdr: 'acme', worktree: { clean: ['Temp'] } }]);
  assert.match(problemsOf(text('w1: { worktree: true }')), /w1\.worktree: a managed worktree needs its own cwd/);
  assert.match(problemsOf(text('w1: { cwd: ../x, clean: [Temp] }')), /w1\.clean: clean applies to a managed worktree/);
  assert.match(problemsOf(text('w1: { cwd: ../x, worktree: true, clean: [../up, .git] }')), /w1\.clean: expected a list of paths inside the worktree/);
});

test('a clean path never names the worktree itself, and a managed worktree is never the main checkout', () => {
  const text = (member: string): string => `
contract: 1
project: acme
state: { provider: file }
pools:
  slot: { workspaces: { ${member} } }
workflows:
  tasks: { operations: { discover: { kind: script, command: 'true' } } }
`;
  for (const clean of ['.', './', 'a/..', '']) assert.match(problemsOf(text(`w1: { cwd: ../x, worktree: true, clean: ['${clean}'] }`)), /w1\.clean: expected a list of paths inside the worktree/, clean);
  assert.match(problemsOf(text('w1: { cwd: ., worktree: true }')), /w1\.cwd: a managed worktree is never the main checkout itself/);
  assert.equal(parseManifest(text("w1: { cwd: ../x, worktree: true, clean: ['Temp/', 'build/cache'] }"), '/repo/operator.yaml').manifest.pools.size, 1);
});

test('each managed worktree has a directory of its own', () => {
  const text = (members: string): string => `
contract: 1
project: acme
state: { provider: file }
pools:
  slot: { workspaces: { ${members} } }
workflows:
  tasks: { operations: { discover: { kind: script, command: 'true' } } }
`;
  // Without {name}, a group's on-demand slots would share its permanent slot's directory.
  assert.match(problemsOf(text("w: { count: 1, cwd: ../slot, worktree: true }")), /w\.cwd: a group of managed worktrees needs \{name\} in its cwd/);
  assert.match(problemsOf(text('a: { cwd: ../x, worktree: true }, b: { cwd: ../x, worktree: true }')), /managed worktree .* is shared with another member/);
  assert.equal(parseManifest(text("w: { count: 2, cwd: '../slot-{name}', worktree: true }"), '/repo/operator.yaml').manifest.pools.size, 1);
  assert.match(problemsOf(text("w: { count: 1, cwd: '../slots/{name}/..', worktree: true }")), /w\.cwd: a group of managed worktrees needs \{name\} in its cwd/, 'a {name} that resolves away is no name');
  // The same path on two hosts is two directories.
  assert.equal(parseManifest(text('a: { host: h1, cwd: ../x, worktree: true }, b: { host: h2, cwd: ../x, worktree: true }'), '/repo/operator.yaml').manifest.pools.size, 1);
});

test('state.provider is required, and the problem names both choices', () => {
  assert.match(problemsOf(VALID.replace('state: { provider: ainoflow }\n', '')), /state\.provider: name where the state lives: state: \{ provider: file \} keeps it on this host, state: \{ provider: ainoflow \} shares it between hosts/);
  assert.match(problemsOf(VALID.replace('state: { provider: ainoflow }', 'state: { dir: ~/s }')), /state\.provider: name where the state lives/);
  const { manifest } = parseManifest(VALID.replace('state: { provider: ainoflow }', 'state: { provider: file }'), '/repo/operator.yaml');
  assert.equal(manifest.state.provider, 'file');
  assert.match(manifest.state.dir ?? '', /operator[/\\]_state$/, 'one folder for every project of the user, so shared pools count across them');
  const named = parseManifest(VALID.replace('state: { provider: ainoflow }', 'state: { provider: file, dir: ~/s }'), '/repo/operator.yaml').manifest;
  assert.match(named.state.dir ?? '', /[/\\]s$/);
});

test('base names a branch slots start from, and is left out by default', () => {
  assert.equal(parseManifest(VALID, '/repo/operator.yaml').manifest.base, undefined);
  assert.equal(parseManifest(`${VALID}base: release/2.x\n`, '/repo/operator.yaml').manifest.base, 'release/2.x');
  for (const bad of ['-dev', 'a..b', 'dev/', '.hidden', 'x.lock', 'has space']) {
    assert.throws(() => parseManifest(`${VALID}base: '${bad}'\n`, '/repo/operator.yaml'), /base: .* is not a branch name/, bad);
  }
  assert.throws(() => parseManifest(`${VALID}base: 7\n`, '/repo/operator.yaml'), /manifest\.base: expected a non-empty string/);
});

test('control names the update a daemon runs on its host, with an interval and a timeout', () => {
  assert.equal(parseManifest(VALID, '/repo/operator.yaml').manifest.control, undefined);
  const control = parseManifest(`${VALID}control: { update: 'git pull --ff-only' }\n`, '/repo/operator.yaml').manifest.control;
  assert.deepEqual(control, { update: 'git pull --ff-only', everyMs: 5 * 60_000, timeoutMs: 10 * 60_000 });
  const tuned = parseManifest(`${VALID}control: { update: 'bash scripts/pull.sh', every: 2m, timeout: 90s }\n`, '/repo/operator.yaml').manifest.control;
  assert.deepEqual(tuned, { update: 'bash scripts/pull.sh', everyMs: 120_000, timeoutMs: 90_000 });
  assert.throws(() => parseManifest(`${VALID}control: { every: 2m }\n`, '/repo/operator.yaml'), /control\.update: is required/);
  assert.throws(() => parseManifest(`${VALID}control: { update: x, often: 2m }\n`, '/repo/operator.yaml'), /control\.often: unknown field/);
  assert.throws(() => parseManifest(`${VALID}control: { update: x, every: 0 }\n`, '/repo/operator.yaml'), /control\.every/);
  assert.throws(() => parseManifest(`${VALID}control: pull\n`, '/repo/operator.yaml'), /manifest\.control: expected a mapping/);
});

test('a manifest records the digest of the text it was read from', () => {
  assert.equal(parseManifest(VALID, '/repo/operator.yaml').manifest.digest, manifestDigest(VALID));
  assert.notEqual(parseManifest(`${VALID}# changed\n`, '/repo/operator.yaml').manifest.digest, manifestDigest(VALID));
});

test('workflows.<name>.notes.start names an operation of its workflow', () => {
  const withNotes = VALID.replace('    timezone: Europe/Helsinki\n', '    timezone: Europe/Helsinki\n    notes: { start: review-verdict }\n');
  assert.deepEqual(parseManifest(withNotes, '/repo/operator.yaml').manifest.workflows.get('development')?.notes, { start: 'review-verdict' });
  assert.equal(parseManifest(VALID, '/repo/operator.yaml').manifest.workflows.get('development')?.notes, undefined);
  const unknown = VALID.replace('    timezone: Europe/Helsinki\n', '    timezone: Europe/Helsinki\n    notes: { start: nowhere, after: 1 }\n');
  assert.throws(() => parseManifest(unknown, '/repo/operator.yaml'), (error: unknown) => {
    assert.ok(error instanceof ManifestError);
    assert.ok(error.problems.includes('workflows.development.notes.after: unknown field'));
    assert.ok(error.problems.includes('workflows.development.notes.start: unknown operation "nowhere"'));
    return true;
  });
});
