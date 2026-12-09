import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tempArea } from '../test-support/workspace.mjs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { LIMITS } from '../src/config.mjs';
import { openWorkspace } from '../src/runtime/index.mjs';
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
  const ctxRead = await makeCtx(t, { mode: 'danger-full-access', permissions: ['read'] });
  const instanceRead = world.create(ctxRead);
  assert.deepEqual(instanceRead.tools().map(tool => tool.name), ['workspace_read']);

  const ctxWrite = await makeCtx(t, { mode: 'danger-full-access', permissions: ['write'] });
  const instanceWrite = world.create(ctxWrite);
  assert.deepEqual(instanceWrite.tools().map(tool => tool.name), ['workspace_write', 'workspace_edit']);

  const ctxAll = await makeCtx(t, { mode: 'danger-full-access', allowExecute: true, permissions: ['read', 'execute'] });
  const instanceAll = world.create(ctxAll);
  assert.deepEqual(instanceAll.tools().map(tool => tool.name), ['workspace_read', 'workspace_run', 'workspace_job']);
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
  const ctxBlocked = await makeCtx(t, { mode: 'workspace-write', allowExecute: true });
  assert.throws(() => world.preflight(ctxBlocked), /unconfinedExecute/);

  const ctxAllowed = await makeCtx(t, { mode: 'workspace-write', allowExecute: true, unconfinedExecute: true });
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
  const extract = list => list.map(({ name, description, parameters, tags }) => ({
    name,
    description,
    parameters,
    tags,
  }));
  const liveTools = extract(instance.tools());
  const declaredTools = world.describe.tools.map(({ name, description, parameters, tags, summary }) => {
    assert.equal(typeof summary?.zh, 'string');
    assert.equal(typeof summary?.en, 'string');
    assert.ok(summary.zh.length > 0 && summary.en.length > 0);
    return { name, description, parameters, tags };
  });
  assert.deepEqual(liveTools, declaredTools.filter(tool => ['workspace_read', 'workspace_write', 'workspace_edit'].includes(tool.name)));
  assert.deepEqual(declaredTools.map(tool => tool.name), getWorkspaceSpecs({ allowSubagent: true }).map(spec => spec.name));

  ctx.cfg.allowExecute = true;
  ctx.cfg.unconfinedExecute = true;
  assert.deepEqual(extract(instance.tools()), declaredTools.filter(tool => tool.name !== 'workspace_subagent'));
  assert.deepEqual(instance.tools().map(tool => tool.name), getWorkspaceSpecs().map(spec => spec.name));

  ctx.cfg.allowSubagent = true;
  assert.deepEqual(extract(instance.tools()), declaredTools);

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
  assert.equal(world.label, '超级智能体？');
  assert.equal(zhUi.label, '超级智能体？');
  assert.equal(enUi.label, 'Super Agent?');
  assert.equal(zhUi.promptDocs[0].title, '超级智能体？ · 环境提示词');
  assert.equal(enUi.promptDocs[0].title, 'Super Agent? · Environment Prompt');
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
  assert.deepEqual(
    instance.tools().map(tool => tool.name),
    ['workspace_read', 'workspace_write', 'workspace_edit'],
  );
  const defaultVars = instance.envPromptVars();
  assert.equal(defaultVars['workspace.mode'], 'workspace-write');
  assert.equal(defaultVars['workspace.skillNote'], '');
  assert.equal(defaultVars['workspace.subagent'], '已关闭');
  assert.doesNotMatch(defaultVars['workspace.tools'], /workspace_run/);

  // Mutate shared ctx.cfg in-place (simulating WebUI opt-in before activation)
  ctx.cfg.mode = 'danger-full-access';
  ctx.cfg.allowExecute = true;
  assert.equal(instance.tools().length, 5);
  const fullVars = instance.envPromptVars();
  assert.equal(fullVars['workspace.mode'], 'danger-full-access');
  assert.match(fullVars['workspace.skillNote'], /SKILL\.md/);
  assert.match(fullVars['workspace.tools'], /`script` 直接运行/);
  assert.match(fullVars['workspace.tools'], /`command` \+ `args`/);

  ctx.cfg.allowSubagent = true;
  assert.equal(instance.tools().length, 6);
  assert.equal(instance.envPromptVars()['workspace.subagent'], '已开启');

  ctx.cfg.allowRead = false;
  ctx.cfg.allowWrite = false;
  ctx.cfg.allowExecute = false;
  assert.deepEqual(instance.tools(), []);
  assert.equal(instance.envPromptVars(), null);
});

