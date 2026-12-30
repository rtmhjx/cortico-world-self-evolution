import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { PeerTaskStore, verifyReportArtifacts } from '../src/protocol.mjs';
import { runCli } from '../src/peer-cli.mjs';
import worldDef, { buildCallbackId, TASK_ID_RE } from '../src/world.mjs';

const taskId = 'demo-task';
const start = { taskId, kind: 'dispatch', text: 'test', goal: 'result' };
const steer = { taskId, kind: 'steer', text: 'continue' };
const done = { taskId, status: 'done', summary: 'test' };
const revision = { taskId, kind: 'revise', text: 'wrong result' };

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peer-control-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function expected(s) {
  return {
    expectedEpoch: s.epoch,
    expectedAssignmentRev: s.globalAssignmentRev,
    expectedReportSeq: s.tasks[taskId].lastReportSeq,
  };
}

function commit(store, args) {
  const { fence, signature } = store.prepareReport(args);
  const result = store.finalizeReport(args.taskId, { ...args, ok: true, fence, signature, reportId: 'test-report' });
  assert.equal(result.accepted, true);
  return fence;
}

test('unlimited by default, unread corrections survive restart, explicit budgets persist', t => {
  const file = join(tempDir(t), 'state.json');
  const store = new PeerTaskStore(file);
  assert.equal(store.applyTaskAction(start).task.maxHops, 0);
  for (let i = 1; i <= 67; i++) {
    const { task } = store.applyTaskAction({ ...steer, text: String(i) });
    assert.equal(task.hop, i + 1);
  }
  const resumed = new PeerTaskStore(file);
  assert.equal(resumed.unreadSteers().length, 67);
  assert.equal(resumed.unreadSteers()[0].text, '1');
  assert.equal(resumed.applyTaskAction({ ...steer, maxHops: 69 }).task.hop, 69);
  const finite = new PeerTaskStore(file);
  for (const maxHops of [0, 70]) {
    assert.throws(() => finite.applyTaskAction({ ...steer, maxHops }), { code: 'MAX_HOPS_CANNOT_INCREASE' });
  }
  assert.equal(finite.applyTaskAction(steer).limitExceeded, true);
  finite.applyTaskAction({ ...start, taskId: 'other' });
  assert.throws(() => finite.cancelTask({ taskId, text: 'stale' }), { code: 'STALE_EPOCH' });
  assert.equal(finite.activeTask().taskId, 'other');
});

test('revision requires a reviewed completion, idle worker and enough explicit budget', () => {
  const store = new PeerTaskStore();
  store.applyTaskAction({ ...start, maxHops: 1 });
  commit(store, done);
  const snapshot = store.statusSnapshot();
  for (const input of [steer, start]) assert.throws(() => store.applyTaskAction(input), { code: 'TASK_ALREADY_DONE' });
  assert.throws(() => store.applyTaskAction(revision), { code: 'REVISION_FENCE_REQUIRED' });
  assert.throws(() => store.applyTaskAction({ ...revision, ...expected(snapshot) }), { code: 'HOP_LIMIT_EXCEEDED' });
  assert.deepEqual(store.statusSnapshot().tasks, snapshot.tasks);
  store.applyTaskAction({ ...start, taskId: 'other' });
  assert.throws(() => store.applyTaskAction({ ...revision, ...expected(store.statusSnapshot()) }), { code: 'WORKER_BUSY' });
});

test('late notifications cannot consume the report slot or wake an awaiting worker', () => {
  const store = new PeerTaskStore();
  const { task } = store.applyTaskAction(start);
  const allocate = () => store.allocateNeedsContinueFence(taskId, task.assignmentRev, task.epoch, task.hop);
  const { fence } = allocate();
  const { fence: decision } = store.prepareReport({ ...done, status: 'need_decision' });
  assert.throws(allocate, { code: 'TASK_NOT_RUNNABLE' });
  assert.equal(store.finalizeReport(taskId, { fence: decision, ok: true, status: 'need_decision' }).accepted, true);
  assert.equal(store.recordNeedsContinueNotifyResult(taskId, { fence, ok: true }).rejected, true);
  assert.throws(allocate, { code: 'TASK_NOT_RUNNABLE' });
  assert.equal(store.activeTask().needsContinueNotifiedAt, null);
});

