import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { LIMITS } from '../src/config.mjs';
import { openWorkspace } from '../src/runtime/index.mjs';
import { agentAdapters } from '../src/runtime/subagent-adapters.mjs';
import world from '../src/world.mjs';
import { tempArea } from '../test-support/workspace.mjs';

const mock = fileURLToPath(new URL('../test-support/mock-agent.mjs', import.meta.url));
const tool = 'workspace_subagent';
const custom = [process.execPath, mock, 'custom'];
const builtin = ['codex', 'claude', 'opencode', 'gemini'];
const launch = (task, extra) => ({ action: 'spawn', agent: 'custom', prompt: task, ...extra });
const use = (ws, name = tool) => async args => JSON.parse(await ws.handlers.get(name)(args));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@invalid',
  '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + devNull, ...args], { cwd, encoding: 'utf8', windowsHide: true }).trim();

function notices() {
  const bus = new EventEmitter();
  const delivered = new Map();
  return {
    send(id, payload) { delivered.set(id, payload); bus.emit(id, payload); },
    async wait(id) {
      if (delivered.has(id)) return delivered.get(id);
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), 30000);
      try { return (await once(bus, id, { signal: stop.signal }))[0]; }
      finally { clearTimeout(timer); }
    },
  };
}

async function harness(t, options = {}) {
  const area = tempArea(t);
  const root = await realpath(await mkdir(join(area.root, 'project'), { recursive: true }));
  const jobsDir = join(area.root, 'jobs');
  const events = notices();
  const config = { root, jobsDir, allowSubagent: true, subagentCustomCommand: JSON.stringify(custom),
    onJobComplete: e => events.send(e.id, e), ...options };
  const ws = await openWorkspace(config);
  area.after(() => ws.dispose());
  const call = use(ws);
  const finish = async id => { await events.wait(id); return call({ action: 'read', id }); };
  const dispose = () => ws.dispose();
  return { root, jobsDir, events, config, ws, call, finish, dispose, close: dispose };
}

test('the two switches gate discovery, cached handlers, low-level dispatch, prompts and badges', async t => {
  const area = tempArea(t);
  const ctx = { botDir: area.root, dataDir: area.root, cfg: world.defaults() };
  const instance = world.create(ctx);
  const host = { log: { warn(topic) { if (topic !== 'workspace.security') assert.fail(`Unexpected warn: ${topic}`); } } };
  const find = () => instance.tools().find(spec => spec.name === tool);
  const off = () => {
    assert.equal(find(), undefined);
    const vars = instance.envPromptVars();
    assert.equal(vars['workspace.subagent'], '已关闭');
    assert.doesNotMatch(vars['workspace.tools'], /workspace_subagent/);
    assert.equal(instance.webUi('en').badges.find(b => b.label === 'Coding agents').value, 'Off');
  };
  off();
  for (const cfg of [{}, { allowSubagent: true, allowExecute: false }, { allowSubagent: true, permissions: ['read'] }]) {
    const ws = await openWorkspace({ root: area.root, ...cfg });
    try {
      for (const action of ['detect', 'spawn', 'list', 'read', 'cancel', 'cleanup']) {
        await assert.rejects(use(ws)({ action }), /WORKSPACE_SUBAGENT_DISABLED/);
      }
    } finally { await ws.dispose(); }
  }
  Object.assign(ctx.cfg, { mode: 'danger-full-access', allowExecute: true, allowSubagent: true });
  assert.equal(instance.tools().length, 6);
  await instance.start(host);
  area.after(() => instance.stop());
  const cached = find().handler;
  const cachedRun = instance.tools().find(s => s.name === 'workspace_run').handler;
  const cachedJobs = instance.tools().find(s => s.name === 'workspace_job').handler;
  assert.equal(instance.envPromptVars()['workspace.subagent'], '已开启');
  assert.match(instance.envPromptVars()['workspace.tools'], /workspace_subagent/);
  for (const patch of [{ allowSubagent: false }, { allowExecute: false }, { permissions: ['write'] }]) {
    Object.assign(ctx.cfg, world.defaults(), { mode: 'danger-full-access', allowExecute: true, allowSubagent: true }, patch);
    off();
    for (const action of ['detect', 'spawn', 'list', 'read', 'cancel', 'cleanup']) {
      await assert.rejects(cached({ action }), /WORKSPACE_SUBAGENT_DISABLED/);
    }
    if (patch.allowSubagent === false) continue;
    assert.doesNotMatch(instance.envPromptVars()['workspace.tools'], /workspace_run|workspace_job/);
    await assert.rejects(cachedRun({ command: process.execPath, args: ['--version'] }), /PERMISSION_DENIED/);
    await assert.rejects(cachedJobs({ action: 'list' }), /PERMISSION_DENIED/);
  }
  Object.assign(ctx.cfg, world.defaults(), { mode: 'danger-full-access', allowExecute: true, allowSubagent: true });
  const detecting = cached({ action: 'detect' });
  ctx.cfg.allowSubagent = false;
  await assert.rejects(detecting, /WORKSPACE_SUBAGENT_DISABLED/);
  await instance.stop();
  Object.assign(ctx.cfg, world.defaults(), { mode: 'danger-full-access', allowExecute: true, allowSubagent: true });
  await instance.start(host);
  assert.deepEqual(JSON.parse(await find().handler({ action: 'list' })), { subagents: [] });
  await assert.rejects(cached({ action: 'list' }), /WORKSPACE_UNAVAILABLE/);
});

