import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { makeWorkspace, tempArea } from '../test-support/workspace.mjs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CommandJobs } from '../src/runtime/command-jobs.mjs';
import { openWorkspace } from '../src/runtime/index.mjs';
import world from '../src/world.mjs';

const until = (t, condition) => t.waitFor(() => assert.ok(condition()), { interval: 10, timeout: 10000 });

test('queue failure retains completion, restart retries the same ID without executing the command again', async t => {
  const { root: dir, after } = tempArea(t);
  const errors = [];
  let executions = 0;
  const first = new CommandJobs({ directory: dir, notify: () => false, onError: error => errors.push(error) });
  after(() => first.close());
  const receipt = await first.run({ command: 'node', preview: 'node -v' }, 0, undefined, () => {
    executions++;
    return { code: 0, output: 'ok' };
  });
  await until(t, () => errors.length);
  assert.equal(first.operate({ action: 'read', id: receipt.id }).state, 'completed');
  await first.close();
  const delivered = [];
  const next = new CommandJobs({
    directory: dir,
    notify: (entry, { retry }) => { delivered.push({ id: entry.id, retry }); },
  });
  after(() => next.close());
  await until(t, () => delivered.length);
  assert.equal(next.operate({ action: 'read', id: receipt.id }).result.output, 'ok');
  await next.close();
  assert.deepEqual(delivered, [{ id: receipt.id, retry: true }]);
  assert.equal(executions, 1);
  const saved = JSON.parse(readFileSync(join(dir, receipt.id + '.json'), 'utf8'));
  assert.equal(saved.noticeAttempts, undefined);
  const replayed = [];
  const final = new CommandJobs({ directory: dir, notify: entry => { replayed.push(entry.id); } });
  after(() => final.close());
  assert.equal(final.operate({ action: 'list' }).jobs.length, 1);
  await sleep(20);
  await final.close();
  assert.deepEqual(replayed, []);
});

test('old terminal receipts remain readable and are not replayed; interrupted intent wakes exactly this consumer', async t => {
  const { root: dir, after } = tempArea(t);
  const now = Date.now();
  const legacy = {
    id: randomUUID(), command: 'node', preview: 'node a.js',
    state: 'completed', startedAt: now - 2000, endedAt: now - 1000, result: { code: 0 },
  };
  const orphan = { id: randomUUID(), command: 'node', preview: 'node b.js', state: 'running', startedAt: now - 1500 };
  for (const entry of [legacy, orphan]) writeFileSync(join(dir, entry.id + '.json'), JSON.stringify(entry));
  const seen = [];
  const jobs = new CommandJobs({
    directory: dir,
    notify: (entry, options) => { seen.push([entry.id, entry.state, options.retry]); },
  });
  after(() => jobs.close());
  assert.deepEqual(jobs.operate({ action: 'read', id: legacy.id }).result, legacy.result);
  const legacyByteField = 'sinceOutputBytes';
  for (const { id } of [legacy, orphan]) {
    // Legacy byte-offset argument is silently ignored without error
    const read = jobs.operate({ action: 'read', id, [legacyByteField]: 0 });
    assert.equal(read.newOutputBytes, undefined);
  }
  await until(t, () => seen.length);
  await jobs.close();
  assert.deepEqual(seen, [[orphan.id, 'unknown-after-restart', false]]);
});

test('independent sessions cannot rewrite a live owner; process exit releases the lease', async t => {
  const { root: dir, after } = tempArea(t);
  const jobs = new CommandJobs({ directory: dir });
  const { promise: work, resolve: finish } = Promise.withResolvers();
  after(async () => { finish({ code: 0 }); await jobs.close(); });
  const receipt = await jobs.run({ command: 'node', preview: 'node' }, 0, undefined, () => work);
  const moduleUrl = new URL('../src/runtime/command-jobs.mjs', import.meta.url).href;
  const probe = `import {CommandJobs} from ${JSON.stringify(moduleUrl)};try { new CommandJobs({directory: process.argv[1]}); } catch(e){console.error(e.message);process.exit(20);}`;
  const locked = spawnSync(process.execPath, ['--input-type=module', '-e', probe, dir], { encoding: 'utf8' });
  assert.equal(locked.status, 20);
  assert.match(locked.stderr, /WORKSPACE_JOB_DIRECTORY_IN_USE/);
  assert.equal(jobs.operate({ action: 'read', id: receipt.id }).state, 'running');
  finish({ code: 0 });
  await jobs.close();
  assert.equal(spawnSync(process.execPath, ['--input-type=module', '-e', probe, dir]).status, 0);
  const free = new CommandJobs({ directory: dir });
  await Promise.all([free.close(), free.close()]);
});