// Real loopback worker, CLI and callback receiver. No provider, device or user profile.
async function worker(t, cfg = {}, extra = {}) {
  const dir = tempDir(t);
  const messages = [];
  const events = [];
  const receiver = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    messages.push(body);
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: body.id, state: 'accepted', server_seq: messages.length }));
  });
  await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
  const token = 'test-only';
  const world = worldDef.create({
    cfg: { ...worldDef.defaults(), enabled: true, port: 0, token, idleStallNotifyMs: 15,
      callbackUrl: `http://127.0.0.1:${receiver.address().port}/v1/messages`, callbackToken: 'test-cb', ...cfg },
    botDir: dir, dataDir: dir, secret: () => '', ...extra,
  });
  const host = {
    async pushEvent(event) { return { ...event, cursor: events.push(event) }; },
    log: { info() {}, warn() {}, error() {} },
  };
  t.after(async () => {
    await world.stop();
    await new Promise(resolve => {
      receiver.close(resolve);
      receiver.closeAllConnections();
    });
  });
  await world.start(host);
  const url = () => `http://127.0.0.1:${world.address().port}`;
  async function request(path, body, status = 200) {
    const res = await fetch(`${url()}/v1/${path}`, {
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    const data = await res.json();
    assert.equal(res.status, status, data.error);
    return data;
  }
  async function cli(...args) {
    const expectedCode = typeof args[0] === 'number' ? args.shift() : 0;
    let output = '';
    const writer = { write(s) { output += s; } };
    const result = await runCli([...args, '--task-id', taskId, '--url', url()], {
      env: { PEER_STREAM_TOKEN: token }, stdout: writer, stderr: writer,
    });
    assert.equal(result, expectedCode, output);
    return JSON.parse(output);
  }
  const report = async (args, ctx) => {
    const result = await world.tools()[0].handler(args, ctx);
    return JSON.parse(result.failed ? result.text : result);
  };
  const restart = async () => { await world.stop(); await world.start(host); };
  return { world, messages, events, report, cli, request, restart };
}

async function idle(world) {
  world.onRunPhase({ state: 'model' });
  world.onRunPhase({ state: 'idle' });
  world.onTurnEnded({ kind: 'normal' });
  await sleep(45);
}

test('decision and async waits stay quiet across idle and restart until explicitly steered or cancelled', async t => {
  const { world, messages, events, report, request, cli, restart } = await worker(t);
  const { task } = await cli('dispatch', '--text', 'initial');
  assert.equal(task.maxHops, 0);
  for (const flag of ['awaitingDecision', 'awaitingAsync']) {
    const { assignmentRev } = events.at(-1).meta;
    const waiting = flag === 'awaitingDecision' ? { status: 'need_decision' } : { status: 'progress', awaitingAsync: true };
    assert.equal((await report({ ...done, ...waiting, assignmentRev })).ok, true);
    const count = events.length;
    await idle(world);
    await idle(world);
    await restart();
    await idle(world);
    assert.equal(events.length, count);
    assert.equal(messages.length, count);
    const s = await request('status');
    assert.equal(s.activeTask[flag], true);
    assert.equal(s.needsContinue, false);
    assert.equal(s.idleWhileRunningMs, 0);
    const control = expected(s);
    if (flag === 'awaitingDecision') {
      const wait = await cli('wait', '--timeout', '1');
      assert.equal(wait.reason, 'need_decision');
      assert.equal(wait.status, 'running');
      assert.equal((await request('tasks', { ...steer, ...control, expectedReportSeq: 0 }, 409)).error, 'STALE_REPORT_SEQ');
      const answer = await request('tasks', { ...steer, ...control });
      assert.equal(answer.task.lastReportStatus, null);
      assert.equal(answer.task.awaitingDecision, false);
      assert.equal(answer.task.lastReportSeq, control.expectedReportSeq);
      assert.equal((await report(done)).error, 'ASSIGNMENT_REQUIRED');
      assert.equal((await report({ ...done, assignmentRev })).error, 'STALE_ASSIGNMENT_REV');
    } else {
      assert.equal((await request('cancel', { taskId, ...control, expectedReportSeq: 1 }, 409)).error, 'STALE_REPORT_SEQ');
      const cancelled = await request('cancel', { taskId, ...control });
      assert.equal(cancelled.task.status, 'cancelled');
      assert.equal(cancelled.task.awaitingAsync, false);
      assert.equal(events.at(-1).type, 'peer.cancel');
    }
  }
});

test('idle notifications disabled also suppress immediate nudges', async t => {
  const { world, request, events, messages } = await worker(t, { idleStallNotifyMs: 0 });
  await request('tasks', start);
  await idle(world);
  assert.equal(events.length, 1);
  assert.equal(messages.length, 0);
});

test('review rejection keeps one task and its original receipt, new attempt survives restart', async t => {
  const { world, request, cli, report, restart, events, messages } = await worker(t);
  await request('tasks', start);
  const first = await report(done);
  assert.equal(first.ok, true);
  assert.match(taskId, TASK_ID_RE);
  assert.equal(first.id, buildCallbackId({ taskId, epoch: first.epoch, seq: first.reportSeq, workerTag: 'p' + world.address().port }));
  assert.deepEqual(Object.keys(messages[0]).sort(), ['created_at', 'device_id', 'id', 'text']);
  const s = await request('status');
  const { task } = await cli('revise', '--text', revision.text, '--expected-epoch', String(s.epoch),
    '--expected-rev', String(s.globalAssignmentRev), '--expected-report-seq', String(first.reportSeq));
  assert.equal(task.attempt, 2);
  const staleWait = await cli(1, 'wait', '--expected-epoch', String(first.epoch),
    '--expected-rev', String(first.assignmentRev), '--timeout', '1');
  assert.equal(staleWait.error, 'STALE_EPOCH');
  assert.equal(task.goal, start.goal);
  assert.equal(task.epoch, first.epoch + 1);
  assert.equal(task.hop, first.hop + 1);
  assert.equal(task.assignmentRev, first.assignmentRev + 1);
  assert.equal(task.lastReportStatus, null);
  assert.equal(task.previousAttempts[0].receipt.id, first.id);
  assert.equal(task.previousAttempts[0].revisionReason, revision.text);
  assert.equal(events.at(-1).type, 'peer.steer');
  assert.equal(events.at(-1).meta.kind, 'revise');
  assert.equal(events.at(-1).meta.taskId, taskId);
  assert.equal(events.at(-1).meta.attempt, 2);
  assert.equal((await request('tasks', { ...revision, ...expected(s) }, 409)).error, 'STALE_EPOCH');
  assert.equal((await request('cancel', { taskId }, 409)).error, 'ASSIGNMENT_REQUIRED');
  await restart();
  const running = await request('status');
  assert.equal(running.activeTask.status, 'running');
  assert.deepEqual(running.activeTask.previousAttempts, task.previousAttempts);
  assert.equal((await report(done)).error, 'ASSIGNMENT_REQUIRED');
  assert.equal((await request('report', { ...done, assignmentRev: first.assignmentRev, hop: first.hop,
    epoch: first.epoch, reportSeq: first.reportSeq }, 409)).error, 'STALE_ASSIGNMENT_REV');
  assert.equal(messages.length, 1);
  const second = await report({ ...done, assignmentRev: task.assignmentRev });
  assert.equal(second.reportSeq, first.reportSeq + 1);
  assert.notEqual(second.id, first.id);
  const completed = await request('status');
  assert.deepEqual(Object.keys(completed.tasks), [taskId]);
  assert.equal(completed.recentTasks.length, 1);
  const third = await request('tasks', { ...revision, ...expected(completed) });
  assert.deepEqual(third.task.previousAttempts.map(a => a.receipt.id), [first.id, second.id]);
});

test('host binds immutable per-call snapshots, missing and superseded calls fail closed', async t => {
  const snapshots = new Map();
  const { world, events, request, report, messages } = await worker(t, {}, {
    reportFenceForCall: ({ role, round, callId }) => snapshots.get([role, round, callId].join('/')),
  });
  assert.equal(world.tools()[0].parameters.properties.assignmentRev, undefined);
  const ctx = { role: 'test', round: 1, callId: 'old' };
  function capture(id) {
    const { assignmentRev, epoch, hop, nextReportSeq } = events.at(-1).meta;
    snapshots.set('test/1/' + id, Object.freeze({ taskId, assignmentRev, epoch, hop, reportSeq: nextReportSeq }));
  }
  await request('tasks', start);
  capture('old');
  await request('tasks', steer);
  capture('new');
  assert.equal((await report(done)).error, 'ASSIGNMENT_REQUIRED');
  assert.equal((await report(done, ctx)).error, 'STALE_ASSIGNMENT_REV');
  const current = { ...ctx, callId: 'new' };
  assert.equal((await report({ ...done, taskId: 'other' }, current)).error, 'ASSIGNMENT_REQUIRED');
  assert.equal((await report({ ...done, epoch: 77 }, current)).error, 'ASSIGNMENT_MISMATCH');
  assert.equal(messages.length, 0);
  assert.equal((await report(done, current)).ok, true);
  assert.equal((await report(done, current)).idempotent, true);
  assert.equal(messages.length, 1);
});

test('strict manual mode ignores any optional host resolver', async t => {
  const { request, report, events } = await worker(t, { strictFence: true }, {
    reportFenceForCall() { throw new Error('not in strict mode'); },
  });
  await request('tasks', start);
  assert.equal((await report(done, { round: 1, callId: 'x' })).error, 'FENCE_REQUIRED');
  const { assignmentRev, epoch, hop, nextReportSeq } = events[0].meta;
  assert.equal((await report({ ...done, assignmentRev, epoch, hop, reportSeq: nextReportSeq })).ok, true);
});

test('rooted reports check relative files and directories, never counting public links as local evidence', async t => {
  const parent = tempDir(t);
  const root = join(parent, 'run');
  const other = join(parent, 'run-neighbor');
  mkdirSync(root);
  mkdirSync(other);
  const outside = join(other, 'result.md');
  writeFileSync(outside, 'unrelated');
  mkdirSync(join(root, 'results'));
  mkdirSync(join(root, 'empty'));
  writeFileSync(join(root, 'results', 'a'), 'ok');
  writeFileSync(join(root, 'zero'), '');
  const file = join(root, 'result.md');
  writeFileSync(file, 'ok');
  symlinkSync(other, join(root, 'link-out'), 'junction');
  symlinkSync(join(root, 'results'), join(root, 'link-in'), 'junction');
  assert.throws(() => worldDef.create({ artifactRoot: 'relative' }), { code: 'INVALID_ARTIFACT_ROOT' });
  assert.throws(() => worldDef.create({ artifactRoot: file }), { code: 'INVALID_ARTIFACT_ROOT' });
  const { world, request, report, messages } = await worker(t, { artifactRoot: other }, { artifactRoot: root });
  const { task } = await request('tasks', { ...start, artifactRoot: other, workdir: other });
  const fence = { taskId, assignmentRev: task.assignmentRev, epoch: task.epoch, hop: task.hop, reportSeq: 1 };
  for (const path of ['../run-neighbor/result.md', outside, 'link-out/result.md', 'link-out', 'file:///result.md']) {
    const denied = await report({ ...done, ...fence, artifactRoot: other, artifacts: [path] });
    assert.equal(denied.error, 'ARTIFACT_OUTSIDE_ROOT');
    assert.equal(JSON.stringify(denied).includes(parent), false);
  }
  for (const path of ['missing.md', 'zero', './empty']) {
    const denied = await request('report', { ...done, ...fence, artifactRoot: other, artifacts: [path] }, 400);
    assert.equal(denied.error, 'ARTIFACT_VERIFICATION_FAILED');
    assert.equal(denied.nextReportSeq, 1);
  }
  assert.equal((await request('status')).activeTask.reportSeq, 0);
  assert.equal(messages.length, 0);
  const url = 'https://example.org/result';
  const opts = { status: 'done', artifactRoot: world.artifactRoot };
  assert.deepEqual(verifyReportArtifacts([url], opts).artifactCheck,
    { verification: 'references', declared: 1, checked: 0 });
  assert.deepEqual(verifyReportArtifacts(['result.md', url], opts).artifactCheck,
    { verification: 'partial', declared: 2, checked: 1 });
  const receipt = await request('report', { ...done, ...fence, artifacts: [file, './results', 'link-in/a'] });
  assert.deepEqual(receipt.artifactCheck, { verification: 'local_nonempty', declared: 3, checked: 3 });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text.includes(parent), false);
  assert.deepEqual(Object.keys(messages[0]).sort(), ['created_at', 'device_id', 'id', 'text']);
});

