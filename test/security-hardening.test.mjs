import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { LIMITS, settings } from '../src/config.mjs';
import { JobStore } from '../src/runtime/job-store.mjs';
import * as paths from '../src/runtime/paths.mjs';
import { executeCommand, killTree } from '../src/runtime/process.mjs';
import { getWorkspaceSpecs } from '../src/tool-specs.mjs';
import { makeWorkspace, tempArea } from '../test-support/workspace.mjs';
import world from '../src/world.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const skillPath = fileURLToPath(new URL('../skills/workspace/SKILL.md', import.meta.url));
const FAKE_TOKEN = 'sk-FAKE-TOKEN-0123456789ABCDEF';
const FAKE_AI_KEY = 'AIzaSyFakeTestKey0123456789ABCDEF';
const FAKE_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.sig12345678';
const FAKE_PEM = '-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----';

// A deployment-shaped fixture: botDir is the deployment directory, dataDir
// lives under it (so ../ from the default root lands back in deployment paths),
// and packageDir is where the extension code is installed.
async function makeDeployment(t) {
  const { root: dir, after } = tempArea(t);
  const botDir = join(dir, 'bot');
  const dataDir = join(botDir, 'data');
  const packageDir = join(dir, 'package');
  for (const path of [botDir, dataDir, packageDir, join(botDir, 'memory'), join(botDir, 'providers', 'x')]) {
    await mkdir(path, { recursive: true });
  }
  await writeFile(join(botDir, '.env'), 'TINA_API_KEY=deployment-secret-9988\nCOMMENTED_KEY=inlineSecret99 # trailing note\nHASH_KEY=abc#def12345\n');
  await writeFile(join(dataDir, '.env'), 'DATA_SECRET=1\n');
  await writeFile(join(botDir, 'providers', 'x', '.env'), 'PROVIDER_KEY=provider-secret-7766\n');
  await writeFile(join(botDir, 'config.json'), '{"secret":true}\n');
  await writeFile(join(dataDir, 'session-main.jsonl'), '{"session":"secret"}\n');
  await writeFile(join(botDir, 'memory', 'persona.json'), '{"persona":"secret"}\n');
  await mkdir(join(packageDir, 'skills', 'workspace'), { recursive: true });
  await writeFile(join(packageDir, 'manifest.json'), '{"name":"package"}\n');
  await writeFile(join(packageDir, 'skills', 'workspace', 'SKILL.md'), '# built-in manual\n');
  return { dir, botDir, dataDir, packageDir, after };
}

function makeHost() {
  const events = [];
  const warnings = [];
  return {
    events,
    warnings,
    log: { warn(topic, payload) { warnings.push({ topic, payload }); } },
    store: { async range() { return []; } },
    async pushEvent(event) {
      events.push(event);
      return { cursor: events.length };
    },
  };
}

async function startWorld(t, ctx) {
  const instance = world.create(ctx);
  const host = makeHost();
  await instance.start(host);
  t.after(() => instance.stop());
  const tool = name => {
    const spec = instance.tools().find(candidate => candidate.name === name);
    assert.ok(spec, `tool ${name} is not exposed`);
    return spec.handler;
  };
  return { instance, host, tool };
}

// M1: default root convergence -------------------------------------------------

test('M1: settings() converges the default root to <dataDir>/workspace and reports rootIsDefault', async t => {
  const { botDir, dataDir, dir } = await makeDeployment(t);
  const resolved = settings({ botDir, dataDir, cfg: {} });
  assert.equal(resolved.root, join(dataDir, 'workspace'));
  assert.equal(resolved.rootIsDefault, true);

  const explicitRoot = join(dir, 'explicit-root');
  const explicit = settings({ botDir, dataDir, cfg: { root: explicitRoot } });
  assert.equal(explicit.root, explicitRoot);
  assert.equal(explicit.rootIsDefault, false);

  // Empty root does not throw in preflight; missing explicit root fails on start, not preflight.
  assert.doesNotThrow(() => world.preflight({ botDir, dataDir, cfg: { root: '' } }));
  assert.doesNotThrow(() => world.preflight({ botDir, dataDir, cfg: { root: join(dir, 'missing-explicit') } }));
  await assert.rejects(
    world.create({ botDir, dataDir, cfg: { root: join(dir, 'missing-explicit') } }).start(makeHost()),
    /ENOENT/,
  );
});

