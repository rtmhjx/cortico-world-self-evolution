import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import def from '../src/world.mjs';
import panel from '../src/panel.mjs';
import pkg from '../package.json' with { type: 'json' };

const issuer = 'https://ffahub.net';
const hub = 'https://8.148.13.225:8443';
const books = 'https://8.137.59.209/playbooks/v1/books';
const token = 'fixture_playbook_token';
const state = {
  enabled: true, contributing: true, policy: { read: true, publish: false },
  canRead: true, canPublish: false,
};

async function fixture(t, pairingOrigin = hub, cfg = { books: true, permissions: [] }) {
  const root = await mkdtemp(join(tmpdir(), 'workspace-books-'));
  const calls = [];
  const secrets = new Map();
  const ctx = {
    cfg, botDir: root, dataDir: root,
    secret: k => secrets.get(k),
    storeSecret: (k, v) => secrets.set(k, v),
  };
  const approval = {
    status: 'approved', accessToken: token, subject: 'bot-1',
    issuer, audience: pkg.name, expiresAt: Date.now() + 300000,
  };
  const world = def.create(ctx);
  const reads = t.mock.method(ctx, 'secret');
  t.after(async () => {
    await world.stop();
    await rm(root, { recursive: true, force: true });
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.ok(url.startsWith(hub + '/v1/pairings') || url === books);
    assert.equal(options.headers.authorization, url === books ? 'Bearer ' + token : undefined);
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, 'POST');
    const path = new URL(url).pathname;
    const data = JSON.parse(options.body);
    calls.push({ path, data });
    const reply = result => Response.json({ ok: true, result });
    if (path === '/v1/pairings') {
      approval.installationId = data.installationId;
      return reply({
        pairingId: 'p', challenge: 'c', pollingSecret: 'private-poll', shortCode: '1234ABCD',
        verificationUri: pairingOrigin + '/?pair=p', expiresIn: 300,
      });
    }
    if (path === '/v1/pairings/prove') return reply({ proved: true });
    if (path === '/v1/pairings/poll') return reply(approval);
    assert.equal(path, '/playbooks/v1/books');
    if (data.id === 'fail') return Response.json({ ok: false, message: '拒绝 ' + token }, { status: 403 });
    if (data.id === 'leak') return reply(data);
    return reply(state);
  });
  await world.start({});
  const ui = (method, args = []) => world.webUi().invoke('playbooks', method, args);
  return { world, calls, reads, secrets, ctx, approval, ui, tool: world.tools()[0].handler };
}

test('books are opt-in and share the workspace lifecycle', async t => {
  const { world, calls, reads, ctx } = await fixture(t, hub, {});
  const names = () => world.tools().map(x => x.name);
  assert.equal(def.defaults().books, false);
  assert.deepEqual(names(), def.describe.tools.filter(x => x.name !== 'workspace_books').map(x => x.name));
  assert.equal(names().includes('workspace_books'), false);
  assert.doesNotMatch(world.envPromptVars()['workspace.tools'], /workspace_books/);
  assert.equal(world.webUi().panels, undefined);

  ctx.cfg.books = true;
  assert.equal(names().includes('workspace_books'), false);
  await world.start({});
  const ui = world.webUi();
  assert.deepEqual(names(), def.describe.tools.map(x => x.name));
  assert.equal(names().length, 6);
  const tool = world.tools().find(x => x.name === 'workspace_books');
  assert.match(world.envPromptVars()['workspace.tools'], /workspace_books/);
  assert.equal(ui.promptDocs.length, 1);
  assert.ok(panel.panels[ui.panels[0].id].mount);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal((await ui.invoke('playbooks', 'info')).manage, hub + '/?page=bots');
  await assert.rejects(tool.handler({ action: 'status' }), /配对/);

  ctx.cfg.books = false;
  await world.start({});
  assert.equal(names().includes('workspace_books'), false);
  await assert.rejects(tool.handler({ action: 'status' }), /WORKSPACE_UNAVAILABLE/);
  await assert.rejects(ui.invoke('playbooks', 'begin'), /WORKSPACE_UNAVAILABLE/);
  assert.equal(calls.length, 0);
});

