import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';

const { on, permissions, jobs } = parse(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
const canPublish = Object.entries(jobs).filter(([, job]) => job.permissions?.['id-token'] !== undefined);

test('only the jobs that write to npm can authenticate to it, and none of them runs on a pull request', () => {
  assert.deepEqual(Object.keys(on).sort(), ['pull_request', 'release']);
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
  // The whole list: any other action or command would run next to the right to publish.
  assert.deepEqual(npm.steps.flatMap(step => step.uses ? [step.uses.split('@')[0]] : []), ['actions/setup-node', 'actions/download-artifact']);
  assert.deepEqual(npm.steps.flatMap(step => step.run ? [step.run.trim()] : []), [
    'set -euo pipefail\nnpm install -g "npm@$NPM_VERSION"\nnpm --version',
    'set -euo pipefail\nnpm publish "$RUNNER_TEMP/package/ainova-systems-operator-$VERSION.tgz" \\\n' +
      '  --ignore-scripts --provenance --access public --tag "$CHANNEL"',
  ]);
  const upload = checks.steps.findIndex(step => step.uses?.startsWith('actions/upload-artifact'));
  const pack = checks.steps.findIndex(step => step.run?.startsWith('npm run test:pack -- "$RUNNER_TEMP/package"'));
  assert.ok(pack >= 0 && upload > pack, 'uploaded after the pack test kept it');
  const download = npm.steps.find(step => step.uses?.startsWith('actions/download-artifact'));
  assert.equal(download.with.name, checks.steps[upload].with.name);
});

test('the image of a release waits for a successful npm publish', () => {
  assert.deepEqual(jobs.image.needs, ['package', 'npm']);
  assert.equal(jobs.image.if, "!cancelled() && needs.package.result == 'success' && (needs.npm.result == 'success' || github.event_name != 'release')");
});
