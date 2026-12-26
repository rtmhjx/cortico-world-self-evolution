import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Writable } from 'node:stream';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const cliPath = process.env.PEER_CLI_MODULE
  ? resolve(process.env.PEER_CLI_MODULE)
  : resolve(import.meta.dirname, '../src/peer-cli.mjs');

const {
  evaluateHeartbeatStaleness,
  formatAgeHuman,
  formatCompactStatus,
  runCli,
  selectHeartbeatTimestamp,
} = await import(pathToFileURL(cliPath).href);

function createBufferStream() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  stream.text = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

async function withMockStatusServer(getPayload, fn) {
  const token = 'test-token-heartbeat-alert';
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'UNAUTHORIZED' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(getPayload()));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    await fn({ url: `http://127.0.0.1:${port}`, token });
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test('formatAgeHuman formats seconds, minutes, hours, and days', () => {
  assert.equal(formatAgeHuman(0), '0s');
  assert.equal(formatAgeHuman(42), '42s');
  assert.equal(formatAgeHuman(125), '2m5s');
  assert.equal(formatAgeHuman(3660), '1h1m');
  assert.equal(formatAgeHuman(6 * 86400 + 3600), '6d1h');
});

test('selectHeartbeatTimestamp picks the freshest valid timestamp across fields', () => {
  const picked = selectHeartbeatTimestamp({
    lastReportAt: '2026-12-19T15:09:42.561Z',
    runPhase: { state: 'idle', enteredAt: '2026-12-20T10:19:57.000Z' },
    lastTurnEnded: { at: 'not-a-date' },
    tasks: {
      't-1': { updatedAt: '2026-12-20T08:00:00.000Z' },
    },
  });
  assert.equal(picked.source, 'runPhase.enteredAt');
  assert.equal(picked.at, '2026-12-20T10:19:57.000Z');
});

test('evaluateHeartbeatStaleness returns null for empty or fresh status', () => {
  const nowMs = Date.parse('2026-12-26T09:00:00.000Z');
  assert.equal(evaluateHeartbeatStaleness({ epoch: 0, tasks: {} }, { nowMs }), null);
  assert.equal(
    evaluateHeartbeatStaleness({ lastReportAt: '2026-12-26T08:30:00.000Z' }, { nowMs }),
    null,
  );
  // Future clock skew clamps to 0s (not stale)
  assert.equal(
    evaluateHeartbeatStaleness({ heartbeatAt: '2026-12-26T09:05:00.000Z' }, { nowMs }),
    null,
  );
});

test('evaluateHeartbeatStaleness emits warn (>1h) and critical (>24h)', () => {
  const nowMs = Date.parse('2026-12-26T09:00:00.000Z');

  const warn = evaluateHeartbeatStaleness(
    { lastReportAt: '2026-12-26T06:45:00.000Z' },
    { nowMs },
  );
  assert.equal(warn.level, 'warn');
  assert.equal(warn.ageHuman, '2h15m');
  assert.equal(warn.thresholdSec, 3600);
  assert.equal(warn.source, 'lastReportAt');
  assert.match(warn.message, /2h15m/);

  const crit = evaluateHeartbeatStaleness(
    { lastReportAt: '2026-12-19T15:09:42.561Z' },
    { nowMs },
  );
  assert.equal(crit.level, 'critical');
  assert.equal(crit.thresholdSec, 86400);
  assert.match(crit.ageHuman, /^6d17h$/);
  assert.match(crit.message, /6d17h/);
});

test('evaluateHeartbeatStaleness clamps warnSec down when critSec < warnSec', () => {
  const nowMs = Date.parse('2026-12-26T09:00:00.000Z');
  const crit = evaluateHeartbeatStaleness(
    { heartbeatAt: '2026-12-26T08:50:00.000Z' },
    { nowMs, warnSec: 3600, critSec: 300 },
  );
  assert.equal(crit.level, 'critical');
  assert.equal(crit.thresholdSec, 300);
});