test('configuration bounds, whitelist and bilingual schema agree', () => {
  const cfg = world.defaults();
  assert.deepEqual(cfg.subagentAllowedAgents, [...builtin, 'custom']);
  assert.equal(cfg.subagentMaxConcurrent, 3);
  assert.equal(cfg.subagentDefaultTimeoutMs, 1800000);
  for (const patch of [{ allowSubagent: 'true' }, { subagentMaxConcurrent: 0 }, { subagentMaxConcurrent: 17 },
    { subagentMaxConcurrent: 2.5 }, { subagentDefaultTimeoutMs: 99 }, { subagentDefaultTimeoutMs: 2 ** 31 },
    { subagentAllowedAgents: ['unknown'] }, { subagentCustomCommand: '{prompt}' }, { subagentCustomCommand: '["{prompt}"]' }]) {
    assert.throws(() => world.preflight({ cfg: { ...cfg, ...patch } }), /allowSubagent|subagent/);
  }
  for (const n of [1, 16]) assert.doesNotThrow(() => world.preflight({ cfg: { subagentMaxConcurrent: n } }));
  const ui = language => world.create({ cfg }).webUi(language).config.find(g => g.id.endsWith(':subagents')).schema.properties;
  assert.equal(ui('en')['worlds.workspace.subagentAllowedAgents'].type, 'string');
  assert.equal(ui('en')['worlds.workspace.subagentCustomCommand'].type, 'string');
  for (const key of ['allowSubagent', 'subagentAllowedAgents', 'subagentMaxConcurrent', 'subagentDefaultTimeoutMs', 'subagentCustomCommand']) {
    const full = 'worlds.workspace.' + key;
    assert.match(ui('zh')[full].title, /\p{Script=Han}/u);
    assert.notEqual(ui('zh')[full].description, ui('en')[full].description);
  }
});

