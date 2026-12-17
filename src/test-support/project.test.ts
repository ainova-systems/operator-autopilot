import assert from 'node:assert/strict';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createTestProject } from './project.ts';

test('cleanup removes the project while a run is still writing into it', async () => {
  for (let round = 0; round < 5; round++) {
    const project = await createTestProject();
    const runDir = join(project.root, '.runtime', 'runs', 'r1');
    await mkdir(runDir, { recursive: true });
    const until = Date.now() + 40;
    const writer = (async () => {
      let n = 0;
      while (Date.now() < until) {
        try { await writeFile(join(runDir, `f${n++}`), 'x'); } catch { /* the directory is gone */ }
      }
    })();
    await project.cleanup();
    await writer;
    await project.cleanup();
    await assert.rejects(access(project.root));
  }
});
