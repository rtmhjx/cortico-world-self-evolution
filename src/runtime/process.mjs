import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { buildIsolatedCommand, classifyExitDiagnostic, findSystemdRun, systemdCommand } from './linux-scope.mjs';

let systemdRun;

// Work in bytes so counts stay accurate even for non-UTF-8 command output.
function completeEnd(buf) {
  const end = buf.length;
  for (let i = end - 1; i >= Math.max(0, end - 3); i--) {
    const b = buf[i];
    if ((b & 0xc0) === 0x80) continue;
    if (b < 0xc2 || b > 0xf4) break;
    const width = b < 0xe0 ? 2 : b < 0xf0 ? 3 : 4;
    if (end - i < width) return i;
    break;
  }
  return end;
}

function suffix(buf) {
  let start = 0;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return buf.subarray(start);
}

// Merge stdout and stderr only after each stream's code points complete.
// Keep at most three owned bytes per stream and flush raw fragments on close.
function collectStream(stream, emit) {
  let pending;
  stream.on('data', chunk => {
    const buf = pending ? Buffer.concat([pending, chunk]) : chunk;
    const end = completeEnd(buf);
    pending = end < buf.length ? Buffer.from(buf.subarray(end)) : undefined;
    if (end) emit(buf.subarray(0, end));
  });
  stream.once('close', () => { if (pending) emit(pending); });
}

export function createCapture(head = 4000, tail = 12000) {
  const first = [];
  let firstLen = 0;
  let last = Buffer.alloc(0);
  let total = 0;
  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      if (!buf.length) return;
      total += buf.length;
      let rest = buf;
      if (firstLen < head) {
        const part = Buffer.from(rest.subarray(0, head - firstLen));
        first.push(part);
        firstLen += part.length;
        rest = rest.subarray(part.length);
      }
      if (rest.length && tail > 0) {
        last = rest.length >= tail ? Buffer.from(rest.subarray(-tail)) : Buffer.concat([last.subarray(-(tail - rest.length)), rest]);
      }
    },
    get bytes() { return total; },
    tailText(n = 4000) {
      if (!total || n <= 0) return '';
      const gap = total > firstLen + last.length;
      const recent = gap || last.length >= n ? last : Buffer.concat([...first, last]);
      const window = recent.subarray(-n);
      const text = total > window.length ? suffix(window) : window;
      return text.toString('utf8', 0, completeEnd(text));
    },
    result() {
      const h = Buffer.concat(first);
      if (total === h.length + last.length) {
        return { output: Buffer.concat([h, last]).toString('utf8'), truncated: false };
      }
      const prefix = h.subarray(0, completeEnd(h));
      const rest = suffix(last);
      const omitted = total - prefix.length - rest.length;
      return { output: `${prefix.toString('utf8')}\n[… ${omitted} bytes omitted …]\n${rest.toString('utf8')}`, truncated: true };
    },
  };
}

