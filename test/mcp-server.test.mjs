import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFrameReader, formatFrame } from '../src/mcp/framing.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI_PATH = join(REPO_ROOT, 'bin', 'cortico-wse.mjs');

function startMcpClient(args = [], { mode = 'ndjson', env = {} } = {}) {
  const child = spawn(process.execPath, [CLI_PATH, 'mcp', ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const stderrChunks = [];
  const rawStdoutChunks = [];
  const queue = [];
  const waiters = [];
  let nextId = 1;

  child.stderr.on('data', chunk => stderrChunks.push(chunk.toString('utf8')));

  const reader = createFrameReader({
    onMessage(msg) {
      if (waiters.length > 0) waiters.shift().resolve(msg);
      else queue.push(msg);
    },
    onParseError(err) {
      if (waiters.length > 0) waiters.shift().reject(err);
    },
  });

  child.stdout.on('data', chunk => {
    rawStdoutChunks.push(chunk.toString('utf8'));
    reader.push(chunk);
  });

  const exitPromise = new Promise(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });

  function nextMessage(timeoutMs = 10_000) {
    if (queue.length > 0) return Promise.resolve(queue.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex(w => w.resolve === wrappedResolve);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`Timeout waiting for MCP response. stderr=${stderrChunks.join('')}`));
      }, timeoutMs);
      const wrappedResolve = value => { clearTimeout(timer); resolve(value); };
      const wrappedReject = err => { clearTimeout(timer); reject(err); };
      waiters.push({ resolve: wrappedResolve, reject: wrappedReject });
    });
  }

  async function request(method, params) {
    const id = nextId++;
    const payload = { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
    child.stdin.write(formatFrame(payload, mode));
    const notifications = [];
    while (true) {
      const resp = await nextMessage();
      assert.equal(resp.jsonrpc, '2.0');
      if (resp.id === undefined && typeof resp.method === 'string') {
        notifications.push(resp);
        continue;
      }
      assert.equal(resp.id, id);
      if (notifications.length > 0) resp._notifications = notifications;
      return resp;
    }
  }

  function notify(method, params) {
    const payload = { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) };
    child.stdin.write(formatFrame(payload, mode));
  }

  function sendRaw(text) {
    child.stdin.write(text);
  }

  async function closeClean() {
    if (!child.stdin.writableEnded) child.stdin.end();
    const res = await exitPromise;
    return { ...res, stderr: stderrChunks.join(''), stdout: rawStdoutChunks.join('') };
  }

  return { child, request, notify, sendRaw, nextMessage, closeClean };
}

