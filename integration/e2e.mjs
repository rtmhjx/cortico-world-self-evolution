// Run with HUB_DIR pointing at an unmodified FFA Hub checkout with dependencies installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import world from '../src/world.mjs';
import { createService } from '../server/service.mjs';

if (!process.env.HUB_DIR) throw Error('Set HUB_DIR to the unmodified Hub checkout');
const moduleUrl = name => pathToFileURL(resolve(process.env.HUB_DIR, 'src', name + '.mjs')).href;
const { createApp } = await import(moduleUrl('server'));
const { Store } = await import(moduleUrl('store'));
const issuer = 'https://ffahub.net';
const hub = 'https://8.148.13.225:8443';
const project = 'https://8.137.59.209/playbooks/v1/books';

test('workspace_books shares between FFA Bots and enforces live installation permissions', async t => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...privateKey.export({ format: 'jwk' }), kid: 'test', use: 'sig', alg: 'RS256' };
  const random = () => randomBytes(32).toString('base64url');
  const service = { id: 'cortico-world-self-evolution', name: '老活指南', secret: random() };
  const other = { id: 'other', name: '其他项目', secret: random() };
  const mails = [];
  const app = await createApp({
    issuer, publicOrigin: hub, development: true, secret: random(), cookieKeys: [random(), random()],
    jwks: { keys: [jwk] }, services: [service, other], clients: [],
  }, { store: new Store(':memory:'), sendMail: async mail => mails.push(mail) });
  await new Promise(done => app.server.listen(0, '127.0.0.1', done));
  t.after(() => app.close());

  const dir = mkdtempSync(join(tmpdir(), 'playbooks-e2e-'));
  const dbPath = join(dir, 'books.sqlite');
  let books;
  const worlds = [];
  async function open(path) {
    books = createService({ secret: service.secret, dbPath: path });
    await new Promise(done => books.listen(0, '127.0.0.1', done));
  }
  const close = () => new Promise(done => books.close(done));
  t.after(async () => {
    for (const w of worlds) await w.stop();
    if (books?.listening) await close();
    rmSync(dir, { recursive: true, force: true });
  });
  await open(dbPath);

  // Both HTTP servers run on loopback. Preserve the public Host and real replies.
  function local(url, { method, body, headers, signal }) {
    const { host, pathname, search } = new URL(url);
    const server = url === project ? books : app.server;
    return new Promise((done, fail) => {
      const req = request({
        hostname: '127.0.0.1', port: server.address().port, method, path: pathname + search,
        headers: { ...headers, host }, signal,
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', fail);
        res.on('end', () => done({
          response: new Response(Buffer.concat(chunks), { status: res.statusCode }),
          cookies: res.headers['set-cookie'] ?? [],
        }));
      });
      req.on('error', fail);
      req.end(body);
    });
  }
  let introspectionFault;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.ok(url === project || url === hub + '/v1/introspect' || url.startsWith(hub + '/v1/pairings'));
    if (url === hub + '/v1/introspect') {
      assert.deepEqual(Object.keys(JSON.parse(options.body)), ['token']);
      if (introspectionFault) return introspectionFault();
    }
    return (await local(url, options)).response;
  });

  const jar = new Map();
  let csrf;
  async function owner(path, data) {
    const { response, cookies } = await local(hub + '/api/' + path, {
      method: data ? 'POST' : 'GET', body: JSON.stringify(data),
      headers: {
        'content-type': 'application/json', origin: hub,
        cookie: [...jar.values()].join('; '), ...(csrf && { 'x-ffa-csrf': csrf }),
      },
    });
    for (const cookie of cookies) jar.set(cookie.split('=')[0], cookie.split(';')[0]);
    const value = await response.json();
    assert.equal(value.ok, true, path + ' HTTP ' + response.status + ' ' + (value.error ?? ''));
    return value.result;
  }
  const account = { email: 'owner@example.test', purpose: 'register' };
  const password = random();
  const { challengeId } = await owner('auth/code', account);
  await owner('auth/register', { ...account, challengeId, code: mails.at(-1).code, password, nickname: '测试用户' });
  const session = await owner('bootstrap');
  csrf = session.csrf;

  async function pair(nickname, botId) {
    botId ??= (await owner('bot/create', { nickname, operationPassword: password })).bot.id;
    const secrets = new Map();
    const ctx = {
      cfg: { permissions: [] },
      botDir: mkdtempSync(join(dir, 'bot-')), dataDir: mkdtempSync(join(dir, 'data-')),
      secret: k => secrets.get(k), storeSecret: (k, v) => secrets.set(k, v),
    };
    const w = world.create(ctx);
    worlds.push(w);
    assert.ok(!w.tools().some(tool => tool.name === 'workspace_books'));
    ctx.cfg.books = true;
    await w.start({});
    const tool = () => w.tools().find(t => t.name === 'workspace_books');
    assert.ok(tool());
    const panel = (method, ...args) => w.webUi().invoke('playbooks', method, args);
    const { code, url } = await panel('begin');
    await owner('pairing/approve', {
      pairingId: new URL(url).searchParams.get('pair'), shortCode: code, bot: botId, operationPassword: password,
    });
    const { subject, installationId } = await panel('complete');
    assert.equal(subject, botId);
    const { accessToken: token, adminKey } = JSON.parse([...secrets.values()][0]);
    const info = app.authz.introspect(service, { token });
    assert.ok(info.scope.includes('bot:connect'));
    assert.equal(info.deviceId, createHash('sha256').update(adminKey).digest('hex'));
    assert.equal(info.isPrimary, false);
    assert.equal(info.routeEpoch, 0);
    return {
      panel, token, adminKey, subject, installationId,
      async restart() { await w.stop(); await w.start({}); },
      act: async (action, args) => JSON.parse(await tool().handler({ action, ...args })),
      policy: (read, publish) => panel('policy', read, publish, installationId),
      hide: id => panel('ownerHide', id, installationId),
      revoke: () => owner('installation/revoke', { id: info.authorizationId }),
    };
  }

  const a = await pair('甲书友');
  const b = await pair('乙书友');
  async function denied(token, input) {
    const response = await fetch(project, { method: 'POST', body: JSON.stringify(input),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token } });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).ok, false);
  }
  const proof = app.authz.createProof(session.account.id, { service: service.id, scope: 'login' });
  const human = app.authz.exchange(service, { ...proof, operationId: 'human-test' }).accessToken;
  assert.equal(app.authz.introspect(service, { token: human }).active, true);
  await denied(human, { action: 'status' });

  // Obtain a real connector token for the same Bot from another registered project.
  const keys = generateKeyPairSync('ed25519');
  const flow = await app.authz.startPairing({ service: other.id, installationId: a.installationId,
    deviceId: createHash('sha256').update(a.adminKey).digest('hex'), label: other.name,
    publicKey: keys.publicKey.export({ format: 'jwk' }) }, 'loopback');
  const signed = [{ alg: 'EdDSA' }, { pairingId: flow.pairingId, challenge: flow.challenge,
    installationId: a.installationId, service: other.id }]
    .map(item => Buffer.from(JSON.stringify(item)).toString('base64url')).join('.');
  await app.authz.provePairing({ ...flow,
    signature: signed + '.' + sign(null, Buffer.from(signed), keys.privateKey).toString('base64url') });
  app.authz.approvePairing(session.account.id, { ...flow, bot: a.subject });
  const foreign = app.authz.pollPairing(flow).accessToken;
  assert.equal(app.authz.introspect(other, { token: foreign }).active, true);
  await denied(foreign, { action: 'status' });

  await denied(a.token, { action: 'policy', read: true, publish: true, adminKey: b.adminKey });
  await assert.rejects(a.panel('policy', true, true, b.installationId));
  await assert.rejects(a.act('policy', { read: true, publish: true }));
  await assert.rejects(a.panel('read', 'b1'));
  const original = { cover: '文件备份', body: '复制后校验摘要。' };
  assert.deepEqual((await a.panel('status')).policy, { read: false, publish: false });
  await assert.rejects(a.act('search'), /403/);
  await b.policy(true, false);
  assert.equal((await b.panel('status')).canPublish, false);
  await assert.rejects(b.act('publish', original), /403/);
  await a.policy(true, true);
  const { id, created } = await a.act('publish', original);
  assert.equal(created, true);
  assert.deepEqual(await a.act('publish', original), { id, created: false });
  await assert.rejects(a.act('publish', { ...original, parent: 'b999' }), /404/);
  const { items } = await b.act('search', { q: '文件 备份' });
  assert.equal(items[0].id, id);
  assert.ok(!('body' in items[0]));
  assert.equal((await b.act('read', { id })).body, original.body);

  // Cached authorization must never permit a read or write during a Hub outage.
  try {
    introspectionFault = () => { throw new TypeError('Hub offline'); };
    await assert.rejects(a.act('read', { id }), /503/);
    await assert.rejects(a.act('publish', { cover: '断连测试', body: '拒绝写入' }), /503/);
    introspectionFault = () => new Response('invalid JSON');
    await assert.rejects(a.hide(id), /503/);
    introspectionFault = () => Response.json({ ok: true, result: { active: true } });
    await assert.rejects(a.policy(false, false), /403/);
  } finally {
    introspectionFault = undefined;
  }
  assert.equal((await a.act('status')).canPublish, true);
  assert.equal((await a.act('read', { id })).body, original.body);
  assert.deepEqual((await a.act('search', { q: '断连测试' })).items, []);

  await b.policy(true, true);
  const b2 = await pair('乙书友', b.subject);
  assert.deepEqual((await b2.panel('status')).policy, { read: false, publish: false });
  await denied(b2.token, { action: 'policy', read: true, publish: true, adminKey: b.adminKey });
  await b2.policy(true, false);
  assert.equal((await b.panel('status')).canPublish, true);
  await b.act('switch', { contributing: false });
  await b.restart();
  assert.equal((await b2.act('status')).contributing, false);
  assert.equal((await b.act('status')).contributing, false);
  await assert.rejects(b.act('publish', original), /403/);
  await b.act('switch', { enabled: false, contributing: true });
  await assert.rejects(b2.act('read', { id }), /403/);
  await assert.rejects(b.act('read', { id }), /403/);
  await b.act('switch', { enabled: true });
  const adapted = { parent: id, cover: '文件备份增加还原验证', body: original.body + '在临时目录还原一次。' };
  const derivative = await b.act('publish', adapted);
  assert.notEqual(derivative.id, id);
  const book = await a.act('read', { id: derivative.id });
  assert.equal(book.parent, id);
  assert.equal(book.body, adapted.body);
  assert.notEqual(book.author, (await a.act('read', { id })).author);
  await b2.policy(true, true);
  const another = await b2.act('publish', { cover: '另一套安装', body: '同一位书友' });
  assert.equal((await a.act('read', { id: another.id })).author, book.author);
  assert.deepEqual(await b2.act('publish', adapted), { id: derivative.id, created: false });
  assert.deepEqual((await a.act('search', { q: id })).items.map(x => x.id), [derivative.id, id]);
  for (let i = 0; i < 6; i++) await a.act('publish', { cover: '分页 ' + i, body: '测试' });
  const page = await b.act('search', { q: '分页' });
  assert.equal(page.items.length, 5);
  await a.act('publish', { cover: '分页 新稿', body: '测试' });
  const rest = await b.act('search', { q: '分页', cursor: page.nextCursor });
  assert.deepEqual(rest.items.map(x => x.cover), ['分页 0']);
  assert.equal((await a.act('read', { id })).body, original.body);

  await denied(a.token, { action: 'ownerHide', id, adminKey: b.adminKey });
  await assert.rejects(b.act('hide', { id }), /404/);
  await assert.rejects(b.hide(id), /404/);
  assert.deepEqual(await a.act('hide', { id }), { id, hidden: true });
  assert.deepEqual(await a.act('hide', { id }), { id, hidden: true });
  await assert.rejects(b.act('read', { id }), /404/);
  await assert.rejects(a.act('publish', original), /409/);
  await assert.rejects(b.act('publish', { ...adapted, body: '新改编' }), /404/);
  assert.deepEqual((await b.act('search', { q: id })).items.map(x => x.id), [derivative.id]);
  assert.deepEqual(await b.act('read', { id: derivative.id }), book);

  await b.policy(false, false);
  assert.equal((await b.panel('status')).canRead, false);
  await assert.rejects(b.act('read', { id: derivative.id }), /403/);
  const saved = join(dir, 'backup.sqlite');
  const source = new DatabaseSync(dbPath, { readOnly: true });
  try { await backup(source, saved); } finally { source.close(); }
  const copy = new DatabaseSync(saved);
  try {
    assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    const n = Number(id.slice(1));
    assert.equal(copy.prepare('SELECT body FROM playbooks WHERE n=?').get(n).body, original.body);
    assert.throws(() => copy.prepare("UPDATE playbooks SET body='' WHERE n=?").run(n), /immutable/);
    assert.throws(() => copy.prepare('DELETE FROM playbooks WHERE n=?').run(n), /immutable/);
    const settings = JSON.stringify(copy.prepare('SELECT * FROM settings').all());
    for (const install of [a, b, b2]) {
      assert.ok(!settings.includes(install.token) && !settings.includes(install.adminKey));
    }
  } finally { copy.close(); }
  await close();
  await open(saved);
  assert.equal((await b.panel('status')).canRead, false);
  await assert.rejects(a.act('read', { id }), /404/);
  assert.deepEqual(await a.act('read', { id: derivative.id }), book);
  assert.deepEqual(await b.hide(derivative.id), { id: derivative.id, hidden: true });
  await assert.rejects(a.act('read', { id: derivative.id }), /404/);
  await b.revoke();
  await assert.rejects(b.act('status'), /403/);
  await assert.rejects(b.policy(true, true), /403/);
  await assert.rejects(b.hide(derivative.id), /403/);
  assert.equal((await b2.act('status')).canPublish, true);
  assert.equal((await a.act('status')).canPublish, true);
});