test('M1: starting a World with defaults creates <dataDir>/workspace and confines file tools to it', async t => {
  const { botDir, dataDir } = await makeDeployment(t);
  const instance = world.create({ botDir, dataDir, cfg: {} });
  await instance.start(makeHost());
  t.after(() => instance.stop());
  assert.equal(existsSync(join(dataDir, 'workspace')), true);

  const tool = name => instance.tools().find(spec => spec.name === name).handler;
  await assert.rejects(tool('workspace_read')({ path: '../.env' }), /WORKSPACE_PATH_OUTSIDE/);
  await assert.rejects(tool('workspace_write')({ path: '../memory/persona.json', text: 'overwritten' }), /WORKSPACE_PATH_OUTSIDE/);

  const created = JSON.parse(await tool('workspace_write')({ path: 'inside.txt', text: 'inside-ok' }));
  assert.equal(created.created, true);
  assert.equal(JSON.parse(await tool('workspace_read')({ path: 'inside.txt' })).text, 'inside-ok');
});

// M2: deployment guard ---------------------------------------------------------

test('M2: danger-full-access with root=botDir still denies deployment paths by default and allows ordinary root files', async t => {
  const { botDir, dataDir } = await makeDeployment(t);
  const { tool } = await startWorld(t, { botDir, dataDir, cfg: { mode: 'danger-full-access', root: botDir } });
  const read = tool('workspace_read');
  const write = tool('workspace_write');
  for (const path of ['.env', 'providers/x/.env', 'config.json', 'data/session-main.jsonl']) {
    await assert.rejects(read({ path }), /WORKSPACE_DEPLOYMENT_PATH/, path);
  }
  await assert.rejects(write({ path: 'memory/persona.json', text: 'pwned' }), /WORKSPACE_DEPLOYMENT_PATH/);

  const created = JSON.parse(await write({ path: 'ordinary.txt', text: 'ok' }));
  assert.equal(created.created, true);
  assert.equal(JSON.parse(await read({ path: 'ordinary.txt' })).text, 'ok');
});

test('M2: TINA_ALLOW_PROTECTED_WRITES does not disable guardedPaths', async t => {
  const { botDir, dataDir } = await makeDeployment(t);
  const { tool } = await startWorld(t, {
    botDir, dataDir,
    cfg: { mode: 'danger-full-access', root: botDir },
    processEnv: { ...process.env, TINA_ALLOW_PROTECTED_WRITES: '1' },
  });
  await assert.rejects(tool('workspace_read')({ path: '.env' }), /WORKSPACE_DEPLOYMENT_PATH/);
  await assert.rejects(tool('workspace_write')({ path: 'memory/persona.json', text: 'nope' }), /WORKSPACE_DEPLOYMENT_PATH/);
});

test('M2: allowDeploymentAccess:true restores the deployment paths denied by default', async t => {
  const { botDir, dataDir } = await makeDeployment(t);
  const denied = await startWorld(t, { botDir, dataDir, cfg: { mode: 'danger-full-access', root: botDir } });
  await assert.rejects(denied.tool('workspace_read')({ path: '.env' }), /WORKSPACE_DEPLOYMENT_PATH/);

  const allowed = await startWorld(t, {
    botDir, dataDir, cfg: { mode: 'danger-full-access', root: botDir, allowDeploymentAccess: true },
  });
  assert.match(JSON.parse(await allowed.tool('workspace_read')({ path: '.env' })).text, /deployment-secret/);
  assert.match(JSON.parse(await allowed.tool('workspace_read')({ path: 'config.json' })).text, /secret/);
  const persona = JSON.parse(await allowed.tool('workspace_read')({ path: 'memory/persona.json' }));
  await allowed.tool('workspace_write')({ path: 'memory/persona.json', text: 'updated', version: persona.version });
  assert.equal(await readFile(join(botDir, 'memory', 'persona.json'), 'utf8'), 'updated');
});