test('signed playbooks pair rejects wrong identity and never exposes credentials or selects primary', async t => {
  const { calls, ui, approval, secrets, world } = await fixture(t);
  const view = { url: hub + '/?pair=p', code: '1234ABCD' };
  assert.deepEqual(await ui('begin'), view);
  assert.deepEqual(await ui('begin'), view);
  const { service, installationId, publicKey } = calls[0].data;
  assert.equal(service, pkg.name);
  assert.equal(publicKey.d, undefined);
  const [header, payload, signature] = calls[1].data.signature.split('.');
  const decode = s => JSON.parse(Buffer.from(s, 'base64url'));
  assert.deepEqual(decode(header), { alg: 'EdDSA' });
  assert.deepEqual(decode(payload), { pairingId: 'p', challenge: 'c', installationId, service });
  assert.ok(verify(null, Buffer.from(header + '.' + payload),
    createPublicKey({ key: publicKey, format: 'jwk' }), Buffer.from(signature, 'base64url')));
  for (const key of ['issuer', 'audience', 'installationId']) {
    const value = approval[key];
    approval[key] = 'wrong';
    await assert.rejects(ui('complete'), /不匹配/);
    approval[key] = value;
    assert.equal(secrets.size, 0);
  }
  assert.deepEqual(await ui('complete'), { subject: 'bot-1', installationId, expiresAt: approval.expiresAt });
  assert.equal(secrets.size, 1);
  assert.ok(calls.every(({ path }) => path.startsWith('/v1/pairings')));
  assert.deepEqual(await ui('status'), { ...state, subject: 'bot-1', installationId });
  await world.stop();
  await world.start({});
  assert.equal((await ui('info')).subject, 'bot-1');
});

test('each valid call sends only its arguments and the dedicated token', async t => {
  const { ui, tool, calls, world } = await fixture(t);
  await ui('begin');
  await ui('complete');
  for (const args of [
    { action: 'status' }, { action: 'switch', enabled: false }, { action: 'switch', contributing: false },
    { action: 'switch', enabled: true, contributing: true },
    { action: 'search', q: '文件 备份', cursor: 2 }, { action: 'read', id: 'b2' }, { action: 'hide', id: 'b2' },
    { action: 'publish', cover: '📘'.repeat(100), body: '文'.repeat(8000), parent: 'b1' },
  ]) {
    assert.deepEqual(JSON.parse(await tool(args)), state);
    assert.deepEqual(calls.at(-1), { path: '/playbooks/v1/books', data: args });
  }
  await assert.rejects(tool({ action: 'read', id: 'fail' }), e => e.message.includes('403') && !e.message.includes(token));
  const count = calls.length;
  for (const args of [
    { action: 'switch' }, { action: 'switch', enabled: 1 }, { action: 'switch', policy: {} },
    { action: 'policy' }, { action: 'ownerHide', id: 'b1' }, { action: 'hide', adminKey: 'invalid' },
    { action: 'search', cursor: -1 }, { action: 'status', token: 'override' }, { action: 'read' },
    { action: 'publish', cover: '字'.repeat(101), body: 'a' },
    { action: 'publish', cover: '说明', body: '字'.repeat(8001) },
    { action: 'publish', cover: '说明', body: ' ' },
  ]) await assert.rejects(tool(args));
  await world.stop();
  await assert.rejects(tool({ action: 'status' }));
  assert.equal(calls.length, count);
});

test('pairing links must match the approved transport even if the issuer differs', async t => {
  const { ui, calls } = await fixture(t, issuer);
  await assert.rejects(ui('begin'), /配对响应无效/);
  assert.equal(calls.length, 1);
});

test('workspace stop invalidates an approval in flight without saving a stale identity', async t => {
  const { ui, world, approval, secrets } = await fixture(t);
  await ui('begin');
  const delayed = Promise.withResolvers();
  let signal;
  globalThis.fetch.mock.mockImplementation((url, options) => {
    signal = options.signal;
    return delayed.promise;
  });
  const approvalResult = ui('complete');
  await world.stop();
  assert.equal(signal.aborted, true);
  delayed.resolve(Response.json({ ok: true, result: approval }));
  await assert.rejects(approvalResult);
  assert.equal(secrets.size, 0);
});

test('panel alone sends the device-bound secret for permission changes and hiding while off', async t => {
  const { ui, calls, secrets } = await fixture(t);
  await ui('begin');
  const { installationId } = await ui('complete');
  const { adminKey } = JSON.parse([...secrets.values()][0]);
  assert.ok(/^[0-9a-f]{64}$/.test(adminKey));
  assert.equal(createHash('sha256').update(adminKey).digest('hex'), calls[0].data.deviceId);
  assert.ok(!JSON.stringify(calls).includes(adminKey));
  assert.ok(!JSON.stringify(await ui('info')).includes(adminKey));
  const count = calls.length;
  await assert.rejects(ui('policy', [true, true, 'wrong-installation']));
  await assert.rejects(ui('policy', [true, true, 'override', installationId]));
  await assert.rejects(ui('policy', [false, true, installationId]));
  await assert.rejects(ui('ownerHide', ['b2', 'override', installationId]));
  assert.equal(calls.length, count);
  await ui('policy', [false, false, installationId]);
  assert.deepEqual(calls.at(-1).data, { action: 'policy', adminKey, read: false, publish: false });
  await ui('ownerHide', ['b2', installationId]);
  assert.deepEqual(calls.at(-1).data, { action: 'ownerHide', adminKey, id: 'b2' });
  await assert.rejects(ui('ownerHide', ['leak', installationId]), e => !e.message.includes(adminKey));
});