test('detect and run all four PATH adapters with literal multi-line stdin (including Windows batch shims)', async t => {
  const { root } = tempArea(t);
  const bin = join(root, 'mock CLIs');
  await mkdir(bin);
  const win = process.platform === 'win32';
  for (const name of builtin) {
    const shim = win ? `@"${process.execPath}" "${mock}" ${name} %*\r\n` :
      `#!/bin/sh\nexec "${process.execPath}" "${mock}" ${name} "$@"\n`;
    await writeFile(join(bin, name + (win ? '.cmd' : '')), shim, { mode: 0o755 });
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'));
  const { call, finish } = await harness(t, { processEnv: { ...env, PATH: bin, W82_PRIVATE: 'sentinel' },
    envDenylist: ['W82_PRIVATE'], subagentAllowedAgents: builtin });
  assert.deepEqual((await call({ action: 'detect' })).agents,
    builtin.map(agent => ({ agent, path: join(bin, agent + (win ? '.cmd' : '')) })));
  const prompt = '--no-such-option "空 格"\n%PATH% & echo extraneous | cat > unexpected';
  const flags = [['exec', '--sandbox', 'workspace-write', '-'], ['--print'], ['run', '--standalone'], ['--prompt', 'Read the task from standard input.']];
  const missingGit = await finish((await call(launch(prompt, { agent: 'codex' }))).jobId);
  assert.match(missingGit.error, /WORKSPACE_SUBAGENT_GIT_REQUIRED/);
  for (const [i, agent] of builtin.entries()) {
    const { subagentId } = await call(launch(prompt, { agent, isolateWorktree: false }));
    const done = await finish(subagentId);
    assert.equal(done.state, 'completed', JSON.stringify(done));
    assert.deepEqual(JSON.parse(done.outputTail), { agent, args: flags[i], task: prompt, denied: null });
  }
  const older = await harness(t, { processEnv: { ...env, PATH: bin, WORKSPACE_TEST_OPENCODE_VERSION: '1.19.6' } });
  const v1 = await older.finish((await older.call(launch(prompt, { agent: 'opencode', isolateWorktree: false }))).jobId);
  assert.deepEqual(JSON.parse(v1.outputTail).args, ['run']);
  await assert.rejects(call(launch('x')), /SUBAGENT_NOT_ALLOWED/);
});

test('batch shims accept fixed literal argv and keep the full task on stdin', { skip: process.platform !== 'win32' }, async t => {
  const { root } = tempArea(t);
  const shim = join(root, 'agent wrapper.bat');
  await writeFile(shim, '@"' + process.execPath + '" "' + mock + '" custom %*\r\n');
  const fixed = ['目录 with space\\', '', '(note)'];
  const task = 'Résumé "笔记"\r\n第二行 %PATH% !literal! ^ & | < >';
  const h = await harness(t, { subagentCustomCommand: JSON.stringify([shim, ...fixed]) });
  const receipt = await h.finish((await h.call(launch(task))).jobId);
  assert.deepEqual(JSON.parse(receipt.outputTail), { agent: 'custom', args: fixed, task, denied: null });
  for (const literal of ['{prompt}', 'notes%1', 'two\nlines', 'a"b', 'A&B']) {
    const off = await harness(t, { subagentAllowedAgents: ['custom'], subagentCustomCommand: JSON.stringify([shim, literal]) });
    assert.deepEqual((await off.call({ action: 'detect' })).agents, []);
    await assert.rejects(off.call(launch('note')), /SUBAGENT_UNAVAILABLE/);
  }
});

test('revocation after admission stops the CLI before launch', async t => {
  let enabled = true;
  const { ws, root, call, finish } = await harness(t, { subagentGate: () => enabled });
  const save = ws.jobs.store.save.bind(ws.jobs.store);
  ws.jobs.store.save = entry => {
    save(entry);
    if (entry.state === 'running') enabled = false;
  };
  const id = (await call(launch('edit'))).jobId;
  await assert.rejects(call({ action: 'read', id }), /SUBAGENT_DISABLED/);
  enabled = true;
  const done = await finish(id);
  assert.equal(done.state, 'failed');
  assert.match(done.error, /SUBAGENT_DISABLED/);
  assert.deepEqual(await readdir(root), []);
});

test('completion retries render the tool hint after the host history lookup', async t => {
  const { root, after } = tempArea(t);
  const jobsDir = join(root, 'jobs');
  await mkdir(jobsDir);
  const id = 'aa130157-bbf4-4bc7-a484-e1b668aec173';
  const ctx = { botDir: root, cfg: { jobsDir, mode: 'danger-full-access', allowExecute: true, allowSubagent: true } };
  await writeFile(join(jobsDir, id + '.json'), JSON.stringify({ id, state: 'completed', startedAt: Date.now(),
    endedAt: Date.now(), noticeAttempts: 1, subagent: { agent: 'custom' } }));
  const instance = world.create(ctx);
  after(() => instance.stop());
  const events = notices();
  const history = Promise.withResolvers();
  await instance.start({ store: { range: () => { events.send('lookup', true); return history.promise; } },
    pushEvent(e) { events.send(id, e); return { cursor: 1 }; } });
  await events.wait('lookup');
  ctx.cfg.permissions = ['read'];
  history.resolve([]);
  const event = await events.wait(id);
  assert.equal(event.type, 'workspace.subagent');
  assert.doesNotMatch(event.text, /workspace_subagent|handoff|detect|spawn/i);
});

test('atomic admission, cancellation, timeout, explicit empty whitelist and separate job namespaces', async t => {
  const { root, ws, call, finish } = await harness(t, { subagentAllowedAgents: 'custom', subagentMaxConcurrent: 1,
    subagentDefaultTimeoutMs: 30000, subagentCustomCommand: JSON.stringify([...custom, '--argument', '{prompt}']) });
  const compete = await Promise.allSettled([call(launch('hold')), call(launch('hold'))]);
  assert.equal(compete.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(String(compete.find(r => r.status === 'rejected').reason), /SUBAGENT_LIMIT/);
  const job = compete.find(r => r.status === 'fulfilled').value;
  assert.equal(job.subagentId, job.jobId);
  assert.equal(job.state, 'running');
  assert.deepEqual((await call({ action: 'list' })).subagents.map(j => j.subagentId), [job.jobId]);
  assert.deepEqual(await call({ action: 'list', offset: 1 }), { subagents: [] });
  await assert.rejects(call({ action: 'list', offset: -1 }), /list offset/);
  assert.deepEqual(await use(ws, 'workspace_job')({ action: 'list' }), { jobs: [] });
  await assert.rejects(use(ws, 'workspace_job')({ action: 'cancel', id: job.jobId }), /JOB_NOT_FOUND/);
  await assert.rejects(call({ action: 'cleanup', id: job.jobId }), /WORKTREE_BUSY/);
  const marker = join(root, 'running.pid');
  let pid;
  await t.waitFor(async () => assert.ok((pid = Number(await readFile(marker, 'utf8'))) > 1), { timeout: 15000 });
  assert.equal((await call({ action: 'cancel', id: job.jobId })).cancellationRequested, true);
  assert.equal((await finish(job.jobId)).state, 'cancelled');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  const expired = await call(launch('hold', { timeoutMs: 200 }));
  assert.equal((await finish(expired.jobId)).state, 'timed-out');
  const failed = await finish((await call(launch('fail'))).jobId);
  assert.equal(failed.code, 17);
  assert.equal(failed.state, 'failed');
  assert.equal(JSON.parse(failed.outputTail).args[1], 'fail');
  assert.equal(failed.timeoutMs, 30000);
  assert.equal(failed.changedFiles, null);
  await assert.rejects(call(launch('x', { agent: 'claude' })), /SUBAGENT_NOT_ALLOWED/);
  await assert.rejects(call(launch('x', { timeoutMs: 99 })), /timeoutMs/);
  const blocked = await harness(t, { subagentAllowedAgents: [] });
  assert.deepEqual(await blocked.call({ action: 'detect' }), { agents: [] });
  await assert.rejects(blocked.call(launch('x')), /SUBAGENT_NOT_ALLOWED/);
  const absent = await harness(t, { subagentCustomCommand: '', subagentAllowedAgents: ['custom'] });
  assert.deepEqual(await absent.call({ action: 'detect' }), { agents: [] });
  await assert.rejects(absent.call(launch('x')), /SUBAGENT_UNAVAILABLE/);
});

test('completion wakes via flush with a durable ID, deduplicates after restart, and keeps prompts out of notices', async t => {
  const area = tempArea(t);
  const ctx = { botDir: area.root, dataDir: area.root, cfg: { mode: 'danger-full-access', allowExecute: true, allowSubagent: true, subagentCustomCommand: JSON.stringify(custom) } };
  const events = notices();
  const rejected = notices();
  const instance = world.create(ctx);
  let count = 0;
  const host = { async pushEvent(event, opts) { count++; events.send(event.meta.jobId, { event, opts }); return {}; },
    log: { warn: (_topic, payload) => rejected.send('failure', payload) } };
  await instance.start(host);
  area.after(() => instance.stop());
  const send = async args => JSON.parse(await instance.tools().find(s => s.name === tool).handler(args));
  const task = 'private task with spaces';
  const job = await send(launch(task));
  assert.equal(job.notifyOnCompletion, true);
  assert.match(job.hint, /workspace\.subagent/);
  const { event, opts } = await events.wait(job.subagentId);
  assert.equal(event.type, 'workspace.subagent');
  assert.equal(event.senderKey, event.type + ':' + job.jobId);
  assert.deepEqual(opts, { trigger: 'flush' });
  assert.equal(event.origin, 'external');
  assert.deepEqual(event.meta, { jobId: job.jobId, subagentId: job.jobId, agent: 'custom', state: 'completed', code: 0 });
  assert.ok(!event.text.includes(task));
  await rejected.wait('failure');
  await instance.stop();
  host.store = { range: async q => { assert.equal(q.senderKey, event.senderKey); events.send('retried', true); return [event]; } };
  await instance.start(host);
  await events.wait('retried');
  const result = await send({ action: 'read', id: job.jobId });
  assert.equal(JSON.parse(result.outputTail).task, task);
  assert.equal(count, 1);
});

test('turning off after shutdown reports interruption without advertising the disabled tool or re-running the task', async t => {
  const { root, after } = tempArea(t);
  const ctx = { botDir: root, dataDir: root, cfg: { mode: 'danger-full-access', allowExecute: true, allowSubagent: true, subagentCustomCommand: JSON.stringify(custom) } };
  const events = notices();
  const host = { async pushEvent(e) { events.send(e.meta.jobId, e); return { cursor: 1 }; } };
  const instance = world.create(ctx);
  after(() => instance.stop());
  const handler = () => instance.tools().find(s => s.name === tool)?.handler;
  await instance.start(host);
  const { jobId } = JSON.parse(await handler()(launch('hold')));
  await instance.stop();
  ctx.cfg.allowSubagent = false;
  await instance.start(host);
  assert.equal(handler(), undefined);
  const event = await events.wait(jobId);
  assert.equal(event.meta.state, 'interrupted');
  assert.doesNotMatch(event.text, /workspace_subagent/);
  await instance.stop();
  ctx.cfg.allowSubagent = true;
  await instance.start(host);
  assert.equal(JSON.parse(await handler()({ action: 'read', id: jobId })).state, 'interrupted');
});

test('Git worktrees isolate parallel agents, snapshot from HEAD and preserve dirty files and new commits at cleanup', async t => {
  const { root, jobsDir, ws, call, finish, config, close } = await harness(t);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'core.autocrlf', 'false');
  const dir = await mkdir(join(root, 'module'), { recursive: true });
  await writeFile(join(dir, 'tracked.txt'), 'original\n');
  await writeFile(join(root, '.gitignore'), '*.keep\n');
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'base');
  const original = git(root, 'rev-parse', 'HEAD');
  await writeFile(join(dir, 'tracked.txt'), 'parent edit\n');
  const [a, b] = await Promise.all([call(launch('edit', { cwd: 'module' })), call(launch('unchanged', { isolateWorktree: true }))]);
  const [edit, clean] = await Promise.all([finish(a.jobId), finish(b.jobId)]);
  assert.equal(edit.state, 'completed', JSON.stringify(edit));
  assert.equal(clean.state, 'completed', JSON.stringify(clean));
  assert.equal(edit.worktree, join(await realpath(jobsDir), 'worktrees', a.jobId));
  assert.equal(edit.cwd, join(edit.worktree, 'module'));
  assert.equal(edit.base, original);
  assert.notEqual(edit.branch, clean.branch);
  assert.deepEqual(edit.changedFiles, ['module/draft 空.txt', 'module/tracked.txt']);
  assert.equal(edit.changedFileCount, 2);
  assert.match(edit.diffShortstat, /1 file changed/);
  assert.ok(edit.elapsedMs >= 0);
  assert.deepEqual(clean.changedFiles, []);
  assert.equal(await readFile(join(dir, 'tracked.txt'), 'utf8'), 'parent edit\n');
  assert.equal(existsSync(join(dir, 'draft 空.txt')), false);
  const cleanUp = id => call({ action: 'cleanup', id });
  assert.equal((await cleanUp(b.jobId)).branchRetained, false);
  assert.equal((await cleanUp(b.jobId)).cleaned, true);
  assert.equal(existsSync(clean.worktree), false);
  assert.equal(git(root, 'branch', '--list', clean.branch), '');
  await assert.rejects(cleanUp(a.jobId), /WORKTREE_DIRTY/);
  git(edit.worktree, 'add', '.'); git(edit.worktree, 'commit', '-qm', 'preserve work');
  await writeFile(join(edit.worktree, 'important.keep'), 'ignored data');
  await assert.rejects(cleanUp(a.jobId), /WORKTREE_DIRTY/);
  await rm(join(edit.worktree, 'important.keep'));
  git(edit.worktree, 'switch', '-qc', 'someone-else');
  await assert.rejects(cleanUp(a.jobId), /WORKTREE_OWNERSHIP/);
  git(edit.worktree, 'switch', '-q', edit.branch);
  ws.jobs.store.prune(Date.now() + 8 * 86400_000);
  await close();
  const resumed = await openWorkspace(config);
  try {
    const done = await use(resumed)({ action: 'cleanup', id: a.jobId });
    assert.equal(done.branchRetained, true);
    assert.equal(existsSync(edit.worktree), false);
    assert.equal(git(root, 'show', edit.branch + ':module/tracked.txt'), 'edited');
    assert.deepEqual((await use(resumed)({ action: 'read', id: a.jobId })).changedFiles, edit.changedFiles);
  } finally { await resumed.dispose(); }
});