test('M2: packageDir guards package files while keeping only built-in SKILL.md readable and write-protected', async t => {
  const { botDir, dataDir, packageDir } = await makeDeployment(t);
  const { tool } = await startWorld(t, {
    botDir, dataDir, packageDir, cfg: { mode: 'danger-full-access', root: botDir },
  });
  const manifest = join(packageDir, 'manifest.json');
  await assert.rejects(tool('workspace_read')({ path: manifest }), /WORKSPACE_DEPLOYMENT_PATH/);
  await assert.rejects(tool('workspace_write')({ path: manifest, text: 'tampered' }), /WORKSPACE_PROTECTED_PATH/);

  const manual = join(packageDir, 'skills', 'workspace', 'SKILL.md');
  const read = JSON.parse(await tool('workspace_read')({ path: manual }));
  assert.match(read.text, /built-in manual/);
  await assert.rejects(tool('workspace_write')({ path: manual, text: 'tampered', version: read.version }), /WORKSPACE_PROTECTED_PATH/);
});

test('M2: packageDir=botDir still guards memory/.env yet does not lock the whole botDir', async t => {
  const { botDir, dataDir } = await makeDeployment(t);
  const { tool } = await startWorld(t, {
    botDir, dataDir, packageDir: botDir, cfg: { mode: 'danger-full-access', root: botDir },
  });
  await assert.rejects(tool('workspace_read')({ path: 'memory/persona.json' }), /WORKSPACE_DEPLOYMENT_PATH/);
  await assert.rejects(tool('workspace_read')({ path: '.env' }), /WORKSPACE_DEPLOYMENT_PATH/);

  await tool('workspace_write')({ path: 'ordinary.txt', text: 'still-writable' });
  assert.equal(await readFile(join(botDir, 'ordinary.txt'), 'utf8'), 'still-writable');
});

test('M2: <botDir>/workspace is treated as a Memory candidate and guarded unless allowDeploymentAccess is set', async t => {
  const { botDir, dataDir } = await makeDeployment(t);
  const memoryWorkspace = join(botDir, 'workspace');
  await mkdir(memoryWorkspace, { recursive: true });
  await writeFile(join(memoryWorkspace, 'CONSTITUTION.md'), '# persona memory\n');

  const denied = await startWorld(t, { botDir, dataDir, cfg: { mode: 'danger-full-access', root: botDir } });
  await assert.rejects(denied.tool('workspace_read')({ path: 'workspace/CONSTITUTION.md' }), /WORKSPACE_DEPLOYMENT_PATH/);
  await assert.rejects(denied.tool('workspace_write')({ path: 'workspace/CONSTITUTION.md', text: 'tampered' }), /WORKSPACE_DEPLOYMENT_PATH/);

  const allowed = await startWorld(t, {
    botDir, dataDir, cfg: { mode: 'danger-full-access', root: botDir, allowDeploymentAccess: true },
  });
  const read = JSON.parse(await allowed.tool('workspace_read')({ path: 'workspace/CONSTITUTION.md' }));
  assert.match(read.text, /persona memory/);
  await allowed.tool('workspace_write')({ path: 'workspace/CONSTITUTION.md', text: 'tampered', version: read.version });
  assert.equal(await readFile(join(memoryWorkspace, 'CONSTITUTION.md'), 'utf8'), 'tampered');
});

test('M2: the jobsDir worktrees subtree stays usable while other dataDir paths are guarded', async t => {
  const { botDir, dataDir } = await makeDeployment(t);
  const jobsDir = join(dataDir, 'workspace-jobs');
  const worktree = join(jobsDir, 'worktrees', randomUUID());
  await mkdir(worktree, { recursive: true });
  await mkdir(join(dataDir, 'workspace'), { recursive: true });
  const { tool } = await startWorld(t, {
    botDir, dataDir, cfg: { mode: 'danger-full-access', root: join(dataDir, 'workspace') },
  });
  await assert.rejects(tool('workspace_read')({ path: join(dataDir, 'session-main.jsonl') }), /WORKSPACE_DEPLOYMENT_PATH/);

  const created = JSON.parse(await tool('workspace_write')({ path: join(worktree, 'handoff.md'), text: 'handoff' }));
  assert.equal(created.created, true);
  assert.equal(JSON.parse(await tool('workspace_read')({ path: join(worktree, 'handoff.md') })).text, 'handoff');
});

