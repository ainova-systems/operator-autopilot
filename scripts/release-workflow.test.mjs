import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';

const { permissions, jobs } = parse(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
const canPublish = Object.entries(jobs).filter(([, job]) => job.permissions?.['id-token'] !== undefined);
const commands = job => job.steps.map(step => step.run ?? '').join('\n');

test('only the jobs that write to npm can authenticate to it, and none of them runs on a pull request', () => {
  assert.deepEqual(permissions, { contents: 'read' });
  // A job without its own permissions takes the workflow's; `write-all` would be a string here.
  for (const [name, job] of Object.entries(jobs)) assert.equal(typeof (job.permissions ?? {}), 'object', name);
  assert.deepEqual(canPublish.map(([name]) => name).sort(), ['next', 'npm']);
  for (const [name, job] of canPublish) {
    assert.match(job.if, /^github\.event_name == 'release'( && [^|]+)?$/, `${name} runs only on a release`);
  }
});

test('the publishing job runs nothing of the project and publishes the tarball the package job tested', () => {
  const { npm, package: checks } = jobs;
  assert.equal(npm.needs, 'package');
  assert.ok(!npm.steps.some(step => step.uses?.startsWith('actions/checkout')), 'no checkout');
  assert.doesNotMatch(commands(npm), /npm (ci|test|run|version)|node /);
  assert.match(commands(npm), /npm publish "\$RUNNER_TEMP\/package\/[^"]+\.tgz"/);
  const upload = checks.steps.findIndex(step => step.uses?.startsWith('actions/upload-artifact'));
  const pack = checks.steps.findIndex(step => step.run?.startsWith('npm run test:pack -- "$RUNNER_TEMP/package"'));
  assert.ok(pack >= 0 && upload > pack, 'uploaded after the pack test kept it');
  const download = npm.steps.find(step => step.uses?.startsWith('actions/download-artifact'));
  assert.equal(download.with.name, checks.steps[upload].with.name);
});