test('inline execution cleans provisional receipts and observes max wait contract', async t => {
  const jobs = new CommandJobs({ directory: tempArea(t).root });
  assert.deepEqual(await jobs.run({ command: 'node' }, 1000, undefined, async () => ({ code: 0 })), { code: 0 });
  await assert.rejects(jobs.run({ command: 'node' }, 1000, undefined, async () => { throw new Error('boom'); }), /boom/);
  assert.deepEqual(jobs.operate({ action: 'list' }), { jobs: [] });
  await assert.rejects(jobs.run({ command: 'node' }, -1, undefined, () => assert.fail()), /INVALID_WAIT_MS/);
  await jobs.close();
  await assert.rejects(jobs.run({ command: 'node' }, 0, undefined, () => assert.fail()), /WORKSPACE_CLOSED/);
});

test('running job receipt reports live outputBytes and outputTail and preserves outputBytes at completion', async t => {
  const { root: directory, after } = tempArea(t);
  const notified = [];
  const jobs = new CommandJobs({ directory, notify: job => notified.push(job.id) });
  const { promise: work, resolve: finish } = Promise.withResolvers();
  let restored;
  after(async () => {
    finish({ code: 0 });
    await jobs.close();
    await restored?.close();
  });
  let emit;
  const started = await jobs.run({ command: 'test', preview: 'test-cmd' }, 0, undefined, (_signal, onChunk) => {
    emit = onChunk;
    return work;
  });
  const id = started.id;
  assert.equal(started.outputBytes, 0);
  assert.equal(started.outputTail, '');
  assert.equal(started.notifyOnCompletion, true);
  assert.match(started.hint, /workspace\.job/);

  const saved = readFileSync(join(directory, id + '.json'), 'utf8');
  emit(Buffer.from('hello '));
  emit(Buffer.from('world!'));
  const live = jobs.operate({ action: 'read', id });
  assert.equal(live.outputBytes, 12);
  assert.equal(live.outputTail, 'hello world!');
  assert.equal(readFileSync(join(directory, id + '.json'), 'utf8'), saved);

  finish({ code: 0, output: 'done' });
  await until(t, () => notified.includes(id));
  const doneReceipt = jobs.operate({ action: 'read', id });
  assert.equal(doneReceipt.result.output, 'done');
  assert.equal(doneReceipt.outputBytes, 12);
  await jobs.close();
  restored = new CommandJobs({ directory });
  assert.equal(restored.operate({ action: 'read', id }).outputBytes, 12);
});

