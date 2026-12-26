import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { legacyConfigKeys } from '../src/config.mjs';
import { getWorkspaceSpecs } from '../src/specs.mjs';

const CLI = fileURLToPath(new URL('../bin/wse.mjs', import.meta.url));
const readPkg = (rel) => readFile(new URL(rel, import.meta.url), 'utf8');

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.WSE_STATE_DIR;
  delete env.CORTICO_COMPANION_DATA;
  delete env.CORTICO_HOME;
  return { ...env, ...extra };
}

test('wse changed auto-detects cwd/wse-state/preimage', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'wse-cwd-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(join(base, 'wse-state', 'preimage'), { recursive: true });
  const r = spawnSync(process.execPath, [CLI, 'changed'], { cwd: base, env: cleanEnv(), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /stateDir: .*wse-state, source: cwd\/wse-state/);
});

test('wse changed auto-detects host stateDir via CORTICO_HOME and custom config.json', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'wse-home-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const state = join(base, 'home', 'companion', 'data', 'wse-state');
  await mkdir(join(state, 'preimage'), { recursive: true });
  const r1 = spawnSync(process.execPath, [CLI, 'changed'], {
    cwd: tmpdir(),
    env: cleanEnv({ CORTICO_HOME: base }),
    encoding: 'utf8',
  });
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /source: \$CORTICO_HOME/);
  assert.ok(r1.stdout.includes(state));

  // Custom stateDir declared inside CORTICO_HOME -> home/companion/config.json with UTF-8 BOM
  const customBase = await mkdtemp(join(tmpdir(), 'wse-home-cfg-'));
  t.after(() => rm(customBase, { recursive: true, force: true }));
  const customState = join(customBase, 'custom-state');
  const companionDir = join(customBase, 'home', 'companion');
  await mkdir(join(customState, 'preimage'), { recursive: true });
  await mkdir(companionDir, { recursive: true });
  await writeFile(
    join(companionDir, 'config.json'),
    '\uFEFF' + JSON.stringify({ worlds: { workspace: { stateDir: customState } } }),
    'utf8',
  );
  const r2 = spawnSync(process.execPath, [CLI, 'changed'], {
    cwd: tmpdir(),
    env: cleanEnv({ CORTICO_HOME: customBase }),
    encoding: 'utf8',
  });
  assert.equal(r2.status, 0, r2.stderr);
  assert.ok(r2.stdout.includes(customState));
  assert.match(r2.stdout, /source: config\.json \(/);
});