test('formatCompactStatus preserves prefix and appends staleHeartbeat only when stale', () => {
  const nowMs = Date.parse('2026-12-26T09:00:00.000Z');
  const freshLine = formatCompactStatus(
    {
      epoch: 3,
      runPhase: { state: 'idle' },
      lastReportAt: '2026-12-26T08:55:00.000Z',
    },
    { nowMs },
  );
  assert.match(freshLine, /^task=idle status=idle phase=idle hop=- epoch=3 unreadSteers=0 idleWhileRunningMs=0 /);
  assert.ok(!freshLine.includes('staleHeartbeat='));

  const critLine = formatCompactStatus(
    {
      epoch: 3,
      runPhase: { state: 'idle' },
      lastReportAt: '2026-12-19T15:09:42.561Z',
    },
    { nowMs },
  );
  assert.match(critLine, /^task=idle status=idle phase=idle hop=- epoch=3 /);
  assert.match(critLine, /staleHeartbeat=CRIT\(age=6d17h,source=lastReportAt,last=2026-12-19T15:09:42\.561Z\)$/);
});

test('runCli status outputs staleHeartbeatWarning in JSON and tag in --compact', async () => {
  const oldTs = '2026-12-19T15:09:42.561Z';
  const payload = {
    ok: true,
    epoch: 3,
    assignmentRev: 4,
    lastReportSeq: 1,
    activeTaskId: null,
    activeTask: null,
    runPhase: { state: 'idle' },
    lastReportAt: oldTs,
    unreadSteerCount: 0,
    idleWhileRunningMs: 0,
    tasks: {},
  };

  await withMockStatusServer(() => payload, async ({ url, token }) => {
    const outJson = createBufferStream();
    const errJson = createBufferStream();
    const codeJson = await runCli(
      ['status', '--url', url],
      { env: { PEER_STREAM_TOKEN: token }, stdout: outJson, stderr: errJson },
    );
    assert.equal(codeJson, 0, errJson.text());
    const parsed = JSON.parse(outJson.text());
    assert.equal(parsed.epoch, 3);
    assert.equal(parsed.staleHeartbeatWarning.level, 'critical');
    assert.equal(parsed.staleHeartbeatWarning.source, 'lastReportAt');
    assert.equal(parsed.staleHeartbeatWarning.lastSeenAt, oldTs);
    assert.match(parsed.staleHeartbeatWarning.message, /副实例上次心跳\/状态更新距今/);

    const outCompact = createBufferStream();
    const errCompact = createBufferStream();
    const codeCompact = await runCli(
      ['status', '--url', url, '--compact'],
      { env: { PEER_STREAM_TOKEN: token }, stdout: outCompact, stderr: errCompact },
    );
    assert.equal(codeCompact, 0, errCompact.text());
    assert.match(outCompact.text().trim(), /staleHeartbeat=CRIT\(/);
  });
});

test('runCli status omits staleHeartbeatWarning when timestamp is fresh or custom threshold is high', async () => {
  const recentTs = new Date(Date.now() - 120_000).toISOString();
  const payload = {
    ok: true,
    epoch: 3,
    activeTaskId: null,
    activeTask: null,
    runPhase: { state: 'idle' },
    lastReportAt: recentTs,
    unreadSteerCount: 0,
    idleWhileRunningMs: 0,
    tasks: {},
  };

  await withMockStatusServer(() => payload, async ({ url, token }) => {
    const out1 = createBufferStream();
    const err1 = createBufferStream();
    assert.equal(
      await runCli(['status', '--url', url], { env: { PEER_STREAM_TOKEN: token }, stdout: out1, stderr: err1 }),
      0,
    );
    const parsed1 = JSON.parse(out1.text());
    assert.equal('staleHeartbeatWarning' in parsed1, false);

    // Lower threshold via CLI flag triggers warn on 2m-old heartbeat
    const out2 = createBufferStream();
    const err2 = createBufferStream();
    assert.equal(
      await runCli(
        ['status', '--url', url, '--stale-warn-sec', '60', '--stale-crit-sec', '3600'],
        { env: { PEER_STREAM_TOKEN: token }, stdout: out2, stderr: err2 },
      ),
      0,
    );
    const parsed2 = JSON.parse(out2.text());
    assert.equal(parsed2.staleHeartbeatWarning.level, 'warn');
  });
});