test('native command progress counts both output streams beyond the retained output limit', async t => {
  const { root: directory, ws: workspace, invoke: use } = await makeWorkspace(t, {
    durable: true, processEnv: { ...process.env, TINA_WORKSPACE_ISOLATE_SCOPE: '1', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent-bus' },
  });
  const marker = join(directory, 'release');
  const script = `process.stdout.write('你'.repeat(22000));
    process.stderr.write('x'.repeat(7));
    const fs=require('node:fs');
    const timer=setInterval(()=>{if(fs.existsSync(process.argv[1])) clearInterval(timer)},20);`;
  const started = await use('workspace_run', {
    command: process.execPath,
    args: ['-e', script, marker],
    waitMs: 0,
    timeoutMs: 10000,
  });
  assert.equal(started.notifyOnCompletion, false);
  assert.doesNotMatch(started.hint, /will wake|will notify|await.*event/i);
  const read = () => workspace.jobs.operate({ action: 'read', id: started.id });
  await until(t, () => read().outputBytes === 66007);
  assert.equal(read().state, 'running');
  assert.ok(read().outputTail.endsWith('xxxxxxx'));
  writeFileSync(marker, '');
  await until(t, () => read().state === 'completed');
  const completed = await use('workspace_job', { action: 'read', id: started.id, sinceOutputBytes: 0 });
  assert.equal(completed.result.truncated, true);
  assert.equal(completed.outputBytes, 66007);
});

test('T-job-1: running job shows live outputTail and transitions to cancelled on cancel', async t => {
  const { ws, run, job } = await makeWorkspace(t, { durable: true });

  const started = await run({
    command: process.execPath,
    args: ['-e', 'console.log("tick"); setInterval(() => console.log("tick"), 50);'],
    waitMs: 0,
  });
  await until(t, () => {
    const r = ws.jobs.operate({ action: 'read', id: started.id });
    return r.state === 'running' && r.outputTail.includes('tick');
  });
  const runningView = await job({ action: 'read', id: started.id });
  assert.equal(runningView.state, 'running');
  assert.match(runningView.outputTail, /tick/);

  const cancelRes = await job({ action: 'cancel', id: started.id });
  assert.equal(cancelRes.cancellationRequested, true);
  await until(t, () => ws.jobs.operate({ action: 'read', id: started.id }).state === 'cancelled');
  assert.equal((await job({ action: 'read', id: started.id })).state, 'cancelled');
});

test('T-job-2: reading a completed job multiple times returns identical output without double truncation', async t => {
  const { ws, run, job } = await makeWorkspace(t, { durable: true });

  const started = await run({
    command: process.execPath,
    args: ['-e', 'process.stdout.write("HEAD-" + "A".repeat(40000) + "-TAIL")'],
    waitMs: 0,
  });
  await until(t, () => ws.jobs.operate({ action: 'read', id: started.id }).state === 'completed');

  const firstRead = await job({ action: 'read', id: started.id });
  const secondRead = await job({ action: 'read', id: started.id });
  assert.equal(firstRead.result.truncated, true);
  assert.equal(firstRead.result.output, secondRead.result.output);
  const markers = [...secondRead.result.output.matchAll(/\[… \d+ bytes omitted …\]/g)];
  assert.equal(markers.length, 1);
});

test('T-job-3: workspace_job list includes preview on every item', async t => {
  const { ws, run, job } = await makeWorkspace(t, { durable: true });

  const started = await run({ script: 'echo preview-marker-123', waitMs: 0 });
  await until(t, () => ws.jobs.operate({ action: 'read', id: started.id }).state === 'completed');

  const listed = await job({ action: 'list' });
  assert.equal(listed.jobs.length, 1);
  assert.match(listed.jobs[0].preview, /echo preview-marker-123/);
});

test('T-job-4: dispose persists running job as interrupted and reopening same jobsDir delivers notice cleanly', async t => {
  const { root: dir, after } = tempArea(t);
  const jobsDir = join(dir, 'jobs');
  const ws1 = await openWorkspace({ root: dir, jobsDir });
  after(() => ws1.dispose());
  const run1 = args => ws1.handlers.get('workspace_run')(args).then(JSON.parse);

  const started = await run1({
    command: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'],
    waitMs: 0,
  });
  await ws1.dispose();

  const saved = JSON.parse(readFileSync(join(jobsDir, `${started.id}.json`), 'utf8'));
  assert.equal(saved.state, 'interrupted');

  const notices = [];
  const ws2 = await openWorkspace({
    root: dir,
    jobsDir,
    onJobComplete(entry) { notices.push(entry); },
  });
  after(() => ws2.dispose());

  await until(t, () => notices.length === 1);
  assert.equal(notices[0].id, started.id);
  assert.equal(notices[0].state, 'interrupted');
});

test('T-job-5: without notify, completing 60 background jobs prunes retained records to <= 48', async t => {
  const { root: dir, after } = tempArea(t);
  const jobs = new CommandJobs({ directory: dir });
  after(() => jobs.close());

  for (let i = 0; i < 60; i++) {
    await jobs.run({ command: 'node', preview: `job-${i}` }, 0, undefined, async () => ({ code: 0 }));
  }
  await until(t, () => jobs.operate({ action: 'list' }).jobs.every(j => j.state === 'completed'));

  const listed = jobs.operate({ action: 'list' }).jobs;
  assert.ok(listed.length <= 48, `Expected <= 48 retained jobs, got ${listed.length}`);
  const jsonFiles = readdirSync(dir).filter(name => name.endsWith('.json'));
  assert.ok(jsonFiles.length <= 48, `Expected <= 48 json files on disk, got ${jsonFiles.length}`);
});

test('T-job-6: restore cleans orphan *.json.tmp and prune enforces hard count/age caps even with pending noticeAttempts', async t => {
  const { root: dir, after } = tempArea(t);
  const orphanTmp = join(dir, `${randomUUID()}.json.tmp`);
  writeFileSync(orphanTmp, '{"partial":true');

  const now = Date.now();
  const expiredUndelivered = {
    id: randomUUID(),
    command: 'node',
    preview: 'expired-undelivered',
    state: 'completed',
    startedAt: now - 10 * 86400_000,
    endedAt: now - 9 * 86400_000,
    noticeAttempts: 5,
    result: { code: 0 },
  };
  writeFileSync(join(dir, `${expiredUndelivered.id}.json`), JSON.stringify(expiredUndelivered));

  // Notify always fails, so noticeAttempts stays defined on every finished job
  const errors = [];
  const jobs = new CommandJobs({
    directory: dir,
    maxRetained: 10,
    maxAgeMs: 7 * 86400_000,
    notify: () => false,
    onError: err => errors.push(err),
  });
  after(() => jobs.close());

  // 1) Orphan .json.tmp and expired undelivered job were cleaned during restore()
  assert.equal(existsSync(orphanTmp), false);
  assert.equal(existsSync(join(dir, `${expiredUndelivered.id}.json`)), false);
  assert.throws(() => jobs.operate({ action: 'read', id: expiredUndelivered.id }), /JOB_NOT_FOUND/);

  // 2) Start 15 jobs chronologically while notify persistently fails -> oldest 5 must be evicted
  const createdIds = [];
  for (let i = 0; i < 15; i++) {
    const receipt = await jobs.run({ command: 'node', preview: `stuck-${i}` }, 0, undefined, async () => ({ code: 0 }));
    createdIds.push(receipt.id);
    await until(t, () => jobs.operate({ action: 'read', id: receipt.id }).state === 'completed');
    await sleep(2);
  }

  const remaining = jobs.operate({ action: 'list' }).jobs;
  assert.equal(remaining.length, 10);
  const remainingIds = new Set(remaining.map(j => j.id));
  // Oldest 5 evicted, newest 10 retained
  for (const evictedId of createdIds.slice(0, 5)) {
    assert.equal(remainingIds.has(evictedId), false);
    assert.equal(existsSync(join(dir, `${evictedId}.json`)), false);
  }
  for (const keptId of createdIds.slice(5)) {
    assert.equal(remainingIds.has(keptId), true);
  }
  const diskJsonFiles = readdirSync(dir).filter(name => name.endsWith('.json'));
  assert.equal(diskJsonFiles.length, 10);
});

test('interrupting an inline wait detaches the live command and delivers its eventual result', async t => {
  const { root, after } = tempArea(t);
  const started = Promise.withResolvers();
  const done = Promise.withResolvers();
  const notices = [];
  const jobs = new CommandJobs({ directory: root, notify: ({ id }) => notices.push(id) });
  after(async () => { done.resolve({ code: 0 }); await jobs.close(); });
  const caller = new AbortController();
  const waiting = jobs.run({ command: 'unit' }, 60000, caller.signal, ownSignal => {
    started.resolve(ownSignal);
    return done.promise;
  });
  const ownSignal = await started.promise;
  caller.abort();
  const receipt = await waiting;
  assert.equal(receipt.state, 'running');
  assert.equal(ownSignal.aborted, false);
  done.resolve({ code: 23 });
  await until(t, () => notices.includes(receipt.id));
  assert.equal(jobs.operate({ action: 'read', id: receipt.id }).state, 'failed');
  assert.deepEqual(notices, [receipt.id]);
});

test('acknowledging a pruned notice cannot recreate its on-disk receipt', async t => {
  const { root, after } = tempArea(t);
  const pending = Promise.withResolvers();
  const notices = [];
  const jobs = new CommandJobs({ directory: root, maxRetained: 1, notify: async ({ id }) => {
    notices.push(id);
    if (notices.length === 1) await pending.promise;
  } });
  after(async () => { pending.resolve(); await jobs.close(); });
  const run = () => jobs.run({ command: 'unit' }, 0, undefined, () => ({ code: 0 }));
  const first = await run();
  await until(t, () => notices.length);
  await until(t, () => Date.now() > jobs.operate({ action: 'read', id: first.id }).endedAt);
  const second = await run();
  await until(t, () => jobs.operate({ action: 'list' }).jobs.length === 1);
  pending.resolve();
  await until(t, () => notices.includes(second.id));
  await jobs.close();
  assert.equal(existsSync(join(root, first.id + '.json')), false);
  const restored = new CommandJobs({ directory: root });
  after(() => restored.close());
  assert.deepEqual(restored.operate({ action: 'list' }).jobs.map(job => job.id), [second.id]);
});

test('shutdown before spawn persists an interrupted receipt for the next owner', async t => {
  const { root, after } = tempArea(t);
  const jobs = new CommandJobs({ directory: root });
  const start = jobs.run({ command: 'unit' }, 0, undefined, signal => {
    signal.throwIfAborted();
    assert.fail('work should have been interrupted before spawn');
  });
  await jobs.close();
  const { id } = await start;
  const restored = new CommandJobs({ directory: root });
  after(() => restored.close());
  const entry = restored.operate({ action: 'read', id });
  assert.equal(entry.state, 'interrupted');
  assert.equal(entry.result.reason, 'aborted');
});

test('subagent prune protects uncleaned worktrees while enforcing maxRetained/maxAgeMs on worktree-free and cleaned subagents', async t => {
  const { root: dir, after } = tempArea(t);
  const now = Date.now();
  const uncleanedId = randomUUID();
  const cleanedId = randomUUID();
  const expiredNoTreeId = randomUUID();
  const pinnedRecord = {
    id: uncleanedId, command: 'codex', preview: 'codex', state: 'completed',
    startedAt: now - 10 * 86400_000, endedAt: now - 9 * 86400_000, noticeAttempts: 4,
    subagent: { agent: 'codex', worktree: join(dir, 'worktrees', uncleanedId), cleaned: false },
  };
  const cleanedRecord = {
    id: cleanedId, command: 'codex', preview: 'codex', state: 'completed',
    startedAt: now - 10 * 86400_000, endedAt: now - 9 * 86400_000, noticeAttempts: 4,
    subagent: { agent: 'codex', worktree: join(dir, 'worktrees', cleanedId), cleaned: true },
  };
  const expiredNoTree = {
    id: expiredNoTreeId, command: 'codex', preview: 'codex', state: 'failed',
    startedAt: now - 10 * 86400_000, endedAt: now - 9 * 86400_000, noticeAttempts: 4,
    subagent: { agent: 'codex', worktree: null },
  };
  for (const record of [pinnedRecord, cleanedRecord, expiredNoTree]) {
    writeFileSync(join(dir, `${record.id}.json`), JSON.stringify(record));
  }

  const jobs = new CommandJobs({
    directory: dir, maxRetained: 3, maxAgeMs: 7 * 86400_000,
    notify: () => false, onError: () => {},
  });
  after(() => jobs.close());

  assert.equal(existsSync(join(dir, `${uncleanedId}.json`)), true);
  assert.equal(existsSync(join(dir, `${cleanedId}.json`)), false);
  assert.equal(existsSync(join(dir, `${expiredNoTreeId}.json`)), false);

  const created = [];
  for (let i = 0; i < 5; i++) {
    const started = await jobs.run(
      { command: 'codex', preview: `sub-${i}`, subagent: { agent: 'codex', worktree: null } },
      0, undefined, async () => ({ code: 0 }),
    );
    created.push(started.id);
    await until(t, () => jobs.operate({ action: 'read', id: started.id }, 'subagent').state === 'completed');
    await sleep(2);
  }

  const listedIds = new Set(jobs.operate({ action: 'list' }, 'subagent').jobs.map(j => j.id));
  assert.equal(listedIds.has(uncleanedId), true);
  for (const oldId of created.slice(0, 2)) {
    assert.equal(listedIds.has(oldId), false);
    assert.equal(existsSync(join(dir, `${oldId}.json`)), false);
  }
  for (const keptId of created.slice(2)) {
    assert.equal(listedIds.has(keptId), true);
  }
  assert.equal(listedIds.size, 4); // 1 pinned worktree + 3 retained worktree-free subagents
});

test('v2.0.2 jobsDir records load cleanly into v2.1.0, stay isolated from subagents, and deliver workspace.job notices', async t => {
  const { root, after } = tempArea(t);
  const botDir = join(root, 'bot');
  const dataDir = join(root, 'data');
  const jobsDir = join(dataDir, 'workspace-jobs');
  mkdirSync(botDir, { recursive: true });
  mkdirSync(jobsDir, { recursive: true });

  const now = Date.now();
  const completedId = randomUUID();
  const retryingId = randomUUID();
  const runningId = randomUUID();
  const legacyRecords = [
    {
      id: completedId, command: 'node', preview: 'node done.js', state: 'completed',
      startedAt: now - 5000, endedAt: now - 4000, code: 0, outputBytes: 7,
      result: { code: 0, output: 'v202-ok', truncated: false },
    },
    {
      id: retryingId, command: 'node', preview: 'node retry.js', state: 'failed',
      startedAt: now - 3000, endedAt: now - 2000, code: 2, outputBytes: 8, noticeAttempts: 1,
      result: { code: 2, output: 'v202-err', truncated: false },
    },
    {
      id: runningId, command: 'node', preview: 'node running.js', state: 'running',
      startedAt: now - 1000,
    },
  ];
  for (const entry of legacyRecords) {
    writeFileSync(join(jobsDir, `${entry.id}.json`), JSON.stringify(entry));
  }

  const events = [];
  const queries = [];
  const instance = world.create({
    botDir,
    dataDir,
    cfg: { mode: 'danger-full-access', allowExecute: true, allowSubagent: true },
  });
  const host = {
    store: {
      async range(q) { queries.push(q); return []; },
    },
    async pushEvent(event) { events.push(event); return { cursor: events.length }; },
  };
  await instance.start(host);
  after(() => instance.stop());

  const callTool = async (name, args) => JSON.parse(await instance.tools().find(s => s.name === name).handler(args));
  const listed = await callTool('workspace_job', { action: 'list' });
  assert.deepEqual(listed.jobs.map(j => j.id), [runningId, retryingId, completedId]);
  assert.deepEqual(await callTool('workspace_subagent', { action: 'list' }), { subagents: [] });

  const readDone = await callTool('workspace_job', { action: 'read', id: completedId });
  assert.equal(readDone.state, 'completed');
  assert.equal(readDone.code, 0);
  assert.equal(readDone.outputBytes, 7);
  assert.equal(readDone.outputTail, undefined);
  assert.equal(readDone.result.output, 'v202-ok');

  await until(t, () => events.length === 2);
  assert.ok(events.every(e => e.type === 'workspace.job'));
  const retryEvent = events.find(e => e.meta.jobId === retryingId);
  const interruptedEvent = events.find(e => e.meta.jobId === runningId);
  assert.equal(retryEvent.meta.state, 'failed');
  assert.equal(retryEvent.meta.code, 2);
  assert.match(retryEvent.text, /Read its result with workspace_job\./);
  assert.equal(interruptedEvent.meta.state, 'unknown-after-restart');
  assert.deepEqual(queries, [{ source: 'workspace', senderKey: `workspace.job:${retryingId}`, limit: 1 }]);
  await instance.stop();
  assert.equal(JSON.parse(readFileSync(join(jobsDir, `${retryingId}.json`), 'utf8')).noticeAttempts, undefined);
  assert.equal(JSON.parse(readFileSync(join(jobsDir, `${runningId}.json`), 'utf8')).noticeAttempts, undefined);
});

test('newly completed jobs dispatch without inheriting retry backoff from older failing notices', async t => {
  const { root: dir, after } = tempArea(t);
  const blockFirst = Promise.withResolvers();
  const seen = [];
  const jobs = new CommandJobs({
    directory: dir,
    onError: () => {},
    notify: async entry => {
      seen.push(entry.id);
      if (seen.length === 1) {
        await blockFirst.promise;
        return false;
      }
      return true;
    },
  });
  after(async () => { blockFirst.resolve(); await jobs.close(); });
  jobs.retryDelay = 30_000;

  const first = await jobs.run({ command: 'node', preview: 'first' }, 0, undefined, async () => ({ code: 0 }));
  await until(t, () => seen.length === 1);
  const second = await jobs.run({ command: 'node', preview: 'second' }, 0, undefined, async () => ({ code: 0 }));
  await until(t, () => jobs.operate({ action: 'read', id: second.id }).state === 'completed');

  const unblockedAt = Date.now();
  blockFirst.resolve();
  await until(t, () => seen.includes(second.id));
  assert.ok(Date.now() - unblockedAt < 1000, 'fresh job waited behind retry backoff');
  assert.equal(seen[0], first.id);
});

test('store save failure leaves in-memory job record unmutated', async t => {
  const { root: dir, after } = tempArea(t);
  const jobs = new CommandJobs({ directory: dir, onError: () => {} });
  after(() => jobs.close());
  const gate = Promise.withResolvers();
  const started = await jobs.run({ command: 'node', preview: 'fail-save' }, 0, undefined, () => gate.promise);
  writeFileSync(join(dir, `${started.id}.json.tmp`), 'conflict');

  assert.throws(() => jobs.updateSubagent(started.id, { branch: 'bad' }), { code: 'EEXIST' });
  assert.equal(jobs.store.records.get(started.id).subagent, undefined);

  gate.resolve({ code: 0 });
  await until(t, () => !jobs.running.has(started.id));
  assert.equal(jobs.store.records.get(started.id).state, 'running');
});

test('persistent store save failure backs off instead of hot-looping notice delivery', async t => {
  const { root: dir, after } = tempArea(t);
  const id = randomUUID();
  const now = Date.now();
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({
    id, command: 'node', preview: 'stuck-save', state: 'completed',
    startedAt: now - 1000, endedAt: now, code: 0, noticeAttempts: 0,
    result: { code: 0, output: 'ok', truncated: false },
  }));
  let errors = 0;
  let notifies = 0;
  const jobs = new CommandJobs({
    directory: dir,
    onError: () => { errors++; },
    notify: () => { notifies++; return true; },
  });
  after(() => jobs.close());
  writeFileSync(join(dir, `${id}.json.tmp`), 'conflict');

  await sleep(1200);
  await jobs.close();
  assert.ok(errors >= 1 && errors <= 2, `expected 1-2 backed-off save errors in 1.2s, got ${errors}`);
  assert.equal(notifies, 0);
});

