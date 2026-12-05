import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createCapture } from './output.mjs';
import { buildIsolatedCommand, classifyExitDiagnostic, findSystemdRun, systemdCommand } from './linux-scope.mjs';

let systemdRun;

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

export function buildSpawnEnv(processEnv, envDenylist) {
  if (!envDenylist?.length) return processEnv;
  const normalize = key => process.platform === 'win32' ? key.toUpperCase() : key;
  const blocked = new Set(envDenylist.map(normalize));
  return Object.fromEntries(Object.entries(processEnv ?? process.env).filter(([k]) => !blocked.has(normalize(k))));
}

function captureOutput(child, unit, onChunk) {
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
      if (onChunk && unit && !scopeStarted) unconfirmed.push(chunk);
      else onChunk?.(chunk);
    });
  }
  return () => ({ scopeStarted, ...capture.result() });
}

export async function spawnCommand(wrapped, { cwd, processEnv, envDenylist, timeoutMs, signal, onChunk, stdin, windowsVerbatimArguments } = {}) {
  signal?.throwIfAborted();
  const cwdStat = await stat(cwd).catch(error => {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw new Error(`WORKSPACE_CWD_NOT_FOUND: ${cwd}`, { cause: error });
    throw error;
  });
  if (!cwdStat.isDirectory()) throw new Error(`WORKSPACE_CWD_NOT_FOUND: ${cwd}`);

  const unit = wrapped.unitName && `${wrapped.unitName}.scope`;
  const env = buildSpawnEnv(processEnv, envDenylist);
  const child = spawn(wrapped.argv[0], wrapped.argv.slice(1), {
    cwd, stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe', ...(unit ? ['pipe'] : [])],
    env, detached: process.platform !== 'win32', windowsHide: true, windowsVerbatimArguments,
  });
  if (child.stdin) {
    // A CLI may exit (e.g. missing credentials) before consuming its input.
    child.stdin.on('error', () => {});
    child.stdin.end(stdin, 'utf8');
  }

  const output = captureOutput(child, unit, onChunk);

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

  let code, exitSignal;
  try {
    [code, exitSignal] = await once(child, 'close').catch(error => {
      if (unit && !child.pid && ['ENOENT', 'EACCES'].includes(error.code)) return [error.errno, null];
      if (error.code === 'ENOENT' || (process.platform === 'win32' && error.code === 'EINVAL')) {
        const hint = process.platform === 'win32' ? ' On Windows, npm/npx/yarn/pnpm and *.cmd/*.bat need script mode.' : '';
        throw new Error(`WORKSPACE_COMMAND_NOT_FOUND: ${wrapped.argv[0]}.${hint}`, { cause: error });
      }
      throw error;
    });
    if (termination && !await termination) throw new Error('WORKSPACE_TERMINATION_UNVERIFIED');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  return { code, signal: exitSignal, reason, ...output() };
}

export async function executeCommand(argv, options = {}) {
  const { processEnv, isolateScope, timeoutMs, signal } = options;
  signal?.throwIfAborted();
  const env = processEnv ?? process.env;
  const wantScope = process.platform === 'linux' && (isolateScope ?? (env.TINA_WORKSPACE_ISOLATE_SCOPE === '1'));
  const unscoped = { argv };
  const scoped = wantScope ? buildIsolatedCommand(argv, { env, isolateScope: true, ...await (systemdRun ??= findSystemdRun()) }) : unscoped;

  const startedAt = performance.now();
  let result = await spawnCommand(scoped, options);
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
        result = await spawnCommand(unscoped, { ...options, timeoutMs: remaining });
        enforcement = undefined;
        scopeResult = undefined;
      }
    }
  }
  const { code, signal: exitSignal, reason, output, truncated } = result;
  const { diagnostic, ...oom } = classifyExitDiagnostic({ code, signal: exitSignal, reason, scopeResult });
  return {
    code, signal: exitSignal, reason, ...(enforcement ? { enforcement } : {}),
    output, truncated, ...oom, ...(diagnostic ? { diagnostic } : {}),
  };
}