test('T-world-9: defaults() starts safely in workspace-write without execute or subagent, and unlocks full workspace + subagent on opt-in', async t => {
  const d = world.defaults();
  assert.equal(d.mode, 'workspace-write');
  assert.equal(d.allowRead, true);
  assert.equal(d.allowWrite, true);
  assert.equal(d.allowExecute, false);
  assert.equal(d.unconfinedExecute, false);
  assert.equal(d.allowSubagent, false);
  assert.deepEqual(d.permissions, ['read', 'write', 'execute']);

  for (const cfg of [{}, world.defaults()]) {
    const ctx = await makeCtx(t, cfg);
    assert.doesNotThrow(() => world.preflight(ctx));
    const instance = world.create(ctx);
    const host = makeHost();
    await instance.start(host);
    ctx.after(() => instance.stop());

    const tools = instance.tools();
    assert.deepEqual(tools.map(tool => tool.name), ['workspace_read', 'workspace_write', 'workspace_edit']);
    const ui = instance.webUi('en');
    assert.equal(ui.badges.find(b => b.label === 'Mode').value, 'workspace-write');
    assert.equal(ui.badges.find(b => b.label === 'Tools').value, '3/6');
    assert.equal(ui.badges.find(b => b.label === 'Coding agents').value, 'Off');

    const writeTool = tools.find(tool => tool.name === 'workspace_write');
    const readTool = tools.find(tool => tool.name === 'workspace_read');
    const editTool = tools.find(tool => tool.name === 'workspace_edit');
    await assert.rejects(
      writeTool.handler({ path: join(ctx.dir, 'outside.txt'), text: 'blocked' }),
      /WORKSPACE_PATH_OUTSIDE/,
    );
    await assert.rejects(
      readTool.handler({ path: join(ctx.dir, 'outside.txt') }),
      /WORKSPACE_PATH_OUTSIDE/,
    );
    const created = JSON.parse(await writeTool.handler({ path: 'safe.txt', text: 'hello' }));
    assert.equal(created.created, true);
    const edited = JSON.parse(await editTool.handler({
      path: 'safe.txt',
      version: created.version,
      edits: [{ oldString: 'hello', newString: 'safe-v220' }],
    }));
    assert.equal(edited.replacements, 1);
    const readBack = JSON.parse(await readTool.handler({ path: 'safe.txt' }));
    assert.equal(readBack.text, 'safe-v220');
  }

  // Error fallback in currentState() also defaults to workspace-write unless mode === 'danger-full-access'
  const invalidCtx = await makeCtx(t, { maxWaitMs: -1 });
  const invalidUi = world.create(invalidCtx).webUi('zh');
  assert.equal(invalidUi.lamps[0].state, 'error');
  assert.equal(invalidUi.badges.find(b => b.label === '模式').value, 'workspace-write');

  // Manual opt-in to full workspace + execute unlocks 5 tools; adding allowSubagent unlocks all 6 tools
  const fullCtx = await makeCtx(t, { mode: 'danger-full-access', allowExecute: true });
  assert.doesNotThrow(() => world.preflight(fullCtx));
  const fullInstance = world.create(fullCtx);
  await fullInstance.start(makeHost());
  fullCtx.after(() => fullInstance.stop());
  assert.deepEqual(
    fullInstance.tools().map(tool => tool.name),
    ['workspace_read', 'workspace_write', 'workspace_edit', 'workspace_run', 'workspace_job'],
  );
  const outsidePath = join(fullCtx.dir, 'outside-allowed.txt');
  const writeOutside = JSON.parse(await fullInstance.tools().find(tool => tool.name === 'workspace_write')
    .handler({ path: outsidePath, text: 'full-access-ok' }));
  assert.equal(writeOutside.created, true);
  const runResult = JSON.parse(await fullInstance.tools().find(tool => tool.name === 'workspace_run')
    .handler({ command: process.execPath, args: ['-e', 'process.stdout.write("run-ok")'] }));
  assert.equal(runResult.code, 0);
  assert.equal(runResult.output, 'run-ok');

  const agentCtx = await makeCtx(t, { mode: 'danger-full-access', allowExecute: true, allowSubagent: true });
  assert.doesNotThrow(() => world.preflight(agentCtx));
  const agentInstance = world.create(agentCtx);
  await agentInstance.start(makeHost());
  agentCtx.after(() => agentInstance.stop());
  assert.deepEqual(
    agentInstance.tools().map(tool => tool.name),
    ['workspace_read', 'workspace_write', 'workspace_edit', 'workspace_run', 'workspace_job', 'workspace_subagent'],
  );
  const detected = JSON.parse(await agentInstance.tools().find(tool => tool.name === 'workspace_subagent')
    .handler({ action: 'detect' }));
  assert.ok(Array.isArray(detected.agents));
});

