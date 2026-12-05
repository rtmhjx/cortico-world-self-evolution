import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tempArea } from '../test-support/workspace.mjs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getWorkspaceSpecs } from '../src/tool-specs.mjs';
import world from '../src/world.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

async function makeCtx(t, cfg = {}) {
  const { root: dir, after } = tempArea(t);
  const botDir = join(dir, 'bot');
  const dataDir = join(dir, 'data');
  await mkdir(botDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  return { dir, botDir, dataDir, cfg, after };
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
  ctx.after(() => instance.stop());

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
  ctxAllowed.after(() => instance.stop());

  const runTool = instance.tools().find(tool => tool.name === 'workspace_run');
  const started = JSON.parse(await runTool.handler({
    command: process.execPath,
    args: ['-e', 'process.exit(2)'],
    waitMs: 0,
  }));

  await t.waitFor(() => assert.equal(host.events.length, 1), { timeout: 10000 });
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
  ctx.after(() => instance.stop());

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
  ctx.after(() => instance.stop());
  const lease3Tools = instance.tools();
  assert.equal(JSON.parse(await lease3Tools[0].handler({ path: '.' })).type, 'directory');
  await assert.rejects(lease2Tools[0].handler({ path: '.' }), /WORKSPACE_UNAVAILABLE/);
});

test('T-world-6: world.describe and describe.json match default tools() and ENV_PROMPT.md without drift', async t => {
  const ctx = await makeCtx(t, world.defaults());
  const instance = world.create(ctx);
  const liveTools = instance.tools().map(({ name, description, parameters, tags }) => ({
    name,
    description,
    parameters,
    tags,
  }));
  const declaredTools = world.describe.tools.map(({ name, description, parameters, tags, summary }) => {
    assert.equal(typeof summary?.zh, 'string');
    assert.equal(typeof summary?.en, 'string');
    assert.ok(summary.zh.length > 0 && summary.en.length > 0);
    return { name, description, parameters, tags };
  });
  assert.deepEqual(liveTools, declaredTools.filter(tool => tool.name !== 'workspace_subagent'));
  assert.deepEqual(liveTools.map(tool => tool.name), getWorkspaceSpecs().map(spec => spec.name));
  ctx.cfg.allowSubagent = true;
  assert.deepEqual(instance.tools().map(({ name, description, parameters, tags }) => ({
    name, description, parameters, tags,
  })), declaredTools);

  const describeFile = JSON.parse(await readFile(join(repoRoot, 'describe.json'), 'utf8'));
  assert.deepEqual(describeFile.tools, JSON.parse(JSON.stringify(world.describe.tools)));
  assert.deepEqual(describeFile.events, JSON.parse(JSON.stringify(world.describe.events)));
  const envTemplate = await readFile(join(repoRoot, 'ENV_PROMPT.md'), 'utf8');
  assert.equal(describeFile.prompts?.length, 1);
  assert.equal(describeFile.prompts[0].key, 'worlds.workspace.envPrompt');
  assert.equal(describeFile.prompts[0].role, 'envPrompt');
  assert.equal(describeFile.prompts[0].content, envTemplate);
});