test('explicit isolation outside Git fails without running the agent, while automatic mode can use the directory', async t => {
  const { root, call, finish } = await harness(t);
  const failed = await finish((await call(launch('edit', { isolateWorktree: true }))).jobId);
  assert.equal(failed.state, 'failed');
  assert.match(failed.error, /SUBAGENT_GIT_REQUIRED/);
  assert.equal(existsSync(join(root, 'tracked.txt')), false);
  const shared = await finish((await call(launch('edit'))).jobId);
  assert.equal(shared.state, 'completed');
  assert.equal(shared.worktree, null);
  assert.equal(shared.changedFiles, null);
  assert.equal(await readFile(join(root, 'tracked.txt'), 'utf8'), 'edited\n');
});

test('handoff includes committed changes and shared mode reports the directory against its starting commit', async t => {
  const { root, call, finish } = await harness(t);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'core.autocrlf', 'false');
  git(root, 'commit', '--allow-empty', '-qm', 'base');
  const base = git(root, 'rev-parse', 'HEAD');
  const isolated = await finish((await call(launch('commit'))).jobId);
  assert.equal(isolated.state, 'completed', JSON.stringify(isolated));
  assert.deepEqual(isolated.changedFiles, ['agent.txt']);
  assert.match(isolated.diffShortstat, /1 insertion/);
  assert.equal(isolated.head, git(root, 'rev-parse', isolated.branch));
  assert.equal(isolated.headBranch, isolated.branch);
  assert.notEqual(isolated.head, base);
  assert.equal(git(root, 'rev-parse', 'HEAD'), base);
  assert.equal((await call({ action: 'cleanup', id: isolated.jobId })).branchRetained, true);
  await writeFile(join(root, 'preexisting.txt'), 'owned by the parent\n');
  const shared = await finish((await call(launch('edit', { isolateWorktree: false }))).jobId);
  assert.equal(shared.worktree, null);
  assert.equal(shared.branch, 'main');
  assert.equal(shared.base, base);
  assert.deepEqual(shared.changedFiles, ['draft 空.txt', 'preexisting.txt', 'tracked.txt']);
  assert.equal(shared.diffShortstat, '');
  await call({ action: 'cleanup', id: shared.jobId });
  assert.equal(await readFile(join(root, 'preexisting.txt'), 'utf8'), 'owned by the parent\n');
});

