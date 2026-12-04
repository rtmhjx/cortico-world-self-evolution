import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { getWorkspaceSpecs } from '../src/tool-specs.mjs';
import world from '../src/world.mjs';

async function makeCtx(t, cfg = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-world-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const botDir = join(dir, 'bot');
  const dataDir = join(dir, 'data');
  await mkdir(botDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  return { dir, botDir, dataDir, cfg };
}

function makeHost() {
  const warnings = [];
  const events = [];
  return {
    warnings,
    events,
    log: {
      warn(topic, payload) { warnings.push({ topic, payload }); },
    },
    store: {
      async range() { return []; },
    },
    async pushEvent(event) {
      events.push(event);
      return { cursor: events.length };
    },
  };
}

test('T-world-1: danger-full-access respects permissions subset (e.g. read-only or write-only)', async t => {
  const ctxRead = await makeCtx(t, { permissions: ['read'] });
  const instanceRead = world.create(ctxRead);
  assert.deepEqual(instanceRead.tools().map(tool => tool.name), ['workspace_read']);

  const ctxWrite = await makeCtx(t, { permissions: ['write'] });
  const instanceWrite = world.create(ctxWrite);
  assert.deepEqual(instanceWrite.tools().map(tool => tool.name), ['workspace_write', 'workspace_edit']);
});

test('T-world-2: legacy network permission, search:true, and download:{enabled:true} pass preflight and warn on start', async t => {
  const ctx = await makeCtx(t, {
    permissions: ['read', 'write', 'network'],
    search: true,
    download: { enabled: true, allowedOrigins: ['https://example.com'], allowedAddresses: ['93.184.216.34'] },
  });
  assert.doesNotThrow(() => world.preflight(ctx));

  const instance = world.create(ctx);
  const host = makeHost();
  await instance.start(host);
  t.after(() => instance.stop());

  assert.equal(host.warnings.length, 1);
  assert.equal(host.warnings[0].topic, 'workspace.config');
  assert.deepEqual(host.warnings[0].payload.deprecated, ['search', 'download', 'permissions.network']);
  assert.deepEqual(instance.tools().map(tool => tool.name), ['workspace_read', 'workspace_write', 'workspace_edit']);
});

test('T-world-3: workspace-write with execute requires explicit unconfinedExecute:true and delivers job events with code & preview', async t => {
  const ctxBlocked = await makeCtx(t, { mode: 'workspace-write' });
  assert.throws(() => world.preflight(ctxBlocked), /unconfinedExecute/);

  const ctxAllowed = await makeCtx(t, { mode: 'workspace-write', unconfinedExecute: true });
  assert.doesNotThrow(() => world.preflight(ctxAllowed));

  const instance = world.create(ctxAllowed);
  const host = makeHost();
  await instance.start(host);
  t.after(() => instance.stop());

  const runTool = instance.tools().find(tool => tool.name === 'workspace_run');
  const started = JSON.parse(await runTool.handler({
    command: process.execPath,
    args: ['-e', 'process.exit(2)'],
    waitMs: 0,
  }));

  for (let i = 0; i < 200 && !host.events.length; i++) await sleep(10);
  assert.equal(host.events.length, 1);
  assert.match(host.events[0].text, new RegExp(`Workspace job ${started.id} failed \\(code 2\\):`));
  assert.match(host.events[0].text, /process\.exit\(2\)/);
});

test('T-world-4: workspace-write with read/write omits execute tools and blocks outside paths', async t => {
  const ctx = await makeCtx(t, { mode: 'workspace-write', permissions: ['read', 'write'] });
  const instance = world.create(ctx);
  assert.deepEqual(instance.tools().map(tool => tool.name), ['workspace_read', 'workspace_write', 'workspace_edit']);

  const host = makeHost();
  await instance.start(host);
  t.after(() => instance.stop());

  const writeTool = instance.tools().find(tool => tool.name === 'workspace_write');
  await assert.rejects(
    writeTool.handler({ path: join(ctx.dir, 'outside.txt'), text: 'nope' }),
    /WORKSPACE_PATH_OUTSIDE/,
  );

  const ok = JSON.parse(await writeTool.handler({ path: 'inside.txt', text: 'ok' }));
  assert.equal(ok.created, true);
});

test('T-world-5: start -> stop -> start works repeatedly and stale handlers throw WORKSPACE_UNAVAILABLE', async t => {
  const ctx = await makeCtx(t, { permissions: ['read', 'write'] });
  const instance = world.create(ctx);
  const preCaptured = instance.tools();
  const host1 = makeHost();
  const host2 = makeHost();

  await assert.rejects(preCaptured[0].handler({ path: '.' }), /WORKSPACE_UNAVAILABLE/);

  await instance.start(host1);
  const lease1Tools = instance.tools();
  assert.equal(JSON.parse(await lease1Tools[0].handler({ path: '.' })).type, 'directory');
  assert.equal(JSON.parse(await preCaptured[0].handler({ path: '.' })).type, 'directory');

  await instance.stop();
  await assert.rejects(lease1Tools[0].handler({ path: '.' }), /WORKSPACE_UNAVAILABLE/);
  await assert.rejects(preCaptured[0].handler({ path: '.' }), /WORKSPACE_UNAVAILABLE/);

  // Restart with same host, then stop and restart with new host
  await instance.start(host1);
  const lease2Tools = instance.tools();
  assert.equal(JSON.parse(await lease2Tools[0].handler({ path: '.' })).type, 'directory');
  await assert.rejects(lease1Tools[0].handler({ path: '.' }), /WORKSPACE_UNAVAILABLE/);

  await instance.stop();
  await instance.start(host2);
  t.after(() => instance.stop());
  const lease3Tools = instance.tools();
  assert.equal(JSON.parse(await lease3Tools[0].handler({ path: '.' })).type, 'directory');
  await assert.rejects(lease2Tools[0].handler({ path: '.' }), /WORKSPACE_UNAVAILABLE/);
});

test('T-world-6: world.describe.tools matches getWorkspaceSpecs() tool names', () => {
  assert.deepEqual(
    world.describe.tools.map(tool => tool.name),
    getWorkspaceSpecs().map(spec => spec.name),
  );
});
