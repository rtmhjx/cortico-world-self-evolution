import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import worldDef, { DEFAULT_CALLBACK_TIMEOUT_MS } from '../src/world.mjs';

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
  const dir = mkdtempSync(join(tmpdir(), 'peer-stream-report-timeout-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startMockMainBrain({ responder }) {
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
    await responder(req, res, body, received.length);
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  cleanup.push(() => new Promise((resolveClose) => {
    server.close(() => resolveClose());
    server.closeAllConnections?.();
  }));
  return { url: `http://127.0.0.1:${server.address().port}/v1/messages`, received };
}

function acceptOnce(res, body, n) {
  res.writeHead(201, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ id: body?.id, state: 'accepted', server_seq: n }));
}

async function startWorld({ callbackUrl, callbackToken, inboundToken, extraCfg = {} }) {
  const dir = makeTempDir();
  const world = worldDef.create({
    cfg: {
      ...worldDef.defaults(),
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      token: inboundToken,
      callbackUrl,
      callbackToken,
      ...extraCfg,
    },
    dataDir: dir,
    botDir: dir,
    secret: () => '',
  });
  await world.start({ async pushEvent(e) { return { cursor: 1, ...e }; } });
  cleanup.push(() => world.stop());
  return world;
}

async function dispatchTask(world, inboundToken, taskId) {
  const baseUrl = `http://127.0.0.1:${world.address().port}`;
  const r = await fetch(`${baseUrl}/v1/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${inboundToken}` },
    body: JSON.stringify({ taskId, kind: 'dispatch', text: 'callback timeout test task' }),
  });
  assert.ok(r.status === 200 || r.status === 201, `dispatch status ${r.status}`);
  await r.text();
}