test('worktree ownership survives junctions, overlapping users and simultaneous cleanup', async t => {
  let enabled = true;
  const { root, jobsDir, call, finish } = await harness(t, { subagentGate: () => enabled });
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'commit', '--allow-empty', '-qm', 'base');
  const parent = join(jobsDir, 'worktrees');
  const other = await mkdir(join(root, 'other'), { recursive: true });
  const link = (target, path) => symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir');
  await link(other, parent);
  const blocked = await finish((await call(launch('edit'))).jobId);
  assert.match(blocked.error, /WORKTREE_OWNERSHIP/);
  assert.deepEqual(await readdir(other), []);
  await rm(parent);

  const owned = await finish((await call(launch('unchanged'))).jobId);
  const cleanup = () => call({ action: 'cleanup', id: owned.jobId });
  await assert.rejects(call({ action: 'cleanup', id: '../other' }), /JOB_NOT_FOUND/);
  const moved = join(jobsDir, 'saved');
  await rename(owned.worktree, moved);
  await link(other, owned.worktree);
  await assert.rejects(cleanup(), /WORKTREE_OWNERSHIP/);
  assert.deepEqual(await readdir(other), []);
  await rm(owned.worktree);
  await rename(moved, owned.worktree);

  const sibling = await finish((await call(launch('unchanged'))).jobId);
  const gitFile = join(owned.worktree, '.git');
  const registration = join(jobsDir, 'original-gitfile');
  await rename(gitFile, registration);
  try {
    await writeFile(gitFile, await readFile(join(sibling.worktree, '.git')), { flag: 'wx' });
    await assert.rejects(cleanup(), /WORKTREE_OWNERSHIP/);
  } finally {
    await rm(gitFile, { force: true });
    await rename(registration, gitFile);
  }
  const pending = cleanup();
  enabled = false;
  await assert.rejects(pending, /SUBAGENT_DISABLED/);
  assert.ok(existsSync(owned.worktree));
  enabled = true;

  const using = await call(launch('hold', { cwd: owned.worktree, isolateWorktree: false }));
  await assert.rejects(cleanup(), /WORKTREE_BUSY/);
  await call({ action: 'cancel', id: using.jobId });
  await finish(using.jobId);
  await rm(join(owned.worktree, 'running.pid'), { force: true });
  const [first, second] = await Promise.allSettled([cleanup(), cleanup()]);
  assert.equal(first.value.cleaned, true);
  assert.match(second.reason.message, /WORKTREE_BUSY/);
  assert.equal((await cleanup()).cleaned, true);
});

test('receipt replacement leaves a pre-existing temporary file and the saved handoff intact', async t => {
  const { ws, jobsDir, call, finish } = await harness(t);
  const id = (await call(launch('unchanged'))).jobId;
  await finish(id);
  const entry = ws.jobs.store.records.get(id);
  const saved = join(jobsDir, id + '.json');
  const original = await readFile(saved, 'utf8');
  await writeFile(saved + '.tmp', 'another writer');
  assert.throws(() => ws.jobs.store.save({ ...entry, state: 'changed' }), { code: 'EEXIST' });
  assert.equal(await readFile(saved + '.tmp', 'utf8'), 'another writer');
  assert.equal(await readFile(saved, 'utf8'), original);
});

test('isolated cwd resolves inside the checkout of HEAD', { skip: process.platform === 'win32' }, async t => {
  const { root, jobsDir, call, finish } = await harness(t);
  git(root, 'init', '-q', '-b', 'main');
  const outside = await mkdir(join(jobsDir, 'other'), { recursive: true });
  const module = join(root, 'module');
  await symlink(outside, module, 'dir');
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'fixture');
  await rm(module);
  await mkdir(module);
  const receipt = await finish((await call(launch('edit', { cwd: 'module' }))).jobId);
  assert.match(receipt.error, /WORKTREE_OWNERSHIP/);
  assert.deepEqual(await readdir(outside), []);
  assert.equal((await call({ action: 'cleanup', id: receipt.jobId })).cleaned, true);
});

test('CLI exit and cancellation reap background helpers with independent stdio', async t => {
  const { root, call, finish } = await harness(t);
  const marker = join(root, 'helper.pid');
  for (const task of ['leave-helper', 'hold-helper']) {
    const { jobId } = await call(launch(task, { isolateWorktree: false }));
    let pid;
    await t.waitFor(async () => assert.ok((pid = Number(await readFile(marker, 'utf8'))) > 1), { timeout: 15000 });
    if (task === 'hold-helper') await call({ action: 'cancel', id: jobId });
    const receipt = await finish(jobId);
    assert.equal(receipt.state, task === 'hold-helper' ? 'cancelled' : 'completed', JSON.stringify(receipt));
    await t.waitFor(async () => {
      try { process.kill(pid, 0); }
      catch (error) { assert.equal(error.code, 'ESRCH'); return; }
      // A minimal Linux PID 1 can leave a terminated orphan waiting to be reaped.
      if (process.platform === 'linux') assert.match(await readFile('/proc/' + pid + '/stat', 'utf8'), /\) Z /);
      else assert.fail('helper is still running');
    }, { timeout: 5000 });
    await rm(marker);
  }
});

