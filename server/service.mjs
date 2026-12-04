import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { hub, issuer, project } from '../src/book-contract.mjs';
import { fail, initialize, operate } from './library.mjs';

async function authenticate(secret, token) {
  const response = await fetch(hub + '/v1/introspect', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
    headers: {
      'content-type': 'application/json',
      authorization: 'Basic ' + Buffer.from(project + ':' + secret).toString('base64'),
    },
    body: JSON.stringify({ token }),
  });
  const { ok, result: auth } = await response.json();
  if (!response.ok || ok !== true) fail('FFA 暂不可用', 503);
  if (
    auth?.active !== true ||
    auth.principalType !== 'bot' ||
    auth.role !== 'connector' ||
    auth.issuer !== issuer ||
    auth.audience !== project ||
    !Array.isArray(auth.scope) ||
    !auth.scope.includes('bot:connect') ||
    !auth.subject ||
    auth.botId !== auth.subject ||
    !auth.installationId ||
    auth.authorizationId !== project + ':' + auth.installationId ||
    !/^[a-f0-9]{64}$/.test(auth.deviceId) ||
    !Number.isSafeInteger(auth.expiresAt) ||
    auth.expiresAt <= Date.now()
  )
    fail('书库配对无效或已撤销', 403);
  return auth;
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) fail('内容过长', 413);
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (value && typeof value.action === 'string') return value;
  } catch {}
  fail('无效的书库请求');
}

export function createService({ secret, dbPath }) {
  const db = new DatabaseSync(dbPath);
  initialize(db);
  const server = createServer({ requestTimeout: 15000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      if (req.method !== 'POST' || req.url !== '/playbooks/v1/books') fail('无此接口', 404);
      if (!secret) fail('等待 FFA 项目开通', 503);
      const token = /^Bearer ([\w-]{8,512})$/.exec(req.headers.authorization ?? '')?.[1];
      if (!token) fail('缺少安装凭证', 401);
      const input = await readJson(req);
      const auth = await authenticate(secret, token);
      // A new pairing never inherits consent, even when its installation ID is reused.
      const grant = createHash('sha256').update(token).digest('hex');
      db.exec('BEGIN IMMEDIATE');
      let result;
      try {
        result = operate(db, auth, grant, input);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      res.end(JSON.stringify({ ok: true, result }));
    } catch (e) {
      res.statusCode = e.status ?? 503;
      res.end(JSON.stringify({ ok: false, message: e.status ? e.message : '书库暂不可用' }));
    }
  });
  server.maxConnections = 64;
  server.on('close', () => db.close());
  return server;
}

if (import.meta.main) {
  process.umask(0o077);
  createService({ secret: process.env.FFA_SERVICE_SECRET, dbPath: 'books.sqlite' }).listen(
    18171,
    '127.0.0.1',
  );
}