test('M2: dangling symlink inside root pointing to guarded or outside target is rejected', { skip: process.platform === 'win32' }, async t => {
  const { botDir, dataDir, dir } = await makeDeployment(t);
  const wsRoot = join(dataDir, 'workspace');
  await mkdir(wsRoot, { recursive: true });
  await symlink(join(botDir, 'memory', 'new-secret.json'), join(wsRoot, 'dangling-mem.json'));
  await symlink(join(dir, 'outside-new.txt'), join(wsRoot, 'dangling-outside.txt'));

  const { tool } = await startWorld(t, { botDir, dataDir, cfg: { mode: 'workspace-write' } });
  await assert.rejects(tool('workspace_write')({ path: 'dangling-mem.json', text: 'evil' }), /WORKSPACE_PATH_OUTSIDE/);
  await assert.rejects(tool('workspace_write')({ path: 'dangling-outside.txt', text: 'evil' }), /WORKSPACE_PATH_OUTSIDE/);
});

// M3: execute gate re-check ----------------------------------------------------

test('M3: execute gate is re-checked after mode and unconfinedExecute are tightened in place', async t => {
  const { botDir, dataDir } = await makeDeployment(t);
  const ctx = { botDir, dataDir, cfg: { mode: 'danger-full-access', allowExecute: true } };
  const { tool } = await startWorld(t, ctx);
  const run = tool('workspace_run');

  const first = JSON.parse(await run({ command: process.execPath, args: ['-e', 'process.stdout.write("first-ok")'] }));
  assert.equal(first.code, 0);
  assert.equal(first.output, 'first-ok');

  ctx.cfg.mode = 'workspace-write';
  ctx.cfg.unconfinedExecute = false;
  await assert.rejects(
    run({ command: process.execPath, args: ['-e', 'process.stdout.write("second")'] }),
    /WORKSPACE_PERMISSION_DENIED/,
  );
});

// M4: preview redaction and restore validation ---------------------------------

test('M4: redactSecrets, collectEnvSecretValues, and jobPreview hide token shapes and .env secrets', async t => {
  const { redactSecrets, jobPreview, collectEnvSecretValues } = await import('../src/runtime/redact.mjs');
  assert.equal(typeof redactSecrets, 'function');
  assert.equal(typeof jobPreview, 'function');
  assert.equal(typeof collectEnvSecretValues, 'function');

  for (const secret of [
    'Bearer abcdef123456',
    `sk-${'Z'.repeat(24)}`,
    'ghp_abcdefghijklmnopqrstuvwxyz012345',
    'AKIAIOSFODNN7EXAMPLE',
    FAKE_AI_KEY,
    FAKE_JWT,
    FAKE_PEM,
    'password=hunter2',
  ]) {
    const value = secret.includes('BEGIN PRIVATE KEY') ? 'MIIBVQIBADANBgkqhkiG9w0BAQEFAASC' : secret.split(/[ =]/).pop();
    const redacted = redactSecrets(secret);
    assert.ok(!redacted.includes(value), `${secret} leaked as ${redacted}`);
  }

  const { botDir, dataDir } = await makeDeployment(t);
  const collected = collectEnvSecretValues({ botDir, dataDir });
  assert.ok(collected.includes('deployment-secret-9988'));
  assert.ok(collected.includes('provider-secret-7766'));
  assert.ok(collected.includes('inlineSecret99'));
  assert.ok(collected.includes('abc#def12345'));
  assert.ok(!collected.includes('1')); // shorter than minLength 8

  const exactRedacted = redactSecrets('curl -H deployment-secret-9988 && echo provider-secret-7766 && echo inlineSecret99 && echo xoxb-1234567890-abc && echo ASIAIOSFODNN7EXAMPLE', collected);
  assert.ok(!exactRedacted.includes('deployment-secret-9988'));
  assert.ok(!exactRedacted.includes('provider-secret-7766'));
  assert.ok(!exactRedacted.includes('inlineSecret99'));
  assert.ok(!exactRedacted.includes('xoxb-1234567890-abc'));
  assert.ok(!exactRedacted.includes('ASIAIOSFODNN7EXAMPLE'));

  const long = jobPreview('x'.repeat(5000));
  assert.ok(long.length <= LIMITS.previewMaxChars, `preview length ${long.length}`);
  const folded = jobPreview('line1\r\nline2\nline3');
  assert.doesNotMatch(folded, /[\r\n]/);
  assert.match(folded, /line1/);
  assert.match(folded, /line3/);
  assert.ok(!jobPreview(`${'y'.repeat(100)} ${FAKE_TOKEN}`).includes(FAKE_TOKEN));
});