test('a restarted World uses the host receipt to deduplicate an already delivered event', async t => {
  const ctx = await makeCtx(t, { mode: 'danger-full-access', allowExecute: true });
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

test('T-world-10: defaultTimeoutMs and idleAlertMs validate bounds, defaults, and webUi schema parity', async t => {
  const defaults = world.defaults();
  assert.equal(defaults.defaultTimeoutMs, 1_800_000);
  assert.equal(defaults.idleAlertMs, 600_000);
  assert.equal(LIMITS.timeoutMs.defaultCommand, 1_800_000);
  assert.equal(LIMITS.idleAlertMs.default, 600_000);

  for (const valid of [0, 100, 2 ** 31 - 1]) {
    assert.doesNotThrow(() => world.preflight({ cfg: { defaultTimeoutMs: valid, idleAlertMs: valid } }));
  }
  for (const invalid of [-1, 1, 99, 100.5, 2 ** 31, '600000', null, false]) {
    assert.throws(() => world.preflight({ cfg: { defaultTimeoutMs: invalid } }), /defaultTimeoutMs/);
    assert.throws(() => world.preflight({ cfg: { idleAlertMs: invalid } }), /idleAlertMs/);
    const { dir } = await makeCtx(t);
    await assert.rejects(openWorkspace({ root: dir, defaultTimeoutMs: invalid }), /defaultTimeoutMs/);
    await assert.rejects(openWorkspace({ root: dir, idleAlertMs: invalid }), /idleAlertMs/);
  }

  for (const lang of ['zh', 'en']) {
    const runtimeProps = world.create({ cfg: defaults }).webUi(lang).config
      .find(g => g.id === 'world:workspace:runtime').schema.properties;
    assert.equal(runtimeProps['worlds.workspace.defaultTimeoutMs'].type, 'integer');
    assert.equal(runtimeProps['worlds.workspace.defaultTimeoutMs'].minimum, 0);
    assert.equal(runtimeProps['worlds.workspace.idleAlertMs'].type, 'integer');
    assert.equal(runtimeProps['worlds.workspace.idleAlertMs'].minimum, 0);
  }
});

test('workspace_run enforces defaultTimeoutMs fallback (killing process tree) and allows disabling via 0', async t => {
  // 1) Omitting timeoutMs inherits defaultTimeoutMs and kills process tree with timed-out workspace.job event
  const ctx = await makeCtx(t, { mode: 'danger-full-access', allowExecute: true, defaultTimeoutMs: 200, idleAlertMs: 0 });
  const instance = world.create(ctx);
  const host = makeHost();
  await instance.start(host);
  ctx.after(() => instance.stop());
  const runTool = instance.tools().find(s => s.name === 'workspace_run').handler;
  const jobTool = instance.tools().find(s => s.name === 'workspace_job').handler;

  const pidFile = join(ctx.dir, 'child.pid');
  const script = `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},5000);`;
  const started = JSON.parse(await runTool({ command: process.execPath, args: ['-e', script], waitMs: 0 }));
  await t.waitFor(() => assert.equal(host.events.length, 1), { timeout: 10000 });
  assert.equal(host.events[0].type, 'workspace.job');
  assert.equal(host.events[0].meta.jobId, started.id);
  assert.equal(host.events[0].meta.state, 'timed-out');
  const pid = Number(await readFile(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal(JSON.parse(await jobTool({ action: 'read', id: started.id })).state, 'timed-out');

  // Explicit timeoutMs takes priority over defaultTimeoutMs
  const overridden = JSON.parse(await runTool({
    command: process.execPath,
    args: ['-e', 'setTimeout(() => process.stdout.write("override-ok"), 280)'],
    timeoutMs: 3000,
  }));
  assert.equal(overridden.code, 0);
  assert.equal(overridden.output, 'override-ok');

  // 2) defaultTimeoutMs: 0 disables automatic timeout unless caller passes timeoutMs
  const noTimeoutCtx = await makeCtx(t, { mode: 'danger-full-access', allowExecute: true, defaultTimeoutMs: 0, idleAlertMs: 0 });
  const noTimeoutInstance = world.create(noTimeoutCtx);
  const noTimeoutHost = makeHost();
  await noTimeoutInstance.start(noTimeoutHost);
  noTimeoutCtx.after(() => noTimeoutInstance.stop());
  const runNoTimeout = noTimeoutInstance.tools().find(s => s.name === 'workspace_run').handler;

  const completed = JSON.parse(await runNoTimeout({
    command: process.execPath,
    args: ['-e', 'setTimeout(() => process.stdout.write("still-alive"), 260)'],
    waitMs: 0,
  }));
  await t.waitFor(() => assert.equal(noTimeoutHost.events.length, 1), { timeout: 10000 });
  assert.equal(noTimeoutHost.events[0].meta.jobId, completed.id);
  assert.equal(noTimeoutHost.events[0].meta.state, 'completed');
});

test('background workspace_run wakes neutrally on silence, resets on resumed output, and still delivers final completion', async t => {
  const ctx = await makeCtx(t, { mode: 'danger-full-access', allowExecute: true, idleAlertMs: 150, defaultTimeoutMs: 10_000 });
  const instance = world.create(ctx);
  const host = makeHost();
  await instance.start(host);
  ctx.after(() => instance.stop());

  const runTool = instance.tools().find(s => s.name === 'workspace_run').handler;
  const jobTool = instance.tools().find(s => s.name === 'workspace_job').handler;
  const step1 = join(ctx.dir, 'step1');
  const step2 = join(ctx.dir, 'step2');
  const script = `
    const fs = require('node:fs');
    let phase = 0;
    const t = setInterval(() => {
      if (phase === 0 && fs.existsSync(${JSON.stringify(step1)})) {
        phase = 1;
        process.stdout.write('resumed-output\\n');
      } else if (phase === 1 && fs.existsSync(${JSON.stringify(step2)})) {
        clearInterval(t);
        process.stdout.write('all-done\\n');
      }
    }, 20);
  `;

  const started = JSON.parse(await runTool({ command: process.execPath, args: ['-e', script], waitMs: 0 }));
  await t.waitFor(() => assert.equal(host.events.length, 1), { timeout: 10000 });

  const firstStall = host.events[0];
  assert.equal(firstStall.type, 'workspace.job');
  assert.equal(firstStall.senderKey, `workspace.job:${started.id}:stalled:1`);
  assert.deepEqual(
    { jobId: firstStall.meta.jobId, state: firstStall.meta.state, stalled: firstStall.meta.stalled },
    { jobId: started.id, state: 'running', stalled: true },
  );
  assert.ok(firstStall.meta.idleMs >= 150);
  assert.match(firstStall.text, new RegExp(`Workspace job ${started.id} is still running with no new output for .* Check workspace_job if needed\\.`));
  assert.doesNotMatch(firstStall.text, /\b(hung|stuck|dead|kill|cancel|abort|failed)\b/i);

  // Confirm no duplicate stall alert during continuous silence
  await sleep(180);
  assert.equal(host.events.length, 1);

  const stalledRead = JSON.parse(await jobTool({ action: 'read', id: started.id }));
  assert.equal(stalledRead.state, 'running');
  assert.equal(stalledRead.stalled, true);
  assert.ok(stalledRead.idleMs >= 150);

  // Resume output -> resets stalled flag and re-arms watchdog for second silent stretch
  await writeFile(step1, 'ok');
  await t.waitFor(async () => {
    const view = JSON.parse(await jobTool({ action: 'read', id: started.id }));
    assert.match(view.outputTail, /resumed-output/);
    assert.equal(view.stalled, undefined);
  }, { timeout: 10000 });

  await t.waitFor(() => assert.equal(host.events.length, 2), { timeout: 10000 });
  const secondStall = host.events[1];
  assert.equal(secondStall.senderKey, `workspace.job:${started.id}:stalled:2`);
  assert.equal(secondStall.meta.stalled, true);
  assert.equal(secondStall.meta.state, 'running');

  // Exit -> final completed event arrives cleanly with distinct completion senderKey
  await writeFile(step2, 'ok');
  await t.waitFor(() => assert.equal(host.events.length, 3), { timeout: 10000 });
  const doneEvent = host.events[2];
  assert.equal(doneEvent.senderKey, `workspace.job:${started.id}`);
  assert.equal(doneEvent.meta.state, 'completed');
  assert.equal(doneEvent.meta.code, 0);

  // idleAlertMs: 0 emits no stall events for a silent background job
  const quietCtx = await makeCtx(t, { mode: 'danger-full-access', allowExecute: true, idleAlertMs: 0, defaultTimeoutMs: 10_000 });
  const quietInstance = world.create(quietCtx);
  const quietHost = makeHost();
  await quietInstance.start(quietHost);
  quietCtx.after(() => quietInstance.stop());
  const quietRun = quietInstance.tools().find(s => s.name === 'workspace_run').handler;
  const quietJob = JSON.parse(await quietRun({
    command: process.execPath,
    args: ['-e', 'setTimeout(() => process.stdout.write("quiet-done"), 250)'],
    waitMs: 0,
  }));
  await t.waitFor(() => assert.equal(quietHost.events.length, 1), { timeout: 10000 });
  assert.equal(quietHost.events[0].senderKey, `workspace.job:${quietJob.id}`);
  assert.equal(quietHost.events[0].meta.state, 'completed');
});