test('T-world-7: declarative webUi() exposes lamps, badges, config groups matching defaults(), and aligned promptDocs vars', async t => {
  const defaults = world.defaults();
  assert.equal(defaults.enabled, false);
  const ctx = await makeCtx(t, { ...defaults });
  const instance = world.create(ctx);

  const zhUi = instance.webUi('zh');
  const enUi = instance.webUi('en');
  assert.equal(zhUi.label, '自我进化');
  assert.equal(enUi.label, 'Self Evolution');
  assert.equal(zhUi.lamps[0].state, 'offline');
  assert.equal(enUi.lamps[0].state, 'offline');
  assert.deepEqual(
    zhUi.config.map(g => g.id),
    enUi.config.map(g => g.id),
  );
  for (const group of zhUi.config) {
    assert.equal(group.owner, 'world:workspace');
    for (const key of Object.keys(group.schema.properties)) {
      assert.ok(key.startsWith('worlds.workspace.'), `Unexpected config path: ${key}`);
      const shortKey = key.slice('worlds.workspace.'.length);
      assert.ok(Object.hasOwn(defaults, shortKey), `Missing defaults() entry for ${key}`);
    }
  }

  const envTemplate = await readFile(join(repoRoot, 'ENV_PROMPT.md'), 'utf8');
  const templatePlaceholders = [...new Set([...envTemplate.matchAll(/\{\{\s*([\w.]+)\s*(?:\|[^}]*)?\}\}/g)].map(m => m[1]))];
  const doc = zhUi.promptDocs[0];
  assert.equal(doc.role, 'envPrompt');
  assert.deepEqual(doc.vars.map(v => v.name), templatePlaceholders);

  const host = makeHost();
  await instance.start(host);
  assert.equal(instance.webUi('zh').lamps[0].state, 'online');
  await instance.stop();
  assert.equal(instance.webUi('zh').lamps[0].state, 'offline');

  // Invalid draft config keeps create() and webUi() alive with error lamp, while preflight() & start() reject
  const badCtx = await makeCtx(t, { mode: 'workspace-write', allowExecute: true, unconfinedExecute: false });
  const badInstance = world.create(badCtx);
  assert.equal(badInstance.webUi('zh').lamps[0].state, 'error');
  assert.deepEqual(badInstance.tools(), []);
  assert.equal(badInstance.envPromptVars(), null);
  assert.throws(() => world.preflight(badCtx), /unconfinedExecute/);
  await assert.rejects(() => badInstance.start(makeHost()), /unconfinedExecute/);
});

test('T-world-8: live pre-activation ctx.cfg toggles update tools() and envPromptVars() accurately', async t => {
  const ctx = await makeCtx(t, world.defaults());
  const instance = world.create(ctx);
  assert.equal(instance.tools().length, 5);
  const fullVars = instance.envPromptVars();
  assert.match(fullVars['workspace.skillNote'], /SKILL\.md/);
  assert.match(fullVars['workspace.tools'], /`script` 直接运行/);
  assert.match(fullVars['workspace.tools'], /`command` \+ `args`/);

  // Mutate shared ctx.cfg in-place (simulating WebUI config save before activation)
  ctx.cfg.mode = 'workspace-write';
  ctx.cfg.allowExecute = false;
  assert.deepEqual(
    instance.tools().map(tool => tool.name),
    ['workspace_read', 'workspace_write', 'workspace_edit'],
  );
  const restrictedVars = instance.envPromptVars();
  assert.equal(restrictedVars['workspace.mode'], 'workspace-write');
  assert.equal(restrictedVars['workspace.skillNote'], '');
  assert.doesNotMatch(restrictedVars['workspace.tools'], /workspace_run/);

  ctx.cfg.allowRead = false;
  ctx.cfg.allowWrite = false;
  assert.deepEqual(instance.tools(), []);
  assert.equal(instance.envPromptVars(), null);
});

test('a restarted World uses the host receipt to deduplicate an already delivered event', async t => {
  const ctx = await makeCtx(t);
  const dir = join(ctx.dataDir, 'workspace-jobs');
  await mkdir(dir);
  const id = randomUUID();
  const file = join(dir, id + '.json');
  const entry = { id, command: 'unit', state: 'completed', startedAt: Date.now(), endedAt: Date.now(), noticeAttempts: 1 };
  await writeFile(file, JSON.stringify(entry));
  const instance = world.create(ctx);
  const host = makeHost();
  const queries = [];
  host.store.range = async query => { queries.push(query); return [{ type: 'workspace.job' }]; };
  await instance.start(host);
  ctx.after(() => instance.stop());
  await t.waitFor(() => assert.equal(queries.length, 1), { timeout: 10000 });
  await instance.stop();
  assert.equal(JSON.parse(await readFile(file, 'utf8')).noticeAttempts, undefined);
  assert.deepEqual(queries, [{ source: 'workspace', senderKey: 'workspace.job:' + id, limit: 1 }]);
  assert.deepEqual(host.events, []);
});
