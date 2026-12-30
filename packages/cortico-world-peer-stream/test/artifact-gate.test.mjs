import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { afterEach, describe } from 'node:test';
import { verifyReportArtifacts } from '../src/protocol.mjs';
import worldDef from '../src/world.mjs';

test('artifact-gate: valid files and non-empty dir pass on done', () => {
  const root = mkdtempSync(join(tmpdir(), 'gate-ok-'));
  try {
    const f = join(root, 'report.md');
    writeFileSync(f, '# ok\n');
    const d = join(root, 'out');
    mkdirSync(d);
    writeFileSync(join(d, 'a.txt'), 'data');
    const res = verifyReportArtifacts([f, d], { status: 'done', verifyArtifacts: true });
    assert.equal(res.ok, true);
    assert.equal(res.skipped, false);
    assert.deepEqual(res.artifactCheck, { declared: 2, checked: 2, verification: 'local_nonempty' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('artifact-gate: missing path blocks done with ARTIFACT_VERIFICATION_FAILED', () => {
  assert.throws(
    () => verifyReportArtifacts(['/tmp/definitely-missing-gate-file.patch'], { status: 'done' }),
    (err) => err?.code === 'ARTIFACT_VERIFICATION_FAILED' && err?.status === 400 && Array.isArray(err?.missing),
  );
});

test('artifact-gate: empty file or empty dir blocks done', () => {
  const root = mkdtempSync(join(tmpdir(), 'gate-empty-'));
  try {
    const emptyFile = join(root, 'empty.txt');
    writeFileSync(emptyFile, '');
    const emptyDir = join(root, 'empty_dir');
    mkdirSync(emptyDir);
    assert.throws(
      () => verifyReportArtifacts([emptyFile, emptyDir], { status: 'done' }),
      (err) => err?.code === 'ARTIFACT_VERIFICATION_FAILED' && err?.empty?.length === 2,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('artifact-gate: non-local refs ignored alongside real file', () => {
  const root = mkdtempSync(join(tmpdir(), 'gate-refs-'));
  try {
    const f = join(root, 'report.md');
    writeFileSync(f, 'ok');
    const res = verifyReportArtifacts(
      ['note:memo-1', 'src:conv-1', 'https://example.com/a', 'relative/path.txt', f],
      { status: 'done' },
    );
    assert.equal(res.ok, true);
    assert.deepEqual(res.artifactCheck, { declared: 5, checked: 1, verification: 'partial' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('artifact-gate: non-done statuses and verifyArtifacts=false do not block', () => {
  for (const st of ['progress', 'need_decision', 'blocked', 'failed']) {
    const res = verifyReportArtifacts(['/tmp/missing-gate'], { status: st });
    assert.equal(res.skipped, true);
    assert.equal(res.artifactCheck.verification, 'not_requested');
  }
  const off = verifyReportArtifacts(['/tmp/missing-gate'], { status: 'done', verifyArtifacts: false });
  assert.equal(off.skipped, true);
});

const cleanup = [];

afterEach(async () => {
  while (cleanup.length) {
    const fn = cleanup.pop();
    try {
      await fn();
    } catch {
      /* best effort */
    }
  }
});

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'peer-stream-artifact-e2e-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startMockMainBrain(reply) {
  const received = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = null;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      body = null;
    }
    received.push(body);
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply ?? { id: body?.id, state: 'accepted', server_seq: received.length }));
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  cleanup.push(() => new Promise((resolveClose) => {
    server.close(() => resolveClose());
    server.closeAllConnections?.();
  }));
  return { url: `http://127.0.0.1:${server.address().port}/v1/messages`, received };
}

async function startWorld({ callbackUrl, inboundToken, extraCfg = {} }) {
  const dir = makeTempDir();
  const world = worldDef.create({
    cfg: {
      ...worldDef.defaults(),
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      token: inboundToken,
      callbackUrl,
      callbackToken: 'cb-artifact-token',
      ...extraCfg,
    },
    dataDir: dir,
    botDir: dir,
    secret: () => '',
  });
  await world.start({ async pushEvent(e) { return { cursor: 1, ...e }; } });
  cleanup.push(() => world.stop());
  return { world, dir };
}

async function dispatchTask(world, inboundToken, taskId) {
  const baseUrl = `http://127.0.0.1:${world.address().port}`;
  const r = await fetch(`${baseUrl}/v1/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${inboundToken}` },
    body: JSON.stringify({ taskId, kind: 'dispatch', text: 'artifact gate e2e task' }),
  });
  assert.ok(r.status === 200 || r.status === 201, `dispatch status ${r.status}`);
  await r.text();
}

async function getStatus(world, inboundToken) {
  const baseUrl = `http://127.0.0.1:${world.address().port}`;
  const r = await fetch(`${baseUrl}/v1/status`, {
    headers: { authorization: `Bearer ${inboundToken}` },
  });
  assert.equal(r.status, 200);
  return r.json();
}

describe('artifact-gate E2E via PeerStreamWorld', () => {
  test('blocks missing absolute path without callback/state/reportSeq advance, then delivers after file exists', async () => {
    const inboundToken = 'in-artifact-token';
    const brain = await startMockMainBrain();
    const { world, dir } = await startWorld({ callbackUrl: brain.url, inboundToken });
    assert.equal(world.settings.verifyArtifacts, true);

    const taskId = 'artifact-e2e-missing';
    const targetFile = join(dir, 'deliverable.md');
    await dispatchTask(world, inboundToken, taskId);
    const [tool] = world.tools();

    const r1 = await tool.handler({
      taskId,
      status: 'done',
      summary: 'premature done before writing file',
      artifacts: [targetFile],
      reportSeq: 1,
    });
    assert.equal(r1.failed, true);
    const p1 = JSON.parse(r1.text);
    assert.equal(p1.ok, false);
    assert.equal(p1.error, 'ARTIFACT_VERIFICATION_FAILED');
    assert.deepEqual(p1.missing, [targetFile]);
    assert.equal(p1.phase, 'blocked');
    assert.equal(p1.outcome, 'rejected');
    assert.equal(brain.received.length, 0, 'blocked done must send 0 callbacks');

    const statusAfterBlock = await getStatus(world, inboundToken);
    assert.equal(statusAfterBlock.activeTaskId, taskId);
    assert.equal(statusAfterBlock.activeTask.status, 'running');
    assert.equal(statusAfterBlock.activeTask.reportSeq, 0);
    assert.equal(statusAfterBlock.activeTask.lastReportSeq, 0);
    assert.equal(world.store.state.tasks[taskId].pendingReportRetry, null);

    writeFileSync(targetFile, '# real deliverable\n');
    const r2 = await tool.handler({
      taskId,
      status: 'done',
      summary: 'verified done after writing file',
      artifacts: [targetFile],
      reportSeq: 1,
    });
    assert.equal(typeof r2, 'string');
    const p2 = JSON.parse(r2);
    assert.equal(p2.ok, true);
    assert.equal(p2.status, 'done');
    assert.equal(p2.seq, 1);
    assert.equal(p2.phase, 'accepted');
    assert.equal(p2.outcome, 'pending');
    assert.deepEqual(p2.artifactCheck, { declared: 1, checked: 1, verification: 'local_nonempty' });
    assert.match(brain.received[0].text, /artifactCheck: local_nonempty [(]1[/]1[)]/);
    assert.equal(p2.reportSeq, 1);
    assert.equal(brain.received.length, 1);

    const statusAfterDone = await getStatus(world, inboundToken);
    assert.equal(statusAfterDone.activeTaskId, null);
    assert.equal(world.store.state.tasks[taskId].status, 'done');
    assert.equal(world.store.state.tasks[taskId].reportSeq, 1);
    assert.equal(world.store.state.tasks[taskId].lastReportSeq, 1);
  });

  test('blocks empty file and empty dir while forwarding empty array and leaving reportSeq untouched', async () => {
    const inboundToken = 'in-artifact-empty-token';
    const brain = await startMockMainBrain();
    const { world, dir } = await startWorld({ callbackUrl: brain.url, inboundToken });

    const taskId = 'artifact-e2e-empty';
    const emptyFile = join(dir, 'empty.txt');
    const emptyDir = join(dir, 'empty_dir');
    writeFileSync(emptyFile, '');
    mkdirSync(emptyDir);
    await dispatchTask(world, inboundToken, taskId);
    const [tool] = world.tools();

    const r1 = await tool.handler({
      taskId,
      status: 'done',
      summary: 'empty deliverables',
      artifacts: [emptyFile, emptyDir],
      reportSeq: 1,
    });
    assert.equal(r1.failed, true);
    const p1 = JSON.parse(r1.text);
    assert.equal(p1.error, 'ARTIFACT_VERIFICATION_FAILED');
    assert.deepEqual(p1.empty, [emptyFile, emptyDir]);
    assert.equal(brain.received.length, 0);

    const task = world.store.state.tasks[taskId];
    assert.equal(task.status, 'running');
    assert.equal(task.reportSeq, 0);
    assert.equal(task.lastReportSeq, 0);
    assert.equal(task.pendingReportRetry, null);
  });

  test('allows missing path on done when worlds.peer-stream.verifyArtifacts is false', async () => {
    const inboundToken = 'in-artifact-off-token';
    const brain = await startMockMainBrain();
    const { world, dir } = await startWorld({
      callbackUrl: brain.url,
      inboundToken,
      extraCfg: { verifyArtifacts: false },
    });
    assert.equal(world.settings.verifyArtifacts, false);

    const taskId = 'artifact-e2e-off';
    const missingFile = join(dir, 'not-created.patch');
    await dispatchTask(world, inboundToken, taskId);
    const [tool] = world.tools();

    const r1 = await tool.handler({
      taskId,
      status: 'done',
      summary: 'gate explicitly disabled',
      artifacts: [missingFile],
      reportSeq: 1,
    });
    assert.equal(typeof r1, 'string');
    const p1 = JSON.parse(r1);
    assert.equal(p1.ok, true);
    assert.equal(p1.status, 'done');
    assert.equal(p1.artifactCheck.verification, 'disabled');
    assert.equal(p1.outcome, 'pending');
    assert.match(tool.parameters.properties.artifacts.description, /未启用/);
    assert.equal(p1.reportSeq, 1);
    assert.equal(brain.received.length, 1);
    assert.equal(world.store.state.tasks[taskId].status, 'done');
    assert.equal(world.store.state.tasks[taskId].lastReportSeq, 1);
  });

  test('keeps committed done report idempotently replayable even after artifact file is deleted', async () => {
    const inboundToken = 'in-artifact-replay-token';
    const brain = await startMockMainBrain();
    const { world, dir } = await startWorld({ callbackUrl: brain.url, inboundToken });

    const taskId = 'artifact-e2e-replay';
    const tempArtifact = join(dir, 'ephemeral.md');
    writeFileSync(tempArtifact, 'ok\n');
    await dispatchTask(world, inboundToken, taskId);
    const [tool] = world.tools();

    const args = {
      taskId,
      status: 'done',
      summary: 'committed once',
      artifacts: [tempArtifact],
      reportSeq: 1,
    };
    const r1 = JSON.parse(await tool.handler(args));
    assert.equal(r1.ok, true);
    assert.equal(r1.idempotent, false);

    rmSync(tempArtifact);
    const r2 = JSON.parse(await tool.handler(args));
    assert.equal(r2.ok, true);
    assert.equal(r2.idempotent, true);
    assert.deepEqual(r2, { ...r1, idempotent: true });

    // Existing journals still replay, without inventing an artifact check.
    const [committed] = Object.values(world.store.state.tasks[taskId].committedReports);
    for (const key of ['phase', 'outcome', 'artifactCheck']) delete committed.receipt[key];
    const legacy = JSON.parse(await tool.handler(args));
    assert.equal(legacy.phase, 'accepted');
    assert.equal(legacy.outcome, 'pending');
    assert.equal(legacy.artifactCheck, undefined);
    assert.equal(r2.reportSeq, 1);
    assert.equal(brain.received.length, 1);
  });
test('artifact-gate: verifyReportArtifacts exposes nextReportSeq hint when provided', () => {
  assert.throws(
    () => verifyReportArtifacts(['/tmp/definitely-missing-nextseq.patch'], { status: 'done', nextReportSeq: 4 }),
    (err) => err?.code === 'ARTIFACT_VERIFICATION_FAILED'
      && err?.nextReportSeq === 4
      && /不占用 reportSeq/.test(err.message)
      && /reportSeq=4/.test(err.message),
  );
});

test('artifact-gate E2E: rejection returns nextReportSeq, keeps reportSeq unadvanced, then retry with nextReportSeq succeeds', async () => {
  const inboundToken = 'in-artifact-nextseq-token';
  const brain = await startMockMainBrain();
  const { world, dir } = await startWorld({ callbackUrl: brain.url, inboundToken });
  const taskId = 'artifact-e2e-nextseq';
  const targetFile = join(dir, 'deliverable-nextseq.md');
  await dispatchTask(world, inboundToken, taskId);
  const [tool] = world.tools();

  const r1 = await tool.handler({
    taskId,
    status: 'done',
    summary: 'gate blocked before artifact exists',
    artifacts: [targetFile],
    reportSeq: 1,
  });
  assert.equal(r1.failed, true);
  const p1 = JSON.parse(r1.text);
  assert.equal(p1.ok, false);
  assert.equal(p1.error, 'ARTIFACT_VERIFICATION_FAILED');
  assert.equal(p1.nextReportSeq, 1);
  assert.match(p1.message, /不占用 reportSeq/);
  assert.match(p1.message, /reportSeq=1/);
  assert.equal(world.store.state.tasks[taskId].reportSeq, 0);
  assert.equal(world.store.state.tasks[taskId].lastReportSeq, 0);
  assert.equal(brain.received.length, 0);

  writeFileSync(targetFile, '# deliverable for nextReportSeq retry\n');
  const r2 = await tool.handler({
    taskId,
    status: 'done',
    summary: 'retry with nextReportSeq after writing artifact',
    artifacts: [targetFile],
    reportSeq: p1.nextReportSeq,
  });
  assert.equal(typeof r2, 'string');
  const p2 = JSON.parse(r2);
  assert.equal(p2.ok, true);
  assert.equal(p2.status, 'done');
  assert.equal(p2.reportSeq, 1);
  assert.equal(brain.received.length, 1);
  assert.equal(world.store.state.tasks[taskId].status, 'done');
  assert.equal(world.store.state.tasks[taskId].lastReportSeq, 1);
});

});

test('done with no files or only references is accepted without invented verification', async () => {
  const inboundToken = 'demo-inbound';
  const brain = await startMockMainBrain();
  const { world } = await startWorld({ callbackUrl: brain.url, inboundToken });
  const [tool] = world.tools();
  for (const [verification, artifacts] of [['none', []], ['references', ['note:example', 'relative.txt']]]) {
    const taskId = 'evidence-' + verification;
    await dispatchTask(world, inboundToken, taskId);
    const res = JSON.parse(await tool.handler({ taskId, status: 'done', summary: 'done', artifacts }));
    assert.deepEqual(res.artifactCheck, { declared: artifacts.length, checked: 0, verification });
    assert.equal(res.phase, 'accepted');
    assert.equal(res.outcome, 'pending');
  }
});

test('a rejected callback inside a 2xx response cannot close the task', async () => {
  const inboundToken = 'demo-inbound';
  const brain = await startMockMainBrain({ ok: false, error: 'DECLINED' });
  const { world } = await startWorld({ callbackUrl: brain.url, inboundToken });
  const taskId = 'callback-declined';
  await dispatchTask(world, inboundToken, taskId);
  const [tool] = world.tools();
  const result = await tool.handler({ taskId, status: 'done', summary: 'done' });
  assert.equal(result.failed, true);
  const payload = JSON.parse(result.text);
  assert.equal(payload.status, 201);
  assert.equal(payload.phase, 'blocked');
  assert.equal(payload.outcome, 'rejected');
  assert.equal(payload.error, 'DECLINED');
  assert.equal(world.store.activeTask().taskId, taskId);
});