test('CommandJobs stall watchdog alerts once per silence, resets on non-empty output, and cleans timers', async t => {
  const { root: dir, after } = tempArea(t);
  const stalls = [];
  const completions = [];
  const jobs = new CommandJobs({
    directory: dir,
    idleAlertMs: 120,
    notify: entry => { completions.push(entry); return true; },
    onStall: snapshot => { stalls.push(snapshot); },
  });
  after(() => jobs.close());

  let emit;
  const work = Promise.withResolvers();
  const started = await jobs.run({ command: 'node', preview: 'silent-worker' }, 0, undefined, (_signal, onChunk) => {
    emit = onChunk;
    return work.promise;
  });
  assert.equal(started.stalled, undefined);
  assert.ok(Number.isInteger(started.idleMs) && started.idleMs >= 0);

  // Empty chunk must not reset silence timer; after idleAlertMs exactly one stall fires
  await sleep(50);
  emit(Buffer.alloc(0));
  await until(t, () => stalls.length === 1);
  assert.equal(stalls[0].id, started.id);
  assert.equal(stalls[0].state, 'running');
  assert.equal(stalls[0].stalled, true);
  assert.equal(stalls[0].stalledCount, 1);
  assert.ok(stalls[0].idleMs >= 120);

  // Remains quiet -> no duplicate stall alerts in the same silent period
  await sleep(160);
  assert.equal(stalls.length, 1);

  const runningRead = jobs.operate({ action: 'read', id: started.id });
  assert.equal(runningRead.stalled, true);
  assert.ok(runningRead.idleMs >= 120);

  // Non-empty output clears stalled flag and re-arms watchdog for a second silent period
  emit(Buffer.from('progress-line\n'));
  const resetRead = jobs.operate({ action: 'read', id: started.id });
  assert.equal(resetRead.stalled, undefined);
  assert.ok(resetRead.idleMs < 120);

  await until(t, () => stalls.length === 2);
  assert.equal(stalls[1].stalledCount, 2);

  // Finishing delivers completion cleanly and clears watchdog
  work.resolve({ code: 0, output: 'done' });
  await until(t, () => completions.length === 1);
  assert.equal(completions[0].state, 'completed');
  const finalRead = jobs.operate({ action: 'read', id: started.id });
  assert.equal(finalRead.stalled, undefined);
  assert.equal(finalRead.idleMs, undefined);

  // Inline completion within waitMs must never fire onStall even if silent past idleAlertMs
  const inlineRes = await jobs.run({ command: 'node', preview: 'inline' }, 400, undefined, async () => {
    await sleep(180);
    return { code: 0 };
  });
  assert.deepEqual(inlineRes, { code: 0 });
  assert.equal(stalls.length, 2);

  // Continuous non-empty chunks spaced below idleAlertMs keep resetting the timer without firing onStall
  let chattyEmit;
  const chattyWork = Promise.withResolvers();
  const chatty = await jobs.run({ command: 'node', preview: 'chatty' }, 0, undefined, (_signal, onChunk) => {
    chattyEmit = onChunk;
    return chattyWork.promise;
  });
  for (let i = 0; i < 4; i++) {
    await sleep(60);
    chattyEmit(Buffer.from(`tick-${i}\n`));
  }
  assert.equal(stalls.length, 2);
  assert.equal(jobs.operate({ action: 'read', id: chatty.id }).stalled, undefined);
  chattyWork.resolve({ code: 0 });
  await until(t, () => completions.some(c => c.id === chatty.id));
  assert.equal(stalls.length, 2);

  // Closing before idleAlertMs cancels pending watchdog without leaking callbacks
  const closingWork = Promise.withResolvers();
  await jobs.run({ command: 'node', preview: 'close-early' }, 0, undefined, () => closingWork.promise);
  await sleep(30);
  closingWork.resolve({ code: 0 });
  await jobs.close();
  await sleep(180);
  assert.equal(stalls.length, 2);
  assert.equal(jobs.running.size, 0);

  // idleAlertMs: 0 disables stall alerts
  const disabledStalls = [];
  const disabledJobs = new CommandJobs({
    directory: tempArea(t).root,
    idleAlertMs: 0,
    onStall: s => disabledStalls.push(s),
  });
  after(() => disabledJobs.close());
  const dWork = Promise.withResolvers();
  await disabledJobs.run({ command: 'node', preview: 'no-alert' }, 0, undefined, () => dWork.promise);
  await sleep(160);
  dWork.resolve({ code: 0 });
  await disabledJobs.close();
  assert.equal(disabledStalls.length, 0);
});