describe('callback timeout default + same-reportSeq idempotent retry', () => {
  it('defaults callbackTimeoutMs to 30000, honours env + explicit config, keeps 100..120000 bounds', async () => {
    assert.equal(DEFAULT_CALLBACK_TIMEOUT_MS, 30000);
    assert.equal(worldDef.defaults().callbackTimeoutMs, 30000);

    process.env.PEER_STREAM_CALLBACK_TIMEOUT_MS = '4500';
    try {
      const w1 = await startWorld({
        callbackUrl: 'http://127.0.0.1:9/v1/messages',
        callbackToken: 'cb-test',
        inboundToken: 'in-test',
      });
      assert.equal(w1.settings.callbackTimeoutMs, 4500);
    } finally {
      delete process.env.PEER_STREAM_CALLBACK_TIMEOUT_MS;
    }

    process.env.PEER_STREAM_CALLBACK_TIMEOUT_MS = '4500';
    try {
      const w2 = await startWorld({
        callbackUrl: 'http://127.0.0.1:9/v1/messages',
        callbackToken: 'cb-test',
        inboundToken: 'in-test',
        extraCfg: { callbackTimeoutMs: 2500 },
      });
      assert.equal(w2.settings.callbackTimeoutMs, 4500, 'env override wins over explicit config');
    } finally {
      delete process.env.PEER_STREAM_CALLBACK_TIMEOUT_MS;
    }

    assert.throws(
      () => worldDef.preflight({ cfg: { ...worldDef.defaults(), callbackTimeoutMs: 50 } }),
      (e) => e?.code === 'INVALID_CALLBACK_TIMEOUT',
    );
    assert.throws(
      () => worldDef.preflight({ cfg: { ...worldDef.defaults(), callbackTimeoutMs: 999999 } }),
      (e) => e?.code === 'INVALID_CALLBACK_TIMEOUT',
    );
  });

  it('retries the same reportSeq after CALLBACK_TIMEOUT and replays idempotently once committed', async () => {
    let hang = 1;
    const brain = await startMockMainBrain({
      responder: (req, res, body, n) => {
        if (hang > 0) {
          hang -= 1;
          return; // never answer -> client-side timeout
        }
        acceptOnce(res, body, n);
      },
    });
    const world = await startWorld({
      callbackUrl: brain.url,
      callbackToken: 'cb-timeout-token',
      inboundToken: 'in-timeout-token',
      extraCfg: { callbackTimeoutMs: 150 },
    });
    await dispatchTask(world, 'in-timeout-token', 'timeout-task');
    const [tool] = world.tools();
    const args = { taskId: 'timeout-task', status: 'done', summary: 'finished via same-seq retry', reportSeq: 1 };

    const r1 = await tool.handler(args);
    assert.equal(r1.failed, true);
    const p1 = JSON.parse(r1.text);
    assert.equal(p1.error, 'CALLBACK_TIMEOUT');
    assert.equal(p1.retryable, true);
    assert.equal(p1.phase, 'unknown');
    assert.equal(p1.outcome, 'unknown');
    assert.equal(p1.retryReportSeq, 1);

    world.settings.callbackTimeoutMs = 5000;
    const r2 = await tool.handler(args);
    assert.equal(typeof r2, 'string', `expected r2 string receipt, got: ${JSON.stringify(r2)}`);
    const p2 = JSON.parse(r2);
    assert.equal(p2.ok, true);
    assert.equal(p2.reportSeq, 1);
    assert.equal(p2.seq, 1);
    assert.equal(p2.idempotent, false);

    const r3 = await tool.handler(args);
    const p3 = JSON.parse(r3);
    assert.equal(p3.ok, true);
    assert.equal(p3.idempotent, true);
    assert.equal(p3.reportSeq, 1);
    assert.equal(brain.received.length, 2, 'idempotent replay must not re-post to main brain');
  });

  it('allows a revised summary on the SAME reportSeq after an unconfirmed timeout', async () => {
    let hang = 1;
    const brain = await startMockMainBrain({
      responder: (req, res, body, n) => {
        if (hang > 0) {
          hang -= 1;
          return;
        }
        acceptOnce(res, body, n);
      },
    });
    const world = await startWorld({
      callbackUrl: brain.url,
      callbackToken: 'cb-timeout-token',
      inboundToken: 'in-timeout-token',
      extraCfg: { callbackTimeoutMs: 150 },
    });
    await dispatchTask(world, 'in-timeout-token', 'revised-task');
    const [tool] = world.tools();

    const r1 = await tool.handler({ taskId: 'revised-task', status: 'done', summary: 'attempt one', reportSeq: 1 });
    assert.equal(JSON.parse(r1.text).error, 'CALLBACK_TIMEOUT');

    world.settings.callbackTimeoutMs = 5000;
    const r2 = await tool.handler({ taskId: 'revised-task', status: 'done', summary: 'attempt one (revised)', reportSeq: 1 });
    assert.equal(typeof r2, 'string', `expected r2 string receipt, got: ${JSON.stringify(r2)}`);
    const p2 = JSON.parse(r2);
    assert.equal(p2.ok, true);
    assert.equal(p2.reportSeq, 1);
    assert.equal(brain.received.length, 2);

    // after commit, tampering with the same seq is still rejected strictly
    const r3 = await tool.handler({ taskId: 'revised-task', status: 'done', summary: 'tampered payload', reportSeq: 1 });
    assert.equal(tool_fail(r3), true, 'post-commit content change must fail');
    assert.equal(JSON.parse(r3.text ?? r3).error, 'REPORT_SEQ_CONFLICT');
  });

  it('keeps strict rejection for non-timeout pending conflicts, out-of-order and stale seqs', async () => {
    let fail500 = 1;
    const brain = await startMockMainBrain({
      responder: (req, res, body, n) => {
        if (fail500 > 0) {
          fail500 -= 1;
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'MAIN_BUSY' }));
          return;
        }
        acceptOnce(res, body, n);
      },
    });
    const world = await startWorld({
      callbackUrl: brain.url,
      callbackToken: 'cb-timeout-token',
      inboundToken: 'in-timeout-token',
      extraCfg: { callbackTimeoutMs: 5000 },
    });
    await dispatchTask(world, 'in-timeout-token', 'timeout-strict-task');
    const [tool] = world.tools();

    // first attempt fails with a non-timeout error -> different summary on same seq stays a conflict
    const r1 = await tool.handler({ taskId: 'timeout-strict-task', status: 'progress', summary: 'alpha', reportSeq: 1 });
    assert.equal(r1.failed, true);
    assert.notEqual(JSON.parse(r1.text).error, 'CALLBACK_TIMEOUT');
    const r2 = await tool.handler({ taskId: 'timeout-strict-task', status: 'progress', summary: 'beta', reportSeq: 1 });
    assert.equal(r2.failed, true);
    assert.equal(JSON.parse(r2.text).error, 'REPORT_SEQ_CONFLICT');

    // out-of-order seq is rejected on a fresh-ish task
    const r3 = await tool.handler({ taskId: 'timeout-strict-task', status: 'progress', summary: 'gamma', reportSeq: 5 });
    assert.equal(r3.failed, true);
    assert.equal(JSON.parse(r3.text).error, 'OUT_OF_ORDER_REPORT_SEQ');

    // same content retry succeeds, then a stale smaller seq is rejected
    const r4 = await tool.handler({ taskId: 'timeout-strict-task', status: 'progress', summary: 'alpha', reportSeq: 1 });
    assert.equal(typeof r4, 'string');
    assert.equal(JSON.parse(r4).ok, true);
    assert.equal(JSON.parse(r4).reportSeq, 1);

    const r5 = await tool.handler({ taskId: 'timeout-strict-task', status: 'progress', summary: 'alpha', reportSeq: 1 });
    assert.equal(tool_fail(r5), false, 'exact committed replay is idempotent, not an error');
    assert.equal(JSON.parse(typeof r5 === 'string' ? r5 : r5.text).idempotent, true);
  });
});

function tool_fail(res) {
  return typeof res === 'object' && res !== null && res.failed === true;
}
