import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JobManager } from '../../src/io/jobs.mjs';
import { workspaceRun } from '../../src/tools/run.mjs';

function makeCtx(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wse-cmdguard-'));
  const rootDir = join(dir, 'work');
  const stateDir = join(dir, 'state');
  const jobManager = new JobManager({ stateDir });
  t.after(async () => {
    await jobManager.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { rootDir, stateDir, jobManager, useScope: false };
}

test('workspaceRun rejects a shell line passed as command without args, and points to script', async t => {
  const ctx = makeCtx(t);
  await assert.rejects(
    workspaceRun({ command: 'echo hello && echo bye' }, ctx),
    (err) => err instanceof TypeError
      && /command must be a single executable path without whitespace/.test(err.message)
      && /script/.test(err.message),
  );
});

test('workspaceRun still accepts command + args and a multi-word script', async t => {
  const ctx = makeCtx(t);
  await mkdir(ctx.rootDir, { recursive: true });
  const ok = await workspaceRun({ command: 'echo', args: ['hello'] }, ctx);
  assert.match(ok.split('\n')[0], /^RUN exit=0/);
  assert.match(ok, /hello/);
  const okScript = await workspaceRun({ script: 'echo one && echo two' }, ctx);
  assert.match(okScript, /one[\s\S]*two/);
});