test('large agent output preserves its exact byte count and a bounded durable tail', async t => {
  const { call, finish, jobsDir, events } = await harness(t);
  const id = (await call(launch('long-output'))).jobId;
  const done = await finish(id);
  const suffix = JSON.stringify({ agent: 'custom', args: [], task: 'long-output', denied: null });
  assert.equal(done.outputBytes, 8 * 1024 * 1024 + Buffer.byteLength(suffix));
  assert.equal(done.outputTail.length, 4000);
  assert.ok(done.outputTail.endsWith(suffix));
  assert.equal((await events.wait(id)).outputTail, undefined);
  const saved = await readFile(join(jobsDir, id + '.json'), 'utf8');
  assert.ok(saved.length < 24000);
  assert.equal(JSON.parse(saved).result.truncated, true);
});

test('partial and pre-branch worktree interruption recovers cleanly via cleanup while forged .git dirs are rejected', async t => {
  const area = tempArea(t);
  const root = await realpath(await mkdir(join(area.root, 'repo'), { recursive: true }));
  const jobsDir = await realpath(await mkdir(join(area.root, 'jobs'), { recursive: true }));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'commit', '--allow-empty', '-qm', 'base');
  const base = git(root, 'rev-parse', 'HEAD');
  const worktreesRoot = join(jobsDir, 'worktrees');

  const partialId = randomUUID();
  const partialTree = join(worktreesRoot, partialId);
  await mkdir(join(partialTree, 'partial-subdir'), { recursive: true });
  await writeFile(join(partialTree, 'partial-subdir', 'temp.txt'), 'half-checked-out');
  git(root, 'branch', 'workspace/subagent-' + partialId, base);

  const detachedId = randomUUID();
  const detachedTree = join(worktreesRoot, detachedId);
  git(root, 'worktree', 'add', '--detach', detachedTree, base);
  git(root, 'branch', 'workspace/subagent-' + detachedId, base);

  const forgedId = randomUUID();
  const forgedTree = join(worktreesRoot, forgedId);
  await mkdir(join(forgedTree, '.git'), { recursive: true });

  const legacyDirtyId = randomUUID();
  const legacyDirtyTree = join(worktreesRoot, legacyDirtyId);
  await mkdir(legacyDirtyTree, { recursive: true });
  await writeFile(join(legacyDirtyTree, 'stray.txt'), 'keep');

  const makeEntry = (id, worktree, worktreePrepared) => ({
    id, command: 'custom', preview: 'custom', state: 'failed',
    startedAt: Date.now() - 1000, endedAt: Date.now(),
    subagent: {
      agent: 'custom', repo: root, requestedCwd: root, cwd: worktree, worktree,
      branch: 'workspace/subagent-' + id, base,
      ...(worktreePrepared !== undefined && { worktreePrepared }),
    },
  });
  for (const [id, tree, prep] of [
    [partialId, partialTree, false],
    [detachedId, detachedTree, false],
    [forgedId, forgedTree, false],
    [legacyDirtyId, legacyDirtyTree, undefined],
  ]) {
    await writeFile(join(jobsDir, id + '.json'), JSON.stringify(makeEntry(id, tree, prep)));
  }

  const ws = await openWorkspace({
    root, jobsDir, allowSubagent: true, subagentCustomCommand: JSON.stringify(custom),
  });
  area.after(() => ws.dispose());
  const call = use(ws);

  const partialRes = await call({ action: 'cleanup', id: partialId });
  assert.equal(partialRes.cleaned, true);
  assert.equal(partialRes.branchRetained, false);
  assert.equal(existsSync(partialTree), false);
  assert.equal(git(root, 'branch', '--list', 'workspace/subagent-' + partialId), '');

  const detachedRes = await call({ action: 'cleanup', id: detachedId });
  assert.equal(detachedRes.cleaned, true);
  assert.equal(detachedRes.branchRetained, false);
  assert.equal(existsSync(detachedTree), false);
  assert.equal(git(root, 'branch', '--list', 'workspace/subagent-' + detachedId), '');
  assert.equal(git(root, 'worktree', 'list', '--porcelain').includes(detachedId), false);

  await assert.rejects(call({ action: 'cleanup', id: forgedId }), /WORKTREE_OWNERSHIP/);
  assert.equal(existsSync(join(forgedTree, '.git')), true);

  await assert.rejects(call({ action: 'cleanup', id: legacyDirtyId }), /WORKTREE_OWNERSHIP/);
  assert.equal(existsSync(join(legacyDirtyTree, 'stray.txt')), true);
});

test('invalid cwd and uncommitted subdirectory fail with clear errors and roll back worktrees', async t => {
  const { root, jobsDir, call, finish } = await harness(t);
  await writeFile(join(root, 'plain.txt'), 'not a directory');

  for (const badCwd of ['missing-dir', 'plain.txt', join('plain.txt', 'nested')]) {
    await assert.rejects(call(launch('edit', { cwd: badCwd })), /WORKSPACE_CWD_NOT_FOUND/);
  }
  assert.deepEqual((await call({ action: 'list' })).subagents, []);

  git(root, 'init', '-q', '-b', 'main');
  git(root, 'commit', '--allow-empty', '-qm', 'base');
  const uncommitted = join(root, 'uncommitted-sub');
  await mkdir(uncommitted);
  await writeFile(join(uncommitted, 'draft.txt'), 'unstaged');

  for (const isolateWorktree of [undefined, true]) {
    const receipt = await finish((await call(launch('edit', { cwd: 'uncommitted-sub', isolateWorktree }))).jobId);
    assert.equal(receipt.state, 'failed');
    assert.match(receipt.error, /WORKSPACE_SUBAGENT_CWD_NOT_IN_HEAD/);
    assert.equal(receipt.worktree, null);
    assert.equal(receipt.branch, null);
    assert.equal(receipt.cleaned, true);
    assert.equal(existsSync(join(uncommitted, 'tracked.txt')), false);
    assert.equal(git(root, 'branch', '--list', 'workspace/subagent-*'), '');
    assert.deepEqual(await readdir(join(jobsDir, 'worktrees')).catch(() => []), []);
    assert.equal((await call({ action: 'cleanup', id: receipt.jobId })).cleaned, true);
  }

  const shared = await finish((await call(launch('edit', { cwd: 'uncommitted-sub', isolateWorktree: false }))).jobId);
  assert.equal(shared.state, 'completed');
  assert.equal(await readFile(join(uncommitted, 'tracked.txt'), 'utf8'), 'edited\n');
});

