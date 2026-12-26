import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../bin/wse.mjs', import.meta.url));

test('wse changed auto-detects companion data wse-state via CORTICO_COMPANION_DATA', async () => {
  const data = await mkdtemp(join(tmpdir(), 'wse-cli-'));
  const state = join(data, 'home', 'companion', 'data', 'wse-state');
  await mkdir(join(state, 'preimage'), { recursive: true });
  const env = { ...process.env, CORTICO_COMPANION_DATA: data };
  delete env.WSE_STATE_DIR;
  const r = spawnSync(process.execPath, [CLI, 'changed'], { cwd: tmpdir(), env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /stateDir: .*home.*companion.*data.*wse-state/);
  await rm(data, { recursive: true, force: true });
});