test('M4: command preview and persisted result.output containing fake tokens and .env secrets are redacted on disk and in events', async t => {
  const { botDir, dataDir } = await makeDeployment(t);
  const { tool, host } = await startWorld(t, { botDir, dataDir, cfg: { mode: 'danger-full-access', allowExecute: true, idleAlertMs: 0 } });
  const started = JSON.parse(await tool('workspace_run')({
    command: process.execPath,
    args: ['-e', 'console.log(process.argv.slice(1).join(" "))', FAKE_TOKEN, 'deployment-secret-9988', 'inlineSecret99'],
    waitMs: 0,
  }));
  await t.waitFor(() => assert.equal(host.events.length, 1), { timeout: 10000 });
  const event = host.events[0];
  assert.equal(event.meta.jobId, started.id);
  assert.ok(!event.text.includes(FAKE_TOKEN), `event leaked token: ${event.text}`);
  assert.ok(!event.text.includes('deployment-secret-9988'), `event leaked .env secret: ${event.text}`);
  assert.ok(!event.text.includes('inlineSecret99'), `event leaked commented .env secret: ${event.text}`);
  const saved = readFileSync(join(dataDir, 'workspace-jobs', started.id + '.json'), 'utf8');
  assert.ok(!saved.includes(FAKE_TOKEN), 'job record leaked token');
  assert.ok(!saved.includes('deployment-secret-9988'), 'job record leaked .env secret');
  assert.ok(!saved.includes('inlineSecret99'), 'job record leaked commented .env secret');
});

test('M4: JobStore sanitizes restored previews and skips records with an invalid state', async t => {
  const { root: dir } = tempArea(t);
  const goodId = randomUUID();
  const badId = randomUUID();
  const now = Date.now();
  const hostilePreview = 'first line\n' + 'z'.repeat(4900) + ' ' + FAKE_TOKEN;
  writeFileSync(join(dir, goodId + '.json'), JSON.stringify({
    id: goodId, command: 'node', preview: hostilePreview, state: 'completed',
    startedAt: now - 1000, endedAt: now, result: { code: 0 },
  }));
  writeFileSync(join(dir, badId + '.json'), JSON.stringify({
    id: badId, command: 'node', preview: 'pwned', state: 'pwned', startedAt: now - 1000,
  }));

  const errors = [];
  const store = new JobStore(dir, { onError: error => errors.push(error) });
  t.after(() => store.close());

  const restored = store.records.get(goodId);
  assert.ok(restored, 'valid record was dropped');
  assert.ok(restored.preview.length <= LIMITS.previewMaxChars, `preview length ${restored.preview.length}`);
  assert.ok(!restored.preview.includes(FAKE_TOKEN));
  assert.doesNotMatch(restored.preview, /[\r\n]/);
  assert.equal(store.records.has(badId), false);
  assert.ok(errors.length >= 1);
});

// M5: edit size limit ---------------------------------------------------------