test('malformed PATH entries (including ELOOP) and trailing-comma subagentAllowedAgents work cleanly', async t => {
  const defaults = world.defaults();
  assert.doesNotThrow(() => world.preflight({ cfg: { ...defaults, subagentAllowedAgents: 'codex, ' } }));
  assert.doesNotThrow(() => world.preflight({ cfg: { ...defaults, subagentAllowedAgents: ' , ' } }));
  assert.throws(() => world.preflight({ cfg: { ...defaults, subagentAllowedAgents: 'codex, foo' } }), /subagentAllowedAgents/);

  const { root } = tempArea(t);
  const notADir = join(root, 'regular-file-on-path');
  await writeFile(notADir, 'not a dir');
  const missingDir = join(root, 'does-not-exist');
  const validBin = join(root, 'valid-bin');
  await mkdir(validBin);
  const win = process.platform === 'win32';
  for (const name of ['codex', 'claude']) {
    const shim = win ? `@"${process.execPath}" "${mock}" ${name} %*\r\n` :
      `#!/bin/sh\nexec "${process.execPath}" "${mock}" ${name} "$@"\n`;
    await writeFile(join(validBin, name + (win ? '.cmd' : '')), shim, { mode: 0o755 });
  }
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'));

  const commaHarness = await harness(t, {
    processEnv: { ...baseEnv, PATH: [notADir, missingDir, validBin].join(delimiter) },
    subagentAllowedAgents: 'codex, ',
  });
  assert.deepEqual((await commaHarness.call({ action: 'detect' })).agents, [
    { agent: 'codex', path: join(validBin, 'codex' + (win ? '.cmd' : '')) },
  ]);
  await assert.rejects(commaHarness.call(launch('x', { agent: 'claude' })), /WORKSPACE_SUBAGENT_NOT_ALLOWED/);

  if (process.platform !== 'win32') {
    const eloopDir = join(root, 'eloop-bin');
    await mkdir(eloopDir);
    await symlink(join(eloopDir, 'codex'), join(eloopDir, 'codex'));
    const loopHarness = await harness(t, {
      processEnv: { ...baseEnv, PATH: [eloopDir, notADir, missingDir, validBin].join(delimiter) },
      subagentAllowedAgents: ['codex', 'claude'],
    });
    assert.deepEqual((await loopHarness.call({ action: 'detect' })).agents, [
      { agent: 'codex', path: join(validBin, 'codex') },
      { agent: 'claude', path: join(validBin, 'claude') },
    ]);
  }
});

test('opencode probe timeout exits fast instead of hanging for default 30m task timeout', async t => {
  assert.ok(LIMITS.probeTimeoutMs > 0 && LIMITS.probeTimeoutMs < LIMITS.timeoutMs.defaultSubagent);
  assert.equal(agentAdapters().get('opencode') !== undefined, true);

  const { root } = tempArea(t);
  const bin = join(root, 'bin');
  await mkdir(bin);
  const hangScript = join(root, 'hang-opencode.mjs');
  const marker = join(root, 'probe.pid');
  await writeFile(hangScript, `
    import { writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const mode = process.env.PROBE_HANG_MODE || 'help';
    if ((mode === 'help' && args.includes('--help')) || (mode === 'version' && args[0] === '--version')) {
      writeFileSync(${JSON.stringify(marker)}, String(process.pid));
      setInterval(() => {}, 60000);
    } else if (args.includes('--help')) {
      console.log('opencode run [message..]');
      process.exit(0);
    }
  `);
  const win = process.platform === 'win32';
  const shim = win ? `@"${process.execPath}" "${hangScript}" %*\r\n` :
    `#!/bin/sh\nexec "${process.execPath}" "${hangScript}" "$@"\n`;
  await writeFile(join(bin, 'opencode' + (win ? '.cmd' : '')), shim, { mode: 0o755 });
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'));

  for (const mode of ['help', 'version']) {
    await rm(marker, { force: true });
    const h = await harness(t, {
      processEnv: { ...baseEnv, PATH: bin, PROBE_HANG_MODE: mode },
      subagentAllowedAgents: ['opencode'],
      subagentDefaultTimeoutMs: LIMITS.timeoutMs.defaultSubagent,
      probeTimeoutMs: win ? 1500 : 250,
    });
    const startedAt = Date.now();
    const { jobId } = await h.call({ action: 'spawn', agent: 'opencode', prompt: 'hello', isolateWorktree: false });
    const receipt = await h.finish(jobId);
    const elapsed = Date.now() - startedAt;
    const maxElapsed = win ? 10000 : 5000;
    assert.ok(elapsed < maxElapsed, `Expected ${mode} probe timeout < ${maxElapsed}ms, got ${elapsed}ms`);
    assert.equal(receipt.state, 'failed');
    assert.match(receipt.error, /WORKSPACE_SUBAGENT_OPENCODE_VERSION: probe timed out/);
    const pid = Number(await readFile(marker, 'utf8'));
    await t.waitFor(async () => {
      try { process.kill(pid, 0); }
      catch (err) { assert.equal(err.code, 'ESRCH'); return; }
      if (process.platform === 'linux') assert.match(await readFile('/proc/' + pid + '/stat', 'utf8'), /\) Z /);
      else assert.fail('hanging opencode probe child is still alive');
    }, { timeout: 5000 });
  }
});

