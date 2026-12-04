import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { buildIsolatedCommand, classifyExitDiagnostic, findSystemdRun, systemdCommand } from './linux-scope.mjs';

let systemdRun;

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
      if (rest.length) {
        last = rest.length >= tail
          ? Buffer.from(rest.subarray(-tail))
          : Buffer.concat([last.subarray(-(tail - rest.length)), rest]);
      }
    },
    get bytes() { return total; },
    tailText(n = 4000) {
      if (!total || n <= 0) return '';
      if (last.length >= n) return last.subarray(-n).toString('utf8');
      const h = Buffer.concat(first);
      const combined = last.length ? Buffer.concat([h, last]) : h;
      return combined.subarray(-n).toString('utf8');
    },
    result() {
      const h = Buffer.concat(first);
      const omitted = total - h.length - last.length;
      return omitted > 0
        ? { output: `${h.toString('utf8')}\n[… ${omitted} bytes omitted …]\n${last.toString('utf8')}`, truncated: true }
        : { output: Buffer.concat([h, last]).toString('utf8'), truncated: false };
    },
  };
}

export function killTree(child, { unit, processEnv } = {}) {
  const scopeStop = unit && systemdCommand('systemctl', ['--user', 'stop', unit, '--no-block'], processEnv);
  if (!child.pid) return undefined;
  if (process.platform === 'win32') {
    const sysRoot = processEnv?.SystemRoot ?? process.env.SystemRoot ?? 'C:\\Windows';
    const taskkill = join(sysRoot, 'System32', 'taskkill.exe');
    return new Promise(resolve => {
      const killer = spawn(taskkill, ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.once('error', () => { child.kill(); resolve(false); });
      killer.once('close', code => resolve(code === 0));
    });
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
    return Promise.resolve(true);
  } catch {
    child.kill('SIGKILL');
    return scopeStop ? scopeStop.then(res => res !== null) : Promise.resolve(false);
  }
}

function buildSpawnEnv(processEnv, envDenylist) {
  if (!envDenylist?.length) return processEnv;
  const base = { ...(processEnv ?? process.env) };
  if (process.platform === 'win32') {
    const blocked = new Set(envDenylist.map(k => k.toUpperCase()));
    for (const key of Object.keys(base)) {
      if (blocked.has(key.toUpperCase())) delete base[key];
    }
  } else {
    for (const key of envDenylist) delete base[key];
  }
  return base;
}

export async function spawnCommand(wrapped, { cwd, processEnv, envDenylist, timeoutMs, signal, onChunk } = {}) {
  signal?.throwIfAborted();
  let cwdStat;
  try {
    cwdStat = await stat(cwd);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      throw new Error(`WORKSPACE_CWD_NOT_FOUND: ${cwd}`, { cause: error });
    }
    throw error;
  }
  if (!cwdStat.isDirectory()) throw new Error(`WORKSPACE_CWD_NOT_FOUND: ${cwd}`);

  const unit = wrapped.unitName && `${wrapped.unitName}.scope`;
  const env = buildSpawnEnv(processEnv, envDenylist);
  const child = spawn(wrapped.argv[0], wrapped.argv.slice(1), {
    cwd,
    stdio: unit ? ['ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
    ...(env ? { env } : {}),
    detached: process.platform !== 'win32',
    windowsHide: true,
  });

  const capture = createCapture();
  let scopeStarted = false;
  let unconfirmed = [];
  child.stdio[3]?.once('data', () => {
    scopeStarted = true;
    for (const chunk of unconfirmed) onChunk?.(chunk);
    unconfirmed = [];
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => {
      capture.push(chunk);
      if (unit && !scopeStarted) unconfirmed.push(chunk);
      else onChunk?.(chunk);
    });
  }

  let reason = null;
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
          const hint = process.platform === 'win32'
            ? ' On Windows, npm/npx/yarn/pnpm and *.cmd/*.bat need script mode.'
            : '';
          reject(new Error(`WORKSPACE_COMMAND_NOT_FOUND: ${wrapped.argv[0]}.${hint}`, { cause: error }));
          return;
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
  const { output, truncated } = capture.result();
  return { ...exit, reason, scopeStarted, output, truncated };
}

export async function executeCommand(argv, { cwd, processEnv, envDenylist, isolateScope, timeoutMs, signal, onChunk } = {}) {
  signal?.throwIfAborted();
  const env = processEnv ?? process.env;
  const wantScope = process.platform === 'linux' && (isolateScope ?? (env.TINA_WORKSPACE_ISOLATE_SCOPE === '1'));
  const unscoped = { argv };
  const scoped = wantScope
    ? buildIsolatedCommand(argv, { env, isolateScope: true, ...await (systemdRun ??= findSystemdRun()) })
    : unscoped;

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
    if (!result.scopeStarted && !result.reason && !result.signal && result.code !== 137 && scopeResult !== 'oom-kill') {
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
    code,
    signal: exitSignal,
    reason,
    ...(enforcement ? { enforcement } : {}),
    output,
    truncated,
    ...oom,
    ...(diagnostic ? { diagnostic } : {}),
  });
}