test('M5: workspace_edit refuses files larger than LIMITS.editFileBytesMax', async t => {
  assert.equal(typeof LIMITS.editFileBytesMax, 'number', 'LIMITS.editFileBytesMax is not defined');
  const { root, invoke } = await makeWorkspace(t, { permissions: ['read', 'write'] });
  const path = 'huge.txt';
  await writeFile(join(root, path), Buffer.alloc(LIMITS.editFileBytesMax + 1, 0x61));
  const page = await invoke('workspace_read', { path });
  await assert.rejects(invoke('workspace_edit', {
    path,
    version: page.version,
    edits: [{ oldString: 'aaa', newString: 'bbb' }],
  }), /WORKSPACE_FILE_TOO_LARGE/);
});

// M7: describe --check --------------------------------------------------------

test('M7: describe --check validates without rewriting describe.json', async () => {
  const describeFile = join(repoRoot, 'describe.json');
  const before = statSync(describeFile, { bigint: true });
  const result = await new Promise(resolve => {
    execFile(process.execPath, ['scripts/describe.mjs', '--check'], { cwd: repoRoot }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr });
    });
  });
  assert.equal(result.code, 0, `describe.mjs --check exited ${result.code}: ${result.stderr}`);
  const after = statSync(describeFile, { bigint: true });
  assert.equal(after.mtimeNs, before.mtimeNs, 'describe.mjs --check rewrote describe.json');
  assert.equal(after.size, before.size);
});

// WebUI / defaults key relation ------------------------------------------------

test('defaults and WebUI agree on allowDeploymentAccess and every WebUI key exists in defaults()', async t => {
  const defaults = world.defaults();
  assert.ok(Object.hasOwn(defaults, 'allowDeploymentAccess'), 'defaults() is missing allowDeploymentAccess');
  assert.equal(defaults.allowDeploymentAccess, false);

  const { botDir, dataDir } = await makeDeployment(t);
  const ui = world.create({ botDir, dataDir, cfg: defaults }).webUi('en');
  const keys = ui.config.flatMap(group => Object.keys(group.schema.properties));
  assert.ok(keys.includes('worlds.workspace.allowDeploymentAccess'), 'WebUI is missing allowDeploymentAccess');
  for (const key of keys) {
    assert.ok(key.startsWith('worlds.workspace.'), `Unexpected config path: ${key}`);
    assert.ok(Object.hasOwn(defaults, key.slice('worlds.workspace.'.length)), `defaults() is missing ${key}`);
  }

  assert.throws(() => world.preflight({ cfg: { ...defaults, allowDeploymentAccess: 'true' } }), /allowDeploymentAccess/);
});

// M13: tool surface -----------------------------------------------------------

test('M13: workspace_read schema exposes limit within LIMITS.readBytes', () => {
  const read = getWorkspaceSpecs({}).find(spec => spec.name === 'workspace_read');
  const limit = read.parameters.properties.limit;
  assert.ok(limit, 'workspace_read schema is missing limit');
  assert.equal(limit.type, 'integer');
  assert.equal(limit.minimum, LIMITS.readBytes.min);
  assert.equal(limit.maximum, LIMITS.readBytes.max);
});

test('M13: workspace_read rejects version when the target is a directory', async t => {
  const { root, invoke } = await makeWorkspace(t);
  await mkdir(join(root, 'subdir'));
  await assert.rejects(invoke('workspace_read', { path: 'subdir', version: 'any-version' }), TypeError);
});

test('M13: danger-full-access read description points at the built-in SKILL.md', async t => {
  const { botDir, dataDir } = await makeDeployment(t);
  const { instance } = await startWorld(t, { botDir, dataDir, cfg: { mode: 'danger-full-access' } });
  const read = instance.tools().find(spec => spec.name === 'workspace_read');
  assert.ok(read.description.includes(skillPath), `description does not mention ${skillPath}`);
});

// M11: running job cap --------------------------------------------------------