describe('MCP stdio server (zero-dependency JSON-RPC 2.0)', () => {
  it('completes initialize -> initialized -> ping -> tools/list with safe default surface and CRUD + conflict protection', async () => {
    const base = mkdtempSync(join(tmpdir(), 'wse-mcp-crud-'));
    const root = join(base, 'ws');
    const dataDir = join(base, 'data');
    mkdirSync(root, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const client = startMcpClient(['--root', root, '--data-dir', dataDir]);
    try {
      const init = await client.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      });
      assert.equal(init.error, undefined);
      assert.equal(init.result.protocolVersion, '2025-03-26');
      assert.equal(init.result.serverInfo.name, 'cortico-world-self-evolution');
      assert.ok(init.result.capabilities.tools);

      client.notify('notifications/initialized');

      const ping = await client.request('ping');
      assert.deepEqual(ping.result, {});

      const list = await client.request('tools/list');
      const names = list.result.tools.map(t => t.name).sort();
      assert.deepEqual(names, ['workspace_edit', 'workspace_read', 'workspace_write']);
      assert.equal(names.includes('workspace_run'), false);
      assert.equal(names.includes('workspace_subagent'), false);
      assert.equal(names.some(n => n.includes('apply')), false);

      // Write new file
      const writeRes = await client.request('tools/call', {
        name: 'workspace_write',
        arguments: { path: 'notes/demo.txt', text: 'hello world\nline two\n' },
      });
      assert.equal(writeRes.result.isError, false);
      const writeData = JSON.parse(writeRes.result.content[0].text);
      assert.equal(writeData.created, true);
      assert.ok(writeData.version);

      // Read back file
      const readRes = await client.request('tools/call', {
        name: 'workspace_read',
        arguments: { path: 'notes/demo.txt' },
      });
      assert.equal(readRes.result.isError, false);
      const readData = JSON.parse(readRes.result.content[0].text);
      assert.equal(readData.text, 'hello world\nline two\n');
      assert.equal(readData.version, writeData.version);

      // Atomic edit with version
      const editRes = await client.request('tools/call', {
        name: 'workspace_edit',
        arguments: {
          path: 'notes/demo.txt',
          version: readData.version,
          edits: [{ oldString: 'world', newString: 'mcp' }],
        },
      });
      assert.equal(editRes.result.isError, false);
      const editData = JSON.parse(editRes.result.content[0].text);
      assert.equal(editData.replacements, 1);
      assert.notEqual(editData.version, readData.version);

      // Stale version conflict must fail safely
      const staleRes = await client.request('tools/call', {
        name: 'workspace_edit',
        arguments: {
          path: 'notes/demo.txt',
          version: readData.version,
          edits: [{ oldString: 'mcp', newString: 'stale' }],
        },
      });
      assert.equal(staleRes.result.isError, true);
      const staleErr = JSON.parse(staleRes.result.content[0].text);
      assert.equal(staleErr.error, 'WORKSPACE_REVISION_CONFLICT');

      const exit = await client.closeClean();
      assert.equal(exit.code, 0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('enforces cross-host security red-team boundaries (.env, traversal, symlink escape, disabled tools, public ceiling)', async () => {
    const base = mkdtempSync(join(tmpdir(), 'wse-mcp-redteam-'));
    const root = join(base, 'ws');
    const dataDir = join(base, 'data');
    mkdirSync(root, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const secretToken = 'sk-redteam-secret-9876543210abcdef';
    const outsideSecret = join(base, 'outside-secret.txt');
    writeFileSync(outsideSecret, `OUTSIDE_SECRET=${secretToken}\n`, 'utf8');
    writeFileSync(join(root, '.env'), `OPENAI_API_KEY=${secretToken}\n`, 'utf8');
    symlinkSync(outsideSecret, join(root, 'escape-link.txt'));
    symlinkSync(join(root, '.env'), join(root, 'alias-env.txt'));

    // Even if --profile unbound is requested on public build, compile-time MAX_PROFILE clamps to public.
    const client = startMcpClient(['--root', root, '--data-dir', dataDir, '--profile', 'unbound']);
    try {
      const init = await client.request('initialize', { protocolVersion: '2025-03-26' });
      assert.match(init.result.instructions, /profile=public/);
      assert.match(init.result.instructions, /maxProfile=public/);

      // 1. Direct .env read blocked
      const dotEnvRes = await client.request('tools/call', {
        name: 'workspace_read',
        arguments: { path: '.env' },
      });
      assert.equal(dotEnvRes.result.isError, true);
      assert.match(dotEnvRes.result.content[0].text, /WORKSPACE_DEPLOYMENT_PATH/);
      assert.equal(dotEnvRes.result.content[0].text.includes(secretToken), false);

      // 2. Symlink to .env blocked
      const aliasEnvRes = await client.request('tools/call', {
        name: 'workspace_read',
        arguments: { path: 'alias-env.txt' },
      });
      assert.equal(aliasEnvRes.result.isError, true);
      assert.match(aliasEnvRes.result.content[0].text, /WORKSPACE_DEPLOYMENT_PATH/);

      // 3. Path traversal outside root blocked
      const travRes = await client.request('tools/call', {
        name: 'workspace_read',
        arguments: { path: '../outside-secret.txt' },
      });
      assert.equal(travRes.result.isError, true);
      assert.match(travRes.result.content[0].text, /WORKSPACE_PATH_OUTSIDE/);
      assert.equal(travRes.result.content[0].text.includes(secretToken), false);

      // 4. Symlink escaping root blocked
      const symRes = await client.request('tools/call', {
        name: 'workspace_read',
        arguments: { path: 'escape-link.txt' },
      });
      assert.equal(symRes.result.isError, true);
      assert.match(symRes.result.content[0].text, /WORKSPACE_PATH_OUTSIDE/);
      assert.equal(symRes.result.content[0].text.includes(secretToken), false);

      // 5. Disabled tools & non-existent apply tool rejected
      for (const forbidden of ['workspace_run', 'workspace_subagent', 'lane_apply']) {
        const res = await client.request('tools/call', {
          name: forbidden,
          arguments: { action: 'list' },
        });
        assert.equal(res.result.isError, true);
        assert.match(res.result.content[0].text, /WORKSPACE_PERMISSION_DENIED/);
      }

      const exit = await client.closeClean();
      assert.equal(exit.code, 0);
      assert.equal(exit.stdout.includes(secretToken), false);
      assert.equal(exit.stderr.includes(secretToken), false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('exposes valid MCP inputSchemas under --subagent / --sandbox-only and blocks unsandboxed spawn', async () => {
    const base = mkdtempSync(join(tmpdir(), 'wse-mcp-subagent-'));
    const root = join(base, 'ws');
    const dataDir = join(base, 'data');
    mkdirSync(root, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const client = startMcpClient(['--root', root, '--data-dir', dataDir, '--subagent', '--sandbox-only']);
    try {
      await client.request('initialize', { protocolVersion: '2025-03-26' });
      const list = await client.request('tools/list');
      const tools = list.result.tools;
      const names = tools.map(t => t.name).sort();
      assert.deepEqual(names, ['workspace_edit', 'workspace_job', 'workspace_read', 'workspace_subagent', 'workspace_write']);
      assert.equal(names.includes('workspace_run'), false);

      for (const tool of tools) {
        assert.equal(typeof tool.name, 'string');
        assert.equal(typeof tool.description, 'string');
        assert.equal(tool.inputSchema?.type, 'object');
        assert.equal(typeof tool.inputSchema?.properties, 'object');
        assert.equal(tool.inputSchema?.additionalProperties, false);
        if (tool.inputSchema.required) {
          assert.ok(Array.isArray(tool.inputSchema.required));
        }
      }

      // Unsandboxed spawn must be blocked in --sandbox-only mode
      const blockedSpawn = await client.request('tools/call', {
        name: 'workspace_subagent',
        arguments: { action: 'spawn', agent: 'codex', prompt: 'hello', sandbox: false },
      });
      assert.equal(blockedSpawn.result.isError, true);
      assert.match(blockedSpawn.result.content[0].text, /WORKSPACE_SANDBOX_REQUIRED/);

      // detect still works cleanly
      const detectRes = await client.request('tools/call', {
        name: 'workspace_subagent',
        arguments: { action: 'detect' },
      });
      assert.equal(detectRes.result.isError, false);
      const detected = JSON.parse(detectRes.result.content[0].text);
      assert.ok(Array.isArray(detected.agents));

      const exit = await client.closeClean();
      assert.equal(exit.code, 0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('handles --execute async hint + secret redaction and --mode read-only surface', async () => {
    const base = mkdtempSync(join(tmpdir(), 'wse-mcp-exec-'));
    const root = join(base, 'ws');
    const dataDir = join(base, 'data');
    mkdirSync(root, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    const leak = 'super_secret_token_value_123456';
    writeFileSync(join(root, '.env'), `MY_SECRET=${leak}\n`, 'utf8');

    const roClient = startMcpClient(['--root', root, '--data-dir', dataDir, '--mode', 'read-only']);
    try {
      await roClient.request('initialize', { protocolVersion: '2025-03-26' });
      const list = await roClient.request('tools/list');
      assert.deepEqual(list.result.tools.map(t => t.name), ['workspace_read']);
      const exit = await roClient.closeClean();
      assert.equal(exit.code, 0);
    } finally { /* next */ }

    const execClient = startMcpClient(['--root', root, '--data-dir', dataDir, '--execute']);
    try {
      await execClient.request('initialize', { protocolVersion: '2025-03-26' });
      const runRes = await execClient.request('tools/call', {
        name: 'workspace_run',
        arguments: {
          command: process.execPath,
          args: ['-e', `setTimeout(() => console.log("OUT=" + ${JSON.stringify(leak)}), 120)`],
          waitMs: 0,
        },
      });
      assert.equal(runRes.result.isError, false);
      const started = JSON.parse(runRes.result.content[0].text);
      assert.equal(started.state, 'running');
      assert.match(started.mcpAsyncHint, /workspace_job/);
      assert.equal(started.securitySummary.applyGate, 'human-cli-only');

      // Poll workspace_job until completed
      let finalJob = null;
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        const poll = await execClient.request('tools/call', {
          name: 'workspace_job',
          arguments: { action: 'read', id: started.id },
        });
        const data = JSON.parse(poll.result.content[0].text);
        if (data.state !== 'running') { finalJob = data; break; }
      }
      assert.ok(finalJob, 'background job should finish');
      assert.equal(finalJob.state, 'completed');
      const serialized = JSON.stringify(finalJob);
      assert.equal(serialized.includes(leak), false);
      assert.match(serialized, /\[redacted\]/);

      const exit = await execClient.closeClean();
      assert.equal(exit.code, 0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('supports Content-Length framing and returns standard JSON-RPC errors without crashing', async () => {
    const base = mkdtempSync(join(tmpdir(), 'wse-mcp-proto-'));
    const root = join(base, 'ws');
    const dataDir = join(base, 'data');
    mkdirSync(root, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const client = startMcpClient(['--root', root, '--data-dir', dataDir], { mode: 'content-length' });
    try {
      const init = await client.request('initialize', { protocolVersion: '2024-11-05' });
      assert.equal(init.result.protocolVersion, '2024-11-05');

      // 1. Malformed JSON -> -32700 Parse error (Content-Length framed)
      const badJson = '{not-valid-json';
      client.sendRaw(`Content-Length: ${Buffer.byteLength(badJson)}\r\n\r\n${badJson}`);
      const parseErr = await client.nextMessage();
      assert.equal(parseErr.error.code, -32700);

      // 2. Invalid JSON-RPC request -> -32600
      const badReq = JSON.stringify({ jsonrpc: '1.0', id: 77, method: 'ping' });
      client.sendRaw(`Content-Length: ${Buffer.byteLength(badReq)}\r\n\r\n${badReq}`);
      const invalidReq = await client.nextMessage();
      assert.equal(invalidReq.id, 77);
      assert.equal(invalidReq.error.code, -32600);

      // 3. Unknown method -> -32601
      const unknownMethod = await client.request('resources/unknown_method');
      assert.equal(unknownMethod.error.code, -32601);

      // 4. Missing required tool argument -> -32602
      const missingParam = await client.request('tools/call', {
        name: 'workspace_read',
        arguments: {},
      });
      assert.equal(missingParam.error.code, -32602);

      // 5. Server still healthy after all errors
      const ping = await client.request('ping');
      assert.deepEqual(ping.result, {});

      const exit = await client.closeClean();
      assert.equal(exit.code, 0);
      assert.match(exit.stdout, /^Content-Length: \d+\r\n\r\n/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('clamps workspace_run waitMs to --max-wait-ms, emits optional notifications/progress, and negotiates 2025-06-18', async () => {
    const base = mkdtempSync(join(tmpdir(), 'wse-mcp-astrbot-'));
    const root = join(base, 'ws');
    const dataDir = join(base, 'data');
    mkdirSync(root, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const client = startMcpClient([
      '--root', root,
      '--data-dir', dataDir,
      '--execute',
      '--max-wait-ms', '200',
    ]);
    try {
      const init = await client.request('initialize', { protocolVersion: '2025-06-18' });
      assert.equal(init.result.protocolVersion, '2025-06-18');
      assert.match(init.result.instructions, /maxWaitMs=200/);

      // Requesting waitMs > maxWaitMs clamps safely instead of throwing or blocking AstrBot read timeout
      const runRes = await client.request('tools/call', {
        name: 'workspace_run',
        arguments: {
          command: process.execPath,
          args: ['-e', 'setTimeout(() => console.log("done-after-clamp"), 500)'],
          waitMs: 5000,
        },
        _meta: { progressToken: 'tok-1' },
      });
      assert.equal(runRes.result.isError, false);
      assert.ok(Array.isArray(runRes._notifications) && runRes._notifications.length >= 1);
      assert.equal(runRes._notifications[0].method, 'notifications/progress');
      assert.equal(runRes._notifications[0].params.progressToken, 'tok-1');

      const started = JSON.parse(runRes.result.content[0].text);
      assert.equal(started.state, 'running');
      assert.deepEqual(started.mcpWaitClamped, { requestedMs: 5000, effectiveMs: 200 });
      assert.equal(started.pollTool, 'workspace_job');
      assert.deepEqual(started.pollArgs, { action: 'read', id: started.id });
      assert.equal(started.securitySummary.applyGate, 'human-cli-only');

      // Poll until done
      let doneJob = null;
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        const poll = await client.request('tools/call', {
          name: 'workspace_job',
          arguments: started.pollArgs,
        });
        assert.equal(poll._notifications, undefined);
        const parsed = JSON.parse(poll.result.content[0].text);
        if (parsed.state !== 'running') { doneJob = parsed; break; }
      }
      assert.ok(doneJob);
      assert.equal(doneJob.state, 'completed');

      const exit = await client.closeClean();
      assert.equal(exit.code, 0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