export function killTree(child, { unit, processEnv } = {}) {
  const scopeStop = unit && systemdCommand('systemctl', ['--user', 'stop', unit, '--no-block'], processEnv);
  if (!child.pid) return undefined;
  if (process.platform === 'win32') {
    const taskkill = join(processEnv?.SystemRoot ?? process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    return new Promise(resolve => {
      const killer = spawn(taskkill, ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.once('error', () => { child.kill(); resolve(false); });
      killer.once('close', code => resolve(code === 0));
    });
  }
  try { process.kill(-child.pid, 'SIGKILL'); return Promise.resolve(true); }
  catch {
    child.kill('SIGKILL');
    return scopeStop ? scopeStop.then(res => res !== null) : Promise.resolve(false);
  }
}

function buildSpawnEnv(processEnv, envDenylist) {
  if (!envDenylist?.length) return processEnv;
  const base = { ...(processEnv ?? process.env) };
  if (process.platform === 'win32') {
    const blocked = new Set(envDenylist.map(k => k.toUpperCase()));
    for (const key of Object.keys(base)) if (blocked.has(key.toUpperCase())) delete base[key];
  } else {
    for (const key of envDenylist) delete base[key];
  }
  return base;
}

export async function spawnCommand(wrapped, { cwd, processEnv, envDenylist, timeoutMs, signal, onChunk } = {}) {
  signal?.throwIfAborted();
  const cwdStat = await stat(cwd).catch(error => {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw new Error(`WORKSPACE_CWD_NOT_FOUND: ${cwd}`, { cause: error });
    throw error;
  });
  if (!cwdStat.isDirectory()) throw new Error(`WORKSPACE_CWD_NOT_FOUND: ${cwd}`);

  const unit = wrapped.unitName && `${wrapped.unitName}.scope`;
  const env = buildSpawnEnv(processEnv, envDenylist);
  const child = spawn(wrapped.argv[0], wrapped.argv.slice(1), {
    cwd, stdio: unit ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
    ...(env ? { env } : {}), detached: process.platform !== 'win32', windowsHide: true,
  });

  const capture = createCapture();
  let reason = null;
  let scopeStarted = false;
  // The launcher cannot exec until we acknowledge readiness. Commit before
  // writing the acknowledgement so even a lost reply cannot trigger a replay.
  child.stdin?.on('error', () => {}); // Launcher may exit before the write.
  child.stdio[3]?.once('close', () => {
    if (!scopeStarted) child.stdin.destroy();
  });
  child.stdio[3]?.once('error', () => child.stdin.destroy());
  child.stdio[3]?.once('data', chunk => {
    if (reason || chunk.toString() !== '1') return child.stdin.destroy();
    scopeStarted = true;
    child.stdin.end('1\n');
  });
  for (const stream of [child.stdout, child.stderr]) {
    collectStream(stream, chunk => {
      capture.push(chunk);
      if (!unit || scopeStarted) onChunk?.(chunk);
    });
  }

  let termination;
  const stop = why => {
    if (reason) return;
    reason = why;
    termination = killTree(child, { unit, processEnv });
  };
  const onAbort = () => stop('aborted');
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => stop('timeout'), timeoutMs);

  let exit;
  try {
    exit = await new Promise((resolve, reject) => {
      child.once('error', error => {
        if (unit && !child.pid && ['ENOENT', 'EACCES'].includes(error.code)) return;
        if (error?.code === 'ENOENT' || (process.platform === 'win32' && error?.code === 'EINVAL')) {
          const hint = process.platform === 'win32' ? ' On Windows, npm/npx/yarn/pnpm and *.cmd/*.bat need script mode.' : '';
          return reject(new Error(`WORKSPACE_COMMAND_NOT_FOUND: ${wrapped.argv[0]}.${hint}`, { cause: error }));
        }
        reject(error);
      });
      child.once('close', (code, sig) => resolve({ code, signal: sig }));
    });
    if (termination && !await termination) throw new Error('WORKSPACE_TERMINATION_UNVERIFIED');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  return { ...exit, reason, scopeStarted, ...capture.result() };
}

export async function executeCommand(argv, { cwd, processEnv, envDenylist, isolateScope, timeoutMs, signal, onChunk } = {}) {
  signal?.throwIfAborted();
  const env = processEnv ?? process.env;
  const wantScope = process.platform === 'linux' && (isolateScope ?? (env.TINA_WORKSPACE_ISOLATE_SCOPE === '1'));
  const unscoped = { argv };
  const scoped = wantScope ? buildIsolatedCommand(argv, { env, isolateScope: true, ...await (systemdRun ??= findSystemdRun()) }) : unscoped;

  const startedAt = performance.now();
  let result = await spawnCommand(scoped, { cwd, processEnv, envDenylist, timeoutMs, signal, onChunk });
  let scopeResult;
  let enforcement;
  if (scoped.unitName) {
    const unit = `${scoped.unitName}.scope`;
    if (result.code !== 0 || result.reason) {
      scopeResult = await systemdCommand('systemctl', ['--user', 'show', unit, '-p', 'Result', '--value'], processEnv);
      void systemdCommand('systemctl', ['--user', 'reset-failed', unit], processEnv);
    }
    if (result.scopeStarted || scopeResult) enforcement = scoped.enforcement;
    if (!result.scopeStarted && !result.reason && !result.signal && result.code !== 0 && result.code !== 137 && scopeResult !== 'oom-kill') {
      const remaining = timeoutMs === undefined ? undefined : Math.ceil(timeoutMs - (performance.now() - startedAt));
      if (signal?.aborted) result.reason = 'aborted';
      else if (remaining !== undefined && remaining <= 0) result.reason = 'timeout';
      else {
        result = await spawnCommand(unscoped, { cwd, processEnv, envDenylist, timeoutMs: remaining, signal, onChunk });
        enforcement = undefined;
        scopeResult = undefined;
      }
    }
  }
  const { code, signal: exitSignal, reason, output, truncated } = result;
  const { diagnostic, ...oom } = classifyExitDiagnostic({ code, signal: exitSignal, reason, scopeResult });
  return JSON.stringify({
    code, signal: exitSignal, reason, ...(enforcement ? { enforcement } : {}),
    output, truncated, ...oom, ...(diagnostic ? { diagnostic } : {}),
  });
}