test('cleanup recovers worktrees left locked=initializing by SIGKILL during prepare (with and without .git)', async t => {
  const { root, jobsDir, call, dispose } = await harness(t);
  git(root, 'init', '-q', '-b', 'main');
  await writeFile(join(root, 'a.txt'), 'v1\n');
  git(root, 'add', 'a.txt');
  git(root, 'commit', '-qm', 'base');
  const base = git(root, 'rev-parse', 'HEAD');
  const worktreesRoot = join(jobsDir, 'worktrees');
  await mkdir(worktreesRoot, { recursive: true });
  await dispose();

  for (const dropGitFile of [false, true]) {
    const id = randomUUID();
    const branch = 'workspace/subagent-' + id;
    const tree = join(worktreesRoot, id);
    git(root, 'worktree', 'add', '-b', branch, '--', tree, base);
    await writeFile(join(root, '.git', 'worktrees', id, 'locked'), 'initializing\n');
    if (dropGitFile) await rm(join(tree, '.git'), { force: true });
    await writeFile(join(jobsDir, `${id}.json`), JSON.stringify({
      id, command: 'custom', preview: 'custom', state: 'cancelled',
      startedAt: Date.now() - 1000, endedAt: Date.now(),
      subagent: {
        agent: 'custom', repo: root, requestedCwd: root, cwd: tree, worktree: tree,
        branch, base, worktreePrepared: false,
      },
    }));

    const h2 = await harness(t, { root, jobsDir });
    const res = await h2.call({ action: 'cleanup', id });
    assert.equal(res.cleaned, true);
    assert.equal(res.branchRetained, false);
    assert.equal(existsSync(tree), false);
    assert.equal(git(root, 'branch', '--list', branch), '');
    assert.doesNotMatch(git(root, 'worktree', 'list', '--porcelain'), new RegExp(id));
    await h2.dispose();
  }
  assert.ok(call);
});

test('silent subagent emits neutral workspace.subagent stall wakeup, exposes idleMs/stalled on read, and completes/cancels cleanly', async t => {
  const area = tempArea(t);
  const root = await realpath(await mkdir(join(area.root, 'repo'), { recursive: true }));
  const jobsDir = join(area.root, 'jobs');
  const script = join(area.root, 'silent-agent.mjs');
  await writeFile(script, `
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    const task = readFileSync(0, 'utf8');
    if (task === 'hold-until-file') {
      const doneFile = ${JSON.stringify(join(root, 'release-agent'))};
      const timer = setInterval(() => {
        if (existsSync(doneFile)) {
          clearInterval(timer);
          process.stdout.write('agent-finished');
        }
      }, 20);
    } else {
      writeFileSync(${JSON.stringify(join(root, 'hold.pid'))}, String(process.pid));
      setInterval(() => {}, 60000);
    }
  `);

  const events = [];
  const ctx = {
    botDir: root,
    dataDir: area.root,
    cfg: {
      mode: 'danger-full-access',
      allowExecute: true,
      allowSubagent: true,
      jobsDir,
      idleAlertMs: 150,
      subagentCustomCommand: JSON.stringify([process.execPath, script]),
    },
  };
  const instance = world.create(ctx);
  const host = {
    store: { async range() { return []; } },
    async pushEvent(event) { events.push(event); return { cursor: events.length }; },
  };
  await instance.start(host);
  area.after(() => instance.stop());

  const subTool = args => instance.tools().find(s => s.name === tool).handler(args).then(JSON.parse);

  // 1) Silent run triggers stall alert, read exposes idleMs/stalled, releasing completes with final event
  const first = await subTool(launch('hold-until-file', { isolateWorktree: false }));
  await t.waitFor(() => assert.ok(events.some(e => e.meta.jobId === first.subagentId && e.meta.stalled === true)), { timeout: 10000 });
  const stallEv = events.find(e => e.meta.jobId === first.subagentId && e.meta.stalled === true);
  assert.equal(stallEv.type, 'workspace.subagent');
  assert.equal(stallEv.senderKey, `workspace.subagent:${first.subagentId}:stalled:1`);
  assert.deepEqual(
    { jobId: stallEv.meta.jobId, subagentId: stallEv.meta.subagentId, agent: stallEv.meta.agent, state: stallEv.meta.state, stalled: stallEv.meta.stalled },
    { jobId: first.subagentId, subagentId: first.subagentId, agent: 'custom', state: 'running', stalled: true },
  );
  assert.ok(stallEv.meta.idleMs >= 150);
  assert.match(stallEv.text, /Coding agent custom .* is still running with no new output for .* Check workspace_subagent if needed\./);
  assert.doesNotMatch(stallEv.text, /\b(hung|stuck|dead|kill|cancel|abort|failed)\b/i);

  const runningRead = await subTool({ action: 'read', id: first.subagentId });
  assert.equal(runningRead.state, 'running');
  assert.equal(runningRead.stalled, true);
  assert.ok(runningRead.idleMs >= 150);

  await writeFile(join(root, 'release-agent'), 'go');
  await t.waitFor(() => assert.ok(events.some(e => e.meta.jobId === first.subagentId && e.meta.state === 'completed')), { timeout: 10000 });
  const doneEv = events.find(e => e.meta.jobId === first.subagentId && e.meta.state === 'completed');
  assert.equal(doneEv.senderKey, `workspace.subagent:${first.subagentId}`);
  const doneRead = await subTool({ action: 'read', id: first.subagentId });
  assert.equal(doneRead.state, 'completed');
  assert.equal(doneRead.stalled, undefined);
  assert.equal(doneRead.idleMs, undefined);
  assert.equal(doneRead.outputTail, 'agent-finished');

  // 2) Cancelled stalled subagent also delivers terminal cancelled event cleanly
  const second = await subTool(launch('hold-forever', { isolateWorktree: false }));
  await t.waitFor(() => assert.ok(events.some(e => e.meta.jobId === second.subagentId && e.meta.stalled === true)), { timeout: 10000 });
  await subTool({ action: 'cancel', id: second.subagentId });
  await t.waitFor(() => assert.ok(events.some(e => e.meta.jobId === second.subagentId && e.meta.state === 'cancelled')), { timeout: 10000 });
  const cancelledEv = events.find(e => e.meta.jobId === second.subagentId && e.meta.state === 'cancelled');
  assert.equal(cancelledEv.senderKey, `workspace.subagent:${second.subagentId}`);
});
