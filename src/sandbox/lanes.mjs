import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { appendFile, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { LIMITS } from '../config.mjs';
import { windowsSystemPath } from '../runtime/env.mjs';
import { redactSecrets } from '../runtime/redact.mjs';
import {
  assertSafeNodeArgs,
  buildSandboxSpawnSpec,
  detectSandboxEngines,
  resolveSandboxRlimits,
  selectSandboxEngine,
} from './engines.mjs';
import { generateLaneBundle, inspectLaneBundle } from './bundle.mjs';
import { createTrackedSnapshot } from './snapshot.mjs';

const execFileAsync = promisify(execFile);
const RUNNER_PATH = fileURLToPath(new URL('./lane-runner.mjs', import.meta.url));
const LANE_ID_RE = /^[a-zA-Z0-9_-]{6,64}$/;

export function assertValidLaneId(laneId) {
  if (typeof laneId !== 'string' || !LANE_ID_RE.test(laneId)) {
    throw new Error(`WORKSPACE_LANE_INVALID_ID: invalid laneId "${laneId}"`);
  }
  return laneId;
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function readProcessIdentity(pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (platform !== 'linux') return null;
  try {
    const statRaw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rparen = statRaw.lastIndexOf(')');
    if (rparen === -1) return null;
    const fields = statRaw.slice(rparen + 2).trim().split(/\s+/);
    const startTime = fields[19] || '';
    if (!startTime) return null;
    let cmdHash = '';
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`);
      cmdHash = createHash('sha256').update(cmd).digest('hex').slice(0, 16);
    } catch { /* cmdline optional */ }
    return { startTime, cmdHash };
  } catch {
    return null;
  }
}

export function matchesProcessIdentity(pid, expected, { readIdentity = readProcessIdentity } = {}) {
  if (!expected || typeof expected !== 'object' || !expected.startTime) return false;
  const current = readIdentity(pid);
  if (!current || current.startTime !== expected.startTime) return false;
  if (expected.cmdHash && current.cmdHash && current.cmdHash !== expected.cmdHash) return false;
  return true;
}

function killProcessTreeSyncOrAsync(pid, { platform = process.platform, processEnv = process.env, fallbackChild } = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  if (platform === 'win32') {
    try {
      const taskkill = windowsSystemPath(processEnv, 'System32', 'taskkill.exe');
      const killer = spawn(taskkill, ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.once('error', () => { try { fallbackChild ? fallbackChild.kill('SIGKILL') : process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } });
    } catch {
      try { fallbackChild ? fallbackChild.kill('SIGKILL') : process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    }
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch { try { fallbackChild ? fallbackChild.kill('SIGKILL') : process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
}

async function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    await rename(tmp, filePath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export function parseShellWords(text) {
  const args = [];
  let current = '';
  let quote = null;
  let tokenStarted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      if (quote === '"' && ch === '\\' && i + 1 < text.length) {
        current += text[++i];
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      tokenStarted = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (tokenStarted) { args.push(current); current = ''; tokenStarted = false; }
      continue;
    }
    if ('|&;<>`\n\r$'.includes(ch)) {
      throw new Error(`WORKSPACE_SANDBOX_RUN_RESTRICTED: shell operator "${ch}" is not allowed in weak-node-permission mode`);
    }
    if (ch === '\\' && i + 1 < text.length) {
      current += text[++i];
      tokenStarted = true;
      continue;
    }
    current += ch;
    tokenStarted = true;
  }
  if (quote) throw new TypeError('Unterminated quote in test command');
  if (tokenStarted) args.push(current);
  return args;
}

export function parseTierCTestCommand(testsText, nodePath = process.execPath) {
  if (typeof testsText !== 'string' || !testsText.trim()) throw new TypeError('tests must be a non-empty string');
  const tokens = parseShellWords(testsText.trim());
  if (!tokens.length) throw new TypeError('tests command is empty');
  const [exe, ...rawArgs] = tokens;
  if (exe !== 'node' && exe !== 'node.exe' && exe !== nodePath) {
    throw new Error(
      `WORKSPACE_SANDBOX_RUN_RESTRICTED: weak-node-permission only allows Node.js test commands (got "${exe}")`,
    );
  }
  assertSafeNodeArgs(rawArgs);
  const args = [...rawArgs];
  if (args.includes('--test') && !args.some(a => a === '--test-isolation' || a.startsWith('--test-isolation='))) {
    args.push('--test-isolation=none');
  }
  return args;
}

function spawnSpecProcess(spec, { stdin, timeoutMs, signal } = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const startedAt = Date.now();
    let timedOut = false;
    let settled = false;
    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    const maxCap = 65_536;

    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });

    const killChild = () => {
      if (!child.pid) return;
      killProcessTreeSyncOrAsync(child.pid, { fallbackChild: child });
      if (spec.containerName && (spec.engine === 'podman' || spec.engine === 'docker')) {
        execFileAsync(spec.command, ['rm', '-f', spec.containerName], { timeout: 5000, windowsHide: true }).catch(() => {});
      }
    };

    const onAbort = () => killChild();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) killChild();

    const timer = timeoutMs ? setTimeout(() => { timedOut = true; killChild(); }, timeoutMs) : undefined;

    if (child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdin, 'utf8');
    }

    child.stdout.on('data', chunk => {
      if (outLen < maxCap) {
        const take = chunk.subarray(0, maxCap - outLen);
        outChunks.push(take);
        outLen += take.length;
      }
    });
    child.stderr.on('data', chunk => {
      if (errLen < maxCap) {
        const take = chunk.subarray(0, maxCap - errLen);
        errChunks.push(take);
        errLen += take.length;
      }
    });

    child.once('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      rejectRun(err);
    });
    child.once('close', (exitCode, exitSignal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolveRun({
        exitCode,
        signal: exitSignal,
        timedOut,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        durationMs: Date.now() - startedAt,
      });
    });
  });
}