test('wse changed walks ancestor directories to find config.json worlds.workspace.stateDir', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'wse-anc-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const state = join(base, 'data', 'wse-state');
  const deep = join(base, 'a', 'b', 'c');
  await mkdir(join(state, 'preimage'), { recursive: true });
  await mkdir(deep, { recursive: true });
  await writeFile(
    join(base, 'config.json'),
    '\uFEFF' + JSON.stringify({ worlds: { workspace: { stateDir: './data/wse-state' } } }),
    'utf8',
  );
  const r = spawnSync(process.execPath, [CLI, 'changed'], { cwd: deep, env: cleanEnv(), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(state), `stdout=${r.stdout}`);
  assert.match(r.stdout, /source: config\.json \(/);
});

test('wse changed --config resolves configured stateDir even before preimage exists, and --state-dir overrides all', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'wse-cfg-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const configured = join(base, 'cfg-state');
  const explicit = join(base, 'explicit-state');
  const cfgPath = join(base, 'config.json');
  await mkdir(explicit, { recursive: true });
  await writeFile(cfgPath, JSON.stringify({ worlds: { workspace: { stateDir: configured } } }), 'utf8');

  const rCfg = spawnSync(process.execPath, [CLI, 'changed', '--config', cfgPath], {
    cwd: tmpdir(),
    env: cleanEnv(),
    encoding: 'utf8',
  });
  assert.equal(rCfg.status, 0, rCfg.stderr);
  assert.ok(rCfg.stdout.includes(configured));
  assert.match(rCfg.stdout, /source: --config \(/);

  const rOverride = spawnSync(
    process.execPath,
    [CLI, 'changed', '--config', cfgPath, '--state-dir', explicit],
    { cwd: tmpdir(), env: cleanEnv({ WSE_STATE_DIR: configured, CORTICO_HOME: base }), encoding: 'utf8' },
  );
  assert.equal(rOverride.status, 0, rOverride.stderr);
  assert.ok(rOverride.stdout.includes(explicit));
  assert.match(rOverride.stdout, /source: --state-dir/);

  // Missing stateDir in config fails cleanly
  const badCfg = join(base, 'bad.json');
  await writeFile(badCfg, JSON.stringify({ worlds: {} }), 'utf8');
  const rBad = spawnSync(process.execPath, [CLI, 'changed', '--config', badCfg], {
    cwd: tmpdir(),
    env: cleanEnv(),
    encoding: 'utf8',
  });
  assert.equal(rBad.status, 1);
  assert.match(rBad.stderr, /No worlds\.workspace\.stateDir configured/);
});

test('wse changed reports stateDir and source on stderr when entries exist without polluting stdout table', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'wse-nonempty-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const state = join(base, 'wse-state');
  await mkdir(join(state, 'preimage'), { recursive: true });
  await writeFile(
    join(state, 'preimage', 'journal.jsonl'),
    JSON.stringify({
      id: 'pre-test-1',
      ts: '2026-12-26T00:00:00.000Z',
      status: 'committed',
      op: 'write',
      existed: false,
      newHash: 'abc',
      newSize: 12,
      path: 'demo.txt',
    }) + '\n',
    'utf8',
  );
  const r = spawnSync(process.execPath, [CLI, 'changed'], { cwd: base, env: cleanEnv(), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /stateDir: .*wse-state \(source: cwd\/wse-state\)/);
  assert.match(r.stdout.trim(), /^2026-12-26T00:00:00\.000Z\s+pre-test-1\s+committed\s+write\s+new->12B\s+demo\.txt$/);
});

test('workspace_run spec and docs state host-exit lifecycle and independent daemon recommendation', async () => {
  const runSpec = getWorkspaceSpecs().find(s => s.name === 'workspace_run');
  assert.match(runSpec.description, /background jobs exit when the host instance stops/i);
  assert.match(runSpec.description, /systemd/i);
  assert.match(runSpec.description, /schtasks/i);

  const [describeRaw, envPrompt, readme, skill] = await Promise.all([
    readPkg('../describe.json'),
    readPkg('../ENV_PROMPT.md'),
    readPkg('../README.md'),
    readPkg('../skills/workspace/SKILL.md'),
  ]);
  const desc = JSON.parse(describeRaw);
  const descRun = desc.tools.find(t => t.name === 'workspace_run');
  assert.equal(descRun.description, runSpec.description);
  assert.match(envPrompt, /随主实例退出/);
  assert.match(readme, /随主实例退出而结束/);
  assert.match(readme, /schtasks/);
  assert.match(skill, /随主实例退出而结束/);
});

test('legacy v2.x allowSkills/allowSubagent status, core.persona ownership, and CHANGELOG gap note stay clean', async () => {
  assert.deepEqual(legacyConfigKeys({ cfg: { allowSkills: true } }), ['allowSkills']);
  assert.deepEqual(legacyConfigKeys({ cfg: { allowSubagent: true } }), []);

  const [configSrc, readme, changelog] = await Promise.all([
    readPkg('../src/config.mjs'),
    readPkg('../README.md'),
    readPkg('../CHANGELOG.md'),
  ]);
  assert.match(configSrc, /Detection-only legacy v2\.x keys/);
  assert.match(readme, /allowSkills/);
  assert.match(readme, /allowSubagent/);
  assert.match(readme, /core\.persona/);
  assert.match(changelog, /## 3\.2–3\.5\.1/);
  assert.equal(/\bW-\d{3}\b/.test(changelog), false, 'CHANGELOG must not leak internal task ids');
  assert.equal(/\bW-\d{3}\b/.test(readme), false, 'README must not leak internal task ids');
});
