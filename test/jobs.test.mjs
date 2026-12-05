import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { makeWorkspace, tempArea } from '../test-support/workspace.mjs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CommandJobs } from '../src/runtime/command-jobs.mjs';
import { openWorkspace } from '../src/runtime/index.mjs';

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
