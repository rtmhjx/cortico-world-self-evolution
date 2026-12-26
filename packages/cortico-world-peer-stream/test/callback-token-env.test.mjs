import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import worldDef from '../src/world.mjs';

const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'peer-stream-cb-env-'));
  tempDirs.push(dir);
  return dir;
}

function createMockHost() {
  const pushed = [];
  return {
    pushed,
    async pushEvent(event, opts) {
      const record = { cursor: pushed.length + 1, ...event };
      pushed.push({ event: record, opts });
      return record;
    },
    log: {
      info() {},
      warn() {},
      error() {},
    },
  };
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('regression: callbackToken env fallback in resolveSettings()', () => {
  it('resolves non-empty callbackToken from process.env via callbackTokenSecret without ctx.secret', async (t) => {
    const dir = makeTempDir();
    const expectedCbToken = 'cb-env-custom-secret-01';
    t.mock.property(process, 'env', {
      ...process.env,
      CUSTOM_PEER_CB_TOKEN: expectedCbToken,
    });

    const world = worldDef.create({
      cfg: {
        ...worldDef.defaults(),
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        token: 'inbound-tok-01',
        callbackTokenSecret: 'CUSTOM_PEER_CB_TOKEN',
      },
      dataDir: dir,
      botDir: dir,
    });
    t.after(() => world.stop());

    await world.start(createMockHost());
    assert.equal(world.settings.callbackToken, expectedCbToken);
  });

  it('sends Bearer token resolved from PEER_CALLBACK_TOKEN env when ctx.secret is omitted', async (t) => {
    const dir = makeTempDir();
    const defaultCbToken = 'cb-env-default-secret-02';
    const received = [];

    const srv = createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${defaultCbToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'UNAUTHORIZED' }));
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, server_seq: received.length }));
    });
    await new Promise((resolveListen, rejectListen) => {
      srv.once('error', rejectListen);
      srv.listen(0, '127.0.0.1', resolveListen);
    });
    t.after(async () => {
      srv.closeIdleConnections?.();
      srv.closeAllConnections?.();
      await new Promise((r) => srv.close(r));
    });

    const cbPort = srv.address().port;
    t.mock.property(process, 'env', {
      ...process.env,
      PEER_CALLBACK_TOKEN: defaultCbToken,
    });

    const inboundToken = 'inbound-tok-02';
    const world = worldDef.create({
      cfg: {
        ...worldDef.defaults(),
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        token: inboundToken,
        callbackUrl: `http://127.0.0.1:${cbPort}/v1/messages`,
      },
      dataDir: dir,
      botDir: dir,
    });
    t.after(() => world.stop());

    await world.start(createMockHost());
    assert.equal(world.settings.callbackToken, defaultCbToken);

    const peerBase = `http://127.0.0.1:${world.address().port}`;
    const dispatchRes = await fetch(`${peerBase}/v1/tasks`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${inboundToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        taskId: 'cb-env-task-1',
        kind: 'dispatch',
        text: 'Verify callback token env fallback',
      }),
    });
    assert.equal(dispatchRes.status, 200);
    const dispatchJson = await dispatchRes.json();

    const reportTool = world.tools().find((tool) => tool.name === 'peer_report');
    const reportRaw = await reportTool.handler({
      taskId: 'cb-env-task-1',
      status: 'done',
      assignmentRev: dispatchJson.task.assignmentRev,
      epoch: dispatchJson.task.epoch,
      hop: dispatchJson.task.hop,
      reportSeq: 1,
      summary: 'Callback delivered with env Bearer token.',
    });
    const reportJson = JSON.parse(reportRaw);
    assert.equal(reportJson.ok, true);
    assert.equal(reportJson.callbackStatus, 200);
    assert.equal(reportJson.serverSeq, 1);
    assert.equal(received.length, 1);
    assert.match(received[0].text, /task=cb-env-task-1/);
    assert.match(received[0].text, /Callback delivered with env Bearer token\./);
  });
});
