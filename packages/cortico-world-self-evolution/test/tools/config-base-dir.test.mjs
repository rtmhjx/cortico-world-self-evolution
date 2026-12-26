import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { parseConfig } from '../../src/config.mjs';
import worldDef from '../../src/world.mjs';

test('regression: parseConfig resolves relative root/stateDir/envDir/dataDir against ctx.botDir instead of process.cwd()', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'wse-basedir-'));
  t.after(() => rm(base, { recursive: true, force: true }));

  const otherCwd = join(base, 'other-cwd');
  const botDir = join(base, 'deployments', 'worker-a');
  const repoRoot = join(base, 'repo-root');
  const absRoot = join(base, 'abs-workspace');
  const absState = join(base, 'abs-wse-state');

  await Promise.all([
    mkdir(otherCwd, { recursive: true }),
    mkdir(botDir, { recursive: true }),
    mkdir(repoRoot, { recursive: true }),
    mkdir(absRoot, { recursive: true }),
    mkdir(absState, { recursive: true }),
  ]);

  t.mock.method(process, 'cwd', () => otherCwd);

  // 1. ctx.botDir takes precedence as baseDir when process.cwd() differs
  const botCfg = parseConfig({
    botDir,
    dataDir: 'data',
    cfg: {
      enabled: true,
      root: '.',
      stateDir: 'data/wse-state',
      envDir: 'env',
    },
  });
  assert.equal(botCfg.rootDir, resolve(botDir));
  assert.equal(botCfg.stateDir, resolve(botDir, 'data', 'wse-state'));
  assert.equal(botCfg.envDir, resolve(botDir, 'env'));
  assert.equal(botCfg.dataDir, resolve(botDir, 'data'));
  assert.notEqual(botCfg.rootDir, resolve(otherCwd));
  assert.notEqual(botCfg.stateDir, resolve(otherCwd, 'data', 'wse-state'));

  // 2. ctx.repoRoot acts as baseDir when ctx.botDir is omitted
  const repoCfg = parseConfig({
    repoRoot,
    cfg: {
      enabled: true,
      root: '.',
      stateDir: 'data/wse-state',
    },
  });
  assert.equal(repoCfg.rootDir, resolve(repoRoot));
  assert.equal(repoCfg.stateDir, resolve(repoRoot, 'data', 'wse-state'));
  assert.equal(repoCfg.envDir, resolve(repoRoot));

  // 3. Absolute paths remain unchanged regardless of ctx.botDir / process.cwd()
  const absCfg = parseConfig({
    botDir,
    cfg: {
      enabled: true,
      root: absRoot,
      stateDir: absState,
    },
  });
  assert.equal(absCfg.rootDir, resolve(absRoot));
  assert.equal(absCfg.stateDir, resolve(absState));

  // 4. Relative paths fall back to process.cwd() only when neither botDir nor repoRoot is set
  const cwdCfg = parseConfig({
    cfg: {
      enabled: true,
      root: '.',
      stateDir: 'data/wse-state',
    },
  });
  assert.equal(cwdCfg.rootDir, resolve(otherCwd));
  assert.equal(cwdCfg.stateDir, resolve(otherCwd, 'data', 'wse-state'));

  // 5. worldDef.create preserves ctx.botDir base resolution end-to-end
  const world = worldDef.create({
    botDir,
    cfg: {
      enabled: true,
      root: '.',
      stateDir: 'data/wse-state',
    },
  });
  t.after(() => world.stop());
  assert.equal(world.config.rootDir, resolve(botDir));
  assert.equal(world.config.stateDir, resolve(botDir, 'data', 'wse-state'));
});