test('without a host root, task and tool arguments cannot turn a reference into verified evidence', async t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'result.md'), 'local');
  const { request, report } = await worker(t, { artifactRoot: dir });
  await request('tasks', { ...start, artifactRoot: dir, workdir: dir });
  const receipt = await report({ ...done, artifactRoot: dir, artifacts: ['result.md'] });
  assert.deepEqual(receipt.artifactCheck, { verification: 'references', declared: 1, checked: 0 });
});

test('Core ends a failed turn before reporting failure at idle, without waking or requesting continuation', async t => {
  const { world, request, events, messages } = await worker(t);
  await request('tasks', start);
  world.onRunPhase({ state: 'model' });
  world.onTurnEnded();
  world.onRunPhase({ state: 'idle', failure: { count: 1 } });
  await sleep(45);
  assert.equal((await request('status')).needsContinue, false);
  assert.equal(events.length, 1);
  assert.equal(messages.length, 0);
});

test('an answered question in a legacy journal must not reappear on the next assignment', t => {
  const file = join(tempDir(t), 'old.json');
  const store = new PeerTaskStore(file);
  store.applyTaskAction(start);
  commit(store, { ...done, status: 'need_decision' });
  delete store.activeTask().awaitingDecision;
  store.save();
  assert.equal(new PeerTaskStore(file).activeTask().awaitingDecision, true);
  store.applyTaskAction(steer);
  delete store.activeTask().awaitingDecision;
  store.activeTask().lastReportStatus = 'need_decision';
  store.save();
  const resumed = new PeerTaskStore(file).activeTask();
  assert.equal(resumed.awaitingDecision, false);
  assert.equal(resumed.lastReportStatus, null);
});
