import { command, project, hub, issuer } from './book-contract.mjs';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';

const label = '老活指南 · Bot 经验书库';
const books = 'https://8.137.59.209/playbooks/v1/books';
const manage = hub + '/?page=bots';
const secretName = 'WORKSPACE_BOOKS_INSTALLATION';
export const booksPanel = { id: 'playbooks', title: label };

async function post(url, data, signal, current) {
  const headers = { 'content-type': 'application/json' };
  if (current) headers.authorization = 'Bearer ' + current.accessToken;
  const target = current ? '书库' : 'Hub';
  let response, payload;
  try {
    response = await fetch(url, {
      method: 'POST', headers,
      body: JSON.stringify(data), redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    });
    payload = await response.json();
  } catch {
    throw Error('未能取得' + target + '响应。写入结果未知，请先核对。');
  }
  signal.throwIfAborted();
  if (current) {
    const serialized = JSON.stringify(payload);
    if (serialized.includes(current.accessToken) || serialized.includes(current.adminKey)) {
      throw Error('书库响应含敏感数据，HTTP ' + response.status);
    }
  }
  if (!response.ok || payload?.ok !== true || !payload.result) {
    // Pairing responses may contain credentials. Never forward their error text.
    const reason = current && typeof payload?.message === 'string' ? payload.message.slice(0, 200) : '';
    throw Error(target + '请求失败，HTTP ' + response.status + ' ' + reason);
  }
  return payload.result;
}

async function begin(signal) {
  const installationId = randomUUID();
  // The service checks the preimage against the Hub-verified deviceId on admin calls.
  const adminKey = randomBytes(32).toString('hex');
  const deviceId = createHash('sha256').update(adminKey).digest('hex');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const flow = await post(hub + '/v1/pairings', {
    service: project, installationId, deviceId, label: 'Cortico ' + label,
    publicKey: publicKey.export({ format: 'jwk' }),
  }, signal);
  const { pairingId, pollingSecret, challenge, shortCode, verificationUri, expiresIn } = flow;
  if (!pairingId || !pollingSecret || !challenge || !/^[A-Z0-9_-]{8}$/.test(shortCode)
      || verificationUri !== hub + '/?pair=' + encodeURIComponent(pairingId)
      || !Number.isInteger(expiresIn) || expiresIn <= 0) throw Error('Hub 配对响应无效');
  const encoded = [{ alg: 'EdDSA' }, { pairingId, challenge, installationId, service: project }]
    .map(v => Buffer.from(JSON.stringify(v)).toString('base64url')).join('.');
  const signature = encoded + '.' + sign(null, Buffer.from(encoded), privateKey).toString('base64url');
  const proof = { pairingId, pollingSecret };
  const expires = Date.now() + Math.min(300, expiresIn) * 1000;
  const result = await post(hub + '/v1/pairings/prove', { ...proof, signature }, signal);
  if (result.proved !== true) throw Error('Hub 未确认配对签名');
  return { proof, installationId, adminKey, expires, view: { code: shortCode, url: verificationUri } };
}

export function openBooks(ctx) {
  let lifetime = new AbortController();
  let pending, busy = false;

  function installation() {
    try { return JSON.parse(ctx.secret(secretName)); } catch { return null; }
  }

  function request(data, current, context) {
    if (!current?.accessToken || !current.adminKey || current.expiresAt <= Date.now()) {
      throw Error('请在老活指南面板配对 bot');
    }
    const signal = context?.signal ? AbortSignal.any([lifetime.signal, context.signal]) : lifetime.signal;
    signal.throwIfAborted();
    return post(books, data, signal, current);
  }

  async function handler(args, context) {
    return JSON.stringify(await request(command(args), installation(), context));
  }

  async function invoke(panel, method, args = []) {
    if (panel !== booksPanel.id) throw Error('未知面板');
    const current = installation();
    const identity = { subject: current?.subject, installationId: current?.installationId };
    if (method === 'policy' || method === 'ownerHide') {
      if (!current || !Array.isArray(args) || args.at(-1) !== current.installationId) throw Error('安装已变更，请刷新面板');
      const data = { action: method, adminKey: current.adminKey };
      if (method === 'policy') {
        const [read, publish] = args;
        if (args.length !== 3 || typeof read !== 'boolean' || typeof publish !== 'boolean' || (publish && !read)) {
          throw Error('权限无效，允许投稿需要先允许查阅');
        }
        Object.assign(data, { read, publish });
      } else {
        if (args.length !== 2 || typeof args[0] !== 'string' || !args[0].trim()) throw Error('请输入书号');
        data.id = args[0].trim();
      }
      return request(data, current);
    }
    if (!Array.isArray(args) || args.length) throw Error('此操作不接受参数');
    if (method === 'status') {
      return { ...await request({ action: 'status' }, current), ...identity };
    }
    if (method === 'info') {
      return { manage, ...identity, expiresAt: current?.expiresAt };
    }
    if (busy) throw Error('正在配对，请稍后重试');
    const { signal } = lifetime;
    signal.throwIfAborted();
    busy = true;
    try {
      if (pending?.expires <= Date.now()) pending = undefined;
      if (method === 'begin') {
        pending ??= await begin(signal);
        return pending.view;
      }
      if (method !== 'complete' || !pending) throw Error('请先发起配对');
      const result = await post(hub + '/v1/pairings/poll', pending.proof, signal);
      signal.throwIfAborted();
      if (result.status !== 'approved') throw Error('请先在 Hub 核对短码并授权');
      const { subject, accessToken, expiresAt, installationId } = result;
      if (result.issuer !== issuer || result.audience !== project || installationId !== pending.installationId
          || typeof subject !== 'string' || !subject || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()
          || typeof accessToken !== 'string' || !/^[a-zA-Z0-9_-]{8,2048}$/.test(accessToken)) {
        throw Error('Hub 授权无效或身份不匹配');
      }
      try {
        ctx.storeSecret(secretName, JSON.stringify({ subject, accessToken, expiresAt, installationId, adminKey: pending.adminKey }));
      } catch {
        throw Error('宿主未能保存授权，请检查凭证存储');
      }
      pending = undefined;
      lifetime.abort();
      lifetime = new AbortController();
      return { subject, installationId, expiresAt };
    } finally {
      busy = false;
    }
  }

  return { handler, invoke, close() { lifetime.abort(); pending = undefined; } };
}