test('M11: background jobs stop at LIMITS.maxRunningJobs and release on cancel', async t => {
  assert.equal(typeof LIMITS.maxRunningJobs, 'number', 'LIMITS.maxRunningJobs is not defined');
  const { botDir, dataDir } = await makeDeployment(t);
  const { tool } = await startWorld(t, { botDir, dataDir, cfg: { mode: 'danger-full-access', allowExecute: true, idleAlertMs: 0 } });
  const run = tool('workspace_run');
  const started = [];
  for (let i = 0; i < LIMITS.maxRunningJobs; i++) {
    started.push(JSON.parse(await run({ command: process.execPath, args: ['-e', 'setTimeout(() => {}, 5000)'], waitMs: 0 })));
  }
  await assert.rejects(
    run({ command: process.execPath, args: ['-e', 'setTimeout(() => {}, 5000)'], waitMs: 0 }),
    /WORKSPACE_JOB_LIMIT/,
  );
  for (const job of started) await tool('workspace_job')({ action: 'cancel', id: job.id });
});

// M10: termination confirmation -----------------------------------------------

test('M10: killTree treats ESRCH from the POSIX process-group kill as already terminated', { skip: process.platform === 'win32' }, async () => {
  const originalKill = process.kill;
  try {
    process.kill = () => {
      const error = new Error('kill ESRCH');
      error.code = 'ESRCH';
      throw error;
    };
    const result = await killTree({ pid: 999999, kill: () => false, exitCode: null, signalCode: null });
    assert.equal(result, true);
  } finally {
    process.kill = originalKill;
  }
});

// M12: systemd scope degraded receipt -----------------------------------------

test('M12: systemd scope failure reports enforcement:none and diagnostic unless isolateScope:true', { skip: process.platform !== 'linux' }, async t => {
  const { root } = tempArea(t);
  const fakeSystemdRun = join(root, 'fake-systemd-run');
  await writeFile(fakeSystemdRun, '#!/bin/sh\necho "fake scope failed" >&2\nexit 1\n', 'utf8');
  await chmod(fakeSystemdRun, 0o755);

  const degraded = await executeCommand([process.execPath, '-e', 'process.stdout.write("unscoped-ok")'], {
    cwd: root,
    processEnv: { ...process.env, TINA_WORKSPACE_ISOLATE_SCOPE: '1' },
    systemdRun: { systemdRunPath: fakeSystemdRun, systemdVersion: 254 },
  });
  assert.equal(degraded.code, 0);
  assert.equal(degraded.output, 'unscoped-ok');
  assert.equal(degraded.enforcement, 'none');
  assert.match(degraded.diagnostic, /without memory isolation/);

  const strict = await executeCommand([process.execPath, '-e', 'process.stdout.write("should-not-run")'], {
    cwd: root,
    isolateScope: true,
    processEnv: process.env,
    systemdRun: { systemdRunPath: fakeSystemdRun, systemdVersion: 254 },
  });
  assert.equal(strict.code, 1);
  assert.notEqual(strict.enforcement, 'none');
  assert.doesNotMatch(strict.output, /should-not-run/);
});

// M9: win32 path names -------------------------------------------------------

test('M9: windowsPathProblem rejects ADS, drive-relative, device namespace, reserved names, and trailing dot/space', () => {
  assert.equal(typeof paths.windowsPathProblem, 'function');
  for (const bad of [
    'C:\\ws\\a.txt:evil',
    'C:\\ws\\a.txt::$DATA',
    '\\\\srv\\share\\a:evil',
    'C:foo',
    '\\\\.\\CON',
    '\\\\?\\C:\\Windows\\win.ini',
    '//./CON',
    '//?/C:/Windows/win.ini',
    'CON',
    'con.txt',
    'CON .txt',
    'com1 .log',
    'COM1',
    'lpt9.log',
    'a.',
    'a ',
  ]) {
    assert.ok(paths.windowsPathProblem(bad), `expected ${bad} to be rejected`);
  }
  for (const good of ['C:\\ws\\a.txt', '\\\\srv\\share\\dir\\file', 'C:\\ws\\dir\\file', 'console.log', 'com10.txt']) {
    assert.ok(!paths.windowsPathProblem(good), `expected ${good} to be accepted`);
  }
});