export class RunnerClient {
  #child;
  #nextId = 1;
  #pending = new Map();
  #buffer = '';
  #stderr = '';
  #closed = false;

  constructor(child) {
    this.#child = child;
    child.stdin?.on('error', () => { this.#closed = true; });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => this.#onData(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      if (this.#stderr.length < 16_384) this.#stderr += chunk.slice(0, 16_384 - this.#stderr.length);
    });
    const failAll = reason => {
      this.#closed = true;
      for (const { reject, timer } of this.#pending.values()) {
        clearTimeout(timer);
        reject(reason);
      }
      this.#pending.clear();
    };
    child.once('error', err => failAll(err));
    child.once('close', (code, sig) => {
      failAll(new Error(`WORKSPACE_SANDBOX_RUNNER_EXITED: runner exited (code=${code}, signal=${sig}): ${this.#stderr.trim()}`));
    });
  }

  get pid() { return this.#child.pid; }
  get stderr() { return this.#stderr; }

  #onData(chunk) {
    this.#buffer += chunk;
    let nl;
    while ((nl = this.#buffer.indexOf('\n')) !== -1) {
      const line = this.#buffer.slice(0, nl).trim();
      this.#buffer = this.#buffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const entry = this.#pending.get(msg.id);
      if (!entry) continue;
      this.#pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error?.message || msg.error?.code || 'WORKSPACE_RPC_ERROR'));
    }
  }

  request(method, params = {}, { timeoutMs = 30_000 } = {}) {
    if (this.#closed || !this.#child.stdin || this.#child.stdin.destroyed || this.#child.stdin.writableEnded) {
      return Promise.reject(new Error('WORKSPACE_SANDBOX_RUNNER_CLOSED'));
    }
    const id = this.#nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        rejectReq(new Error(`WORKSPACE_SANDBOX_RPC_TIMEOUT: ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.#pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      try {
        this.#child.stdin.write(JSON.stringify({ id, method, params }) + '\n', err => {
          if (err && this.#pending.has(id)) {
            this.#pending.delete(id);
            clearTimeout(timer);
            rejectReq(err);
          }
        });
      } catch (err) {
        this.#pending.delete(id);
        clearTimeout(timer);
        rejectReq(err);
      }
    });
  }

  ping() { return this.request('ping'); }
  list(path = '.') { return this.request('list', { path }); }
  read(params) { return this.request('read', params); }
  write(params) { return this.request('write', params); }
  edit(params) { return this.request('edit', params); }
  run(params, opts) { return this.request('run', params, { timeoutMs: (params?.timeoutMs ?? 30_000) + 2000, ...opts }); }

  async shutdown() {
    if (this.#closed) return;
    try { await this.request('shutdown', {}, { timeoutMs: 3000 }); } catch { this.kill(); }
  }

  kill() {
    if (!this.#child.pid) return;
    killProcessTreeSyncOrAsync(this.#child.pid, { fallbackChild: this.#child });
  }
}

export class LaneManager {
  activeRuns = new Map();
  creatingLanes = new Set();

  constructor({
    lanesDir,
    defaultTtlMs = LIMITS.laneTtlMs?.default ?? 3_600_000,
    preferredEngine = 'auto',
    allowWeakSandbox = false,
    allowWeakFallback = false,
    detectEnginesFn = detectSandboxEngines,
    processEnv = process.env,
    platform = process.platform,
    secretValues = [],
    rlimits,
    onAudit,
  } = {}) {
    if (!lanesDir || typeof lanesDir !== 'string') throw new TypeError('lanesDir is required');
    const validatedRlimits = rlimits !== undefined ? resolveSandboxRlimits({ rlimits }) : undefined;
    Object.assign(this, {
      lanesDir: resolve(lanesDir),
      defaultTtlMs,
      preferredEngine,
      allowWeakSandbox,
      allowWeakFallback,
      detectEnginesFn,
      processEnv,
      platform,
      secretValues,
      rlimits: validatedRlimits,
      onAudit,
    });
  }

  laneDir(laneId) {
    return join(this.lanesDir, assertValidLaneId(laneId));
  }

  metaPath(laneId) {
    return join(this.laneDir(laneId), 'meta.json');
  }

  async hasLane(laneId) {
    if (typeof laneId !== 'string' || !LANE_ID_RE.test(laneId)) return false;
    const st = await lstat(this.metaPath(laneId)).catch(() => null);
    return Boolean(st?.isFile());
  }

  async readMeta(laneId) {
    const raw = await readFile(this.metaPath(laneId), 'utf8').catch(err => {
      if (err?.code === 'ENOENT') throw new Error(`WORKSPACE_LANE_NOT_FOUND: ${laneId}`);
      throw err;
    });
    return JSON.parse(raw);
  }

  async saveMeta(laneId, meta) {
    await writeJsonAtomic(this.metaPath(laneId), { ...meta, updatedAt: Date.now() });
    return meta;
  }

  async selectEngine({ engine, allowWeakFallback, policy, signal } = {}) {
    const probeResult = await this.detectEnginesFn({
      platform: this.platform,
      processEnv: this.processEnv,
      signal,
    });
    const selected = selectSandboxEngine(probeResult, {
      preferredEngine: engine ?? this.preferredEngine,
      allowWeakSandbox: this.allowWeakSandbox,
      allowWeakFallback: allowWeakFallback ?? this.allowWeakFallback,
      profile: policy?.profile ?? 'public',
    });
    return { probeResult, selected };
  }

  async createLane({
    id = randomUUID(),
    sourceRoot,
    engine,
    network = 'none',
    ttlMs = this.defaultTtlMs,
    allowWeakFallback,
    rlimits,
    policy,
    signal,
  } = {}) {
    const laneId = assertValidLaneId(id);
    if (network !== 'none') {
      throw new Error(`WORKSPACE_LANE_NETWORK_DENIED: network "${network}" is not permitted (only "none")`);
    }
    const effectiveRlimits = rlimits !== undefined ? resolveSandboxRlimits({ rlimits }) : this.rlimits;
    if (policy) {
      const lanePolicy = policy.forLane({ id: laneId, root: sourceRoot, network });
      const dec = lanePolicy.check('spawn', '', { sandboxRequired: true });
      if (!dec.allowed) throw new Error(`${dec.code}: ${dec.reason}`);
    }

    const { selected } = await this.selectEngine({ engine, allowWeakFallback, policy, signal });
    const dir = this.laneDir(laneId);
    const workDir = join(dir, 'work');
    const homeDir = join(dir, 'home');
    const baselineGitDir = join(dir, 'baseline.git');
    this.creatingLanes.add(laneId);
    try {
      await mkdir(this.lanesDir, { recursive: true, mode: 0o700 });
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await mkdir(homeDir, { recursive: true, mode: 0o700 });

      const createdAt = Date.now();
      const initialMeta = {
        laneId,
        state: 'preparing',
        createdAt,
        updatedAt: createdAt,
        expiresAt: createdAt + ttlMs,
        ttlMs,
        sourceRoot: resolve(sourceRoot),
        workDir,
        homeDir,
        baselineGitDir,
        bundleDir: join(dir, 'bundle'),
        engine: selected.engine,
        executable: selected.executable,
        ...(selected.prlimitPath !== undefined && { prlimitPath: selected.prlimitPath }),
        ...(effectiveRlimits && { rlimits: effectiveRlimits }),
        tier: selected.tier,
        isolation: selected.isolation,
        isTrueSandbox: Boolean(selected.isTrueSandbox),
        network,
        ...(selected.dockerGroupEquivalentToRoot !== undefined && {
          dockerGroupEquivalentToRoot: selected.dockerGroupEquivalentToRoot,
        }),
      };
      await this.saveMeta(laneId, initialMeta);

      try {
        const snap = await createTrackedSnapshot({
          sourceRoot,
          laneWorkDir: workDir,
          baselineGitDir,
          processEnv: this.processEnv,
          signal,
        });
        const readyMeta = {
          ...initialMeta,
          state: 'created',
          sourceRoot: snap.sourceRoot,
          workDir: snap.laneWorkDir,
          baselineGitDir: snap.baselineGitDir || baselineGitDir,
          baseCommit: snap.baseCommit,
          sourceCommit: snap.sourceCommit,
          snapshotFileCount: snap.fileCount,
          snapshotSkipped: snap.skipped,
        };
        await this.saveMeta(laneId, readyMeta);
        return readyMeta;
      } catch (err) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
    } finally {
      this.creatingLanes.delete(laneId);
    }
  }

  async startRunner(laneId, { policy, signal, rlimits } = {}) {
    const meta = await this.readMeta(laneId);
    if (policy) {
      const dec = policy.forLane({ id: laneId, root: meta.workDir, network: meta.network }).check('run', '', { sandboxRequired: true });
      if (!dec.allowed) throw new Error(`${dec.code}: ${dec.reason}`);
    }
    const effectiveRlimits = rlimits !== undefined ? resolveSandboxRlimits({ rlimits }) : meta.rlimits;
    const spawnSpec = buildSandboxSpawnSpec(
      {
        engine: meta.engine,
        tier: meta.tier,
        executable: meta.executable,
        ...(meta.prlimitPath !== undefined && { prlimitPath: meta.prlimitPath }),
      },
      {
        laneDir: meta.workDir,
        homeDir: meta.homeDir,
        runnerPath: RUNNER_PATH,
        network: meta.network,
        laneLabel: laneId,
        platform: this.platform,
        processEnv: this.processEnv,
        ...(effectiveRlimits && { rlimits: effectiveRlimits }),
      },
    );
    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: spawnSpec.cwd,
      env: spawnSpec.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    const client = new RunnerClient(child);
    const controller = new AbortController();
    const session = { client, controller, meta, startedAt: Date.now() };
    this.activeRuns.set(laneId, session);
    const onAbort = () => client.kill();
    signal?.addEventListener('abort', onAbort, { once: true });

    const pidIdentity = readProcessIdentity(child.pid, this.platform);
    const runningMeta = {
      ...meta,
      state: 'running',
      pid: child.pid,
      ...(pidIdentity && { pidIdentity }),
      ...(spawnSpec.rlimitApplied && {
        rlimitApplied: true,
        rlimitMethod: spawnSpec.rlimitMethod,
        rlimits: spawnSpec.rlimits,
      }),
    };
    await this.saveMeta(laneId, runningMeta);
    session.meta = runningMeta;
    try {
      const pong = await client.ping();
      if (!pong?.credentialFree) {
        throw new Error('WORKSPACE_SANDBOX_CREDENTIAL_LEAK: runner failed credential-free check');
      }
      return { client, session, spawnSpec, pong };
    } catch (err) {
      client.kill();
      this.activeRuns.delete(laneId);
      signal?.removeEventListener('abort', onAbort);
      await this.saveMeta(laneId, { ...runningMeta, state: 'failed', pid: null, error: err.message }).catch(() => {});
      throw err;
    }
  }

  async runLane({
    id,
    sourceRoot,
    tests,
    agentCommand,
    prompt,
    operations,
    engine,
    network = 'none',
    ttlMs = this.defaultTtlMs,
    timeoutMs = 60_000,
    allowWeakFallback,
    rlimits,
    policy,
    exportedArtifacts = [],
    signal,
  } = {}) {
    const meta = await this.createLane({ id, sourceRoot, engine, network, ttlMs, allowWeakFallback, rlimits, policy, signal });
    const startedAt = new Date().toISOString();
    let runnerCtx;
    let hostEvidence = {
      network,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdoutTail: '',
      stderrTail: '',
      durationMs: 0,
      startedAt,
      endedAt: null,
    };
    let finalState = 'completed';
    let failureError = null;
    const stopController = new AbortController();
    const combinedSignal = signal ? AbortSignal.any([signal, stopController.signal]) : stopController.signal;

    try {
      runnerCtx = await this.startRunner(meta.laneId, { policy, signal: combinedSignal, rlimits });
      if (runnerCtx.spawnSpec?.rlimitApplied) {
        hostEvidence.rlimitApplied = true;
        hostEvidence.rlimitMethod = runnerCtx.spawnSpec.rlimitMethod;
        hostEvidence.rlimits = runnerCtx.spawnSpec.rlimits;
      }
      runnerCtx.session.controller = stopController;
      const { client } = runnerCtx;

      if (typeof operations === 'function') {
        await operations(client, meta);
      }

      if (agentCommand?.length) {
        const [agentExe, ...agentArgs] = agentCommand;
        const isNodeScript = (agentExe === process.execPath || /(?:^|[\\/])node(?:\.exe)?$/i.test(agentExe))
          && agentArgs[0] && /\.(?:m?js|cjs)$/i.test(agentArgs[0]);
        if (meta.engine === 'weak-node-permission' && !isNodeScript) {
          throw new Error(`WORKSPACE_SANDBOX_RUN_RESTRICTED: weak-node-permission cannot run non-Node binary "${agentExe}"`);
        }
        const agentSpec = buildSandboxSpawnSpec(
          {
            engine: meta.engine,
            tier: meta.tier,
            executable: meta.executable,
            ...(meta.prlimitPath !== undefined && { prlimitPath: meta.prlimitPath }),
          },
          {
            laneDir: meta.workDir,
            homeDir: meta.homeDir,
            command: agentExe,
            args: agentArgs,
            extraRoBinds: isNodeScript && meta.engine !== 'weak-node-permission' ? [resolve(agentArgs[0])] : [],
            network,
            laneLabel: `${meta.laneId}-agent`,
            platform: this.platform,
            processEnv: this.processEnv,
            ...(meta.rlimits && { rlimits: meta.rlimits }),
          },
        );
        const agentRes = await spawnSpecProcess(agentSpec, { stdin: prompt ?? '', timeoutMs, signal: combinedSignal });
        hostEvidence.exitCode = agentRes.exitCode;
        hostEvidence.signal = agentRes.signal;
        hostEvidence.timedOut = agentRes.timedOut;
        hostEvidence.stdoutTail = agentRes.stdout.slice(-4000);
        hostEvidence.stderrTail = agentRes.stderr.slice(-4000);
        hostEvidence.durationMs += agentRes.durationMs;
        if (combinedSignal.aborted) finalState = signal?.aborted && !stopController.signal.aborted ? 'cancelled' : (stopController.signal.aborted ? 'cancelled' : 'failed');
        else if (agentRes.timedOut) finalState = 'timed-out';
        else if (agentRes.exitCode !== 0) finalState = 'failed';
      }

      if (tests && finalState === 'completed') {
        if (meta.engine === 'weak-node-permission') {
          const testArgs = parseTierCTestCommand(tests, meta.executable || process.execPath);
          const testSpec = buildSandboxSpawnSpec(
            { engine: meta.engine, tier: meta.tier, executable: meta.executable },
            {
              laneDir: meta.workDir,
              homeDir: meta.homeDir,
              command: meta.executable || process.execPath,
              args: testArgs,
              network,
              platform: this.platform,
              processEnv: this.processEnv,
            },
          );
          const testRes = await spawnSpecProcess(testSpec, { timeoutMs, signal: combinedSignal });
          hostEvidence.exitCode = testRes.exitCode;
          hostEvidence.signal = testRes.signal;
          hostEvidence.timedOut = testRes.timedOut;
          hostEvidence.stdoutTail = (hostEvidence.stdoutTail + testRes.stdout).slice(-4000);
          hostEvidence.stderrTail = (hostEvidence.stderrTail + testRes.stderr).slice(-4000);
          hostEvidence.durationMs += testRes.durationMs;
          if (combinedSignal.aborted) finalState = 'cancelled';
          else if (testRes.timedOut) finalState = 'timed-out';
          else if (testRes.exitCode !== 0) finalState = 'failed';
        } else {
          const runRes = await client.run({ script: tests, timeoutMs });
          hostEvidence.exitCode = runRes.exitCode;
          hostEvidence.signal = runRes.signal;
          hostEvidence.timedOut = runRes.timedOut;
          hostEvidence.stdoutTail = (hostEvidence.stdoutTail + runRes.stdout).slice(-4000);
          hostEvidence.stderrTail = (hostEvidence.stderrTail + runRes.stderr).slice(-4000);
          hostEvidence.durationMs += runRes.durationMs;
          if (combinedSignal.aborted) finalState = 'cancelled';
          else if (runRes.timedOut) finalState = 'timed-out';
          else if (runRes.exitCode !== 0) finalState = 'failed';
        }
      }

      await client.shutdown();
    } catch (err) {
      failureError = err;
      finalState = stopController.signal.aborted || signal?.aborted ? 'cancelled' : 'failed';
      hostEvidence.stderrTail = redactSecrets(
        (hostEvidence.stderrTail ? `${hostEvidence.stderrTail}\n` : '') + err.message,
        this.secretValues,
      ).slice(-4000);
      if (hostEvidence.exitCode === 0) hostEvidence.exitCode = 1;
    } finally {
      runnerCtx?.client?.kill();
      this.activeRuns.delete(meta.laneId);
      hostEvidence.endedAt = new Date().toISOString();
    }

    const bundle = await generateLaneBundle({
      laneDir: this.laneDir(meta.laneId),
      workDir: meta.workDir,
      baselineGitDir: meta.baselineGitDir,
      laneId: meta.laneId,
      baseCommit: meta.baseCommit,
      engineInfo: {
        engine: meta.engine,
        tier: meta.tier,
        isolation: meta.isolation,
        isTrueSandbox: meta.isTrueSandbox,
      },
      hostEvidence,
      exportedArtifacts,
      processEnv: this.processEnv,
      secretValues: this.secretValues,
    });

    const completedMeta = {
      ...meta,
      state: finalState,
      pid: null,
      endedAt: Date.now(),
      exitCode: hostEvidence.exitCode,
      bundleHash: bundle.manifest.bundleHash,
      patchSummary: bundle.patchSummary,
      ...(hostEvidence.rlimitApplied && {
        rlimitApplied: true,
        rlimitMethod: hostEvidence.rlimitMethod,
        rlimits: hostEvidence.rlimits,
      }),
      ...(failureError && { error: redactSecrets(failureError.message, this.secretValues) }),
    };
    await this.saveMeta(meta.laneId, completedMeta);

    const applyCommand = `cortico-wse lane apply ${meta.laneId} --approve-hash ${bundle.manifest.bundleHash} --target ${meta.sourceRoot}`;
    return {
      laneId: meta.laneId,
      state: finalState,
      tier: meta.tier,
      engine: meta.engine,
      isolation: meta.isolation,
      isTrueSandbox: meta.isTrueSandbox,
      network: meta.network,
      ...(hostEvidence.rlimitApplied && {
        rlimitApplied: true,
        rlimitMethod: hostEvidence.rlimitMethod,
        rlimits: hostEvidence.rlimits,
      }),
      exitCode: hostEvidence.exitCode,
      bundleHash: bundle.manifest.bundleHash,
      patchSummary: bundle.patchSummary,
      bundleDir: bundle.bundleDir,
      hostVerified: bundle.evidence.hostVerified,
      sandboxReported: bundle.evidence.sandboxReported,
      applyCommand,
      ...(meta.dockerGroupEquivalentToRoot !== undefined && {
        dockerGroupEquivalentToRoot: meta.dockerGroupEquivalentToRoot,
      }),
      ...(failureError && { error: completedMeta.error }),
    };
  }

  async getLaneStatus(laneId) {
    const meta = await this.readMeta(laneId);
    let bundleInfo = null;
    try {
      const inspected = await inspectLaneBundle({ laneDir: this.laneDir(laneId) });
      bundleInfo = {
        valid: inspected.valid,
        bundleHash: inspected.recomputedBundleHash,
        hostVerified: inspected.evidence.hostVerified,
        sandboxReported: inspected.evidence.sandboxReported,
        files: inspected.manifest.files,
        patchText: inspected.patchText,
      };
    } catch {
      bundleInfo = null;
    }
    return {
      laneId: meta.laneId,
      state: meta.state,
      engine: meta.engine,
      tier: meta.tier,
      isolation: meta.isolation,
      isTrueSandbox: meta.isTrueSandbox,
      network: meta.network,
      ...(meta.rlimitApplied && {
        rlimitApplied: true,
        rlimitMethod: meta.rlimitMethod,
        rlimits: meta.rlimits,
      }),
      sourceRoot: meta.sourceRoot,
      createdAt: meta.createdAt,
      expiresAt: meta.expiresAt,
      endedAt: meta.endedAt ?? null,
      exitCode: meta.exitCode ?? null,
      bundleHash: bundleInfo?.bundleHash ?? meta.bundleHash ?? null,
      patchSummary: meta.patchSummary ?? null,
      ...(bundleInfo && {
        bundleValid: bundleInfo.valid,
        hostVerified: bundleInfo.hostVerified,
        sandboxReported: bundleInfo.sandboxReported,
        files: bundleInfo.files,
      }),
      ...(meta.bundleHash && {
        applyCommand: `cortico-wse lane apply ${meta.laneId} --approve-hash ${meta.bundleHash} --target ${meta.sourceRoot}`,
      }),
      ...(meta.error && { error: meta.error }),
    };
  }

  async listLanes() {
    const entries = await readdir(this.lanesDir, { withFileTypes: true }).catch(err => {
      if (err?.code === 'ENOENT') return [];
      throw err;
    });
    const lanes = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !LANE_ID_RE.test(entry.name)) continue;
      const meta = await this.readMeta(entry.name).catch(() => null);
      if (meta) {
        lanes.push({
          laneId: meta.laneId,
          state: meta.state,
          engine: meta.engine,
          tier: meta.tier,
          isolation: meta.isolation,
          isTrueSandbox: meta.isTrueSandbox,
          network: meta.network,
          createdAt: meta.createdAt,
          expiresAt: meta.expiresAt,
          bundleHash: meta.bundleHash ?? null,
          changedFileCount: meta.patchSummary?.changedFileCount ?? 0,
        });
      }
    }
    lanes.sort((a, b) => b.createdAt - a.createdAt);
    return lanes;
  }

  async #removeContainerIfTierA(meta, removeContainer) {
    if (meta?.engine !== 'podman' && meta?.engine !== 'docker') return;
    const containerName = `cortico-lane-${meta.laneId}`;
    if (removeContainer) {
      await removeContainer(meta.engine, containerName);
      return;
    }
    const exe = meta.executable || meta.engine;
    await execFileAsync(exe, ['rm', '-f', containerName], { timeout: 5000, windowsHide: true }).catch(() => {});
  }

  async #terminateVerifiedMetaPid(meta, { isPidAlive = defaultIsPidAlive, readIdentity = readProcessIdentity, killProcess } = {}) {
    if (!meta?.pid || !isPidAlive(meta.pid)) return false;
    if (meta.pidIdentity) {
      if (!matchesProcessIdentity(meta.pid, meta.pidIdentity, { readIdentity })) return false;
    } else if (!killProcess) {
      // Refuse to blindly SIGKILL an unverified PID when no process identity fingerprint exists (PID reuse protection).
      return false;
    }
    if (killProcess) {
      await killProcess(meta.pid);
    } else {
      killProcessTreeSyncOrAsync(meta.pid, { platform: this.platform, processEnv: this.processEnv });
    }
    for (let i = 0; i < 10 && isPidAlive(meta.pid); i++) {
      await sleep(30);
    }
    return true;
  }

  async cancelLane(laneId, { isPidAlive = defaultIsPidAlive, readIdentity = readProcessIdentity, killProcess } = {}) {
    assertValidLaneId(laneId);
    const active = this.activeRuns.get(laneId);
    if (active) {
      active.controller.abort();
      active.client.kill();
    }
    const meta = await this.readMeta(laneId);
    let killedExternal = false;
    if (!active && meta?.pid) {
      killedExternal = await this.#terminateVerifiedMetaPid(meta, { isPidAlive, readIdentity, killProcess });
    }
    await this.#removeContainerIfTierA(meta);
    if (meta.state === 'running' || meta.state === 'preparing' || meta.state === 'created') {
      await this.saveMeta(laneId, { ...meta, state: 'cancelled', pid: null, pidIdentity: null, endedAt: Date.now() });
    }
    return { laneId, state: 'cancelled', cancellationRequested: Boolean(active || killedExternal) };
  }

  async discardLane(laneId, { force = false, isPidAlive = defaultIsPidAlive, readIdentity = readProcessIdentity, killProcess } = {}) {
    assertValidLaneId(laneId);
    if (this.activeRuns.has(laneId)) {
      if (!force) throw new Error(`WORKSPACE_LANE_BUSY: lane ${laneId} is currently running; cancel it first`);
      await this.cancelLane(laneId, { isPidAlive, readIdentity, killProcess });
    }
    const meta = await this.readMeta(laneId).catch(() => null);
    if (meta?.pid && isPidAlive(meta.pid)) {
      await this.#terminateVerifiedMetaPid(meta, { isPidAlive, readIdentity, killProcess });
    }
    if (meta) await this.#removeContainerIfTierA(meta);
    const dir = this.laneDir(laneId);
    await rm(dir, { recursive: true, force: true });
    return { laneId, discarded: true };
  }

  async cleanupOrphanLanes({
    now = Date.now(),
    isPidAlive = defaultIsPidAlive,
    killProcess,
    removeContainer,
  } = {}) {
    const entries = await readdir(this.lanesDir, { withFileTypes: true }).catch(err => {
      if (err?.code === 'ENOENT') return [];
      throw err;
    });
    const cleaned = [];
    const kept = [];
    const errors = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const laneId = entry.name;
      if (this.activeRuns.has(laneId) || this.creatingLanes.has(laneId)) {
        kept.push(laneId);
        continue;
      }
      const dir = join(this.lanesDir, laneId);
      let meta = null;
      try {
        meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'));
      } catch {
        meta = null;
      }

      let reason = null;
      if (!meta || !LANE_ID_RE.test(laneId)) {
        reason = 'unowned_or_corrupt';
      } else if (Number.isFinite(meta.expiresAt) && meta.expiresAt <= now) {
        reason = 'ttl_expired';
      } else if ((meta.state === 'running' || meta.state === 'preparing') && !this.activeRuns.has(laneId)) {
        if (!meta.pid || !isPidAlive(meta.pid)) {
          reason = 'dead_pid_orphan';
        }
      }

      if (!reason) {
        kept.push(laneId);
        continue;
      }

      try {
        if (meta?.pid && isPidAlive(meta.pid)) {
          await this.#terminateVerifiedMetaPid(meta, { isPidAlive, killProcess });
        }
        if (meta) await this.#removeContainerIfTierA(meta, removeContainer);
        await rm(dir, { recursive: true, force: true });
        const record = {
          laneId,
          reason,
          priorState: meta?.state ?? 'unknown',
          pid: meta?.pid ?? null,
          cleanedAt: new Date(now).toISOString(),
        };
        cleaned.push(record);
        this.onAudit?.(record);
      } catch (err) {
        errors.push({ laneId, reason, error: err.message });
      }
    }

    if (cleaned.length) {
      const logLine = cleaned.map(r => JSON.stringify(r)).join('\n') + '\n';
      await mkdir(this.lanesDir, { recursive: true, mode: 0o700 }).catch(() => {});
      await appendFile(join(this.lanesDir, 'orphan-cleanup.jsonl'), logLine, { mode: 0o600 }).catch(() => {});
    }

    return { cleaned, kept, errors };
  }
}

export async function cleanupOrphanLanes(options) {
  const manager = new LaneManager(options);
  return manager.cleanupOrphanLanes(options);
}
