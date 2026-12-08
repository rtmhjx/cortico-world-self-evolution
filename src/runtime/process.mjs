import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { normalizeSpawnEnv, windowsSystemPath } from './env.mjs';
import { buildIsolatedCommand, classifyExitDiagnostic, findSystemdRun, systemdCommand } from './linux-scope.mjs';
import { createCapture } from './output.mjs';
import { requireDirectory } from './paths.mjs';

let systemdRun;

export function buildSpawnEnv(processEnv, envDenylist) {
  return normalizeSpawnEnv(processEnv, envDenylist);
}

function stopWindowsJob(child) {
  if (child.exitCode !== null || child.signalCode !== null || child.kill()) return true;
  if (!child.pid) return false;
  // child.kill() can return false when supervisor.exe exited right before TerminateProcess.
  return new Promise(resolve => {
    const finish = ok => {
      child.off('exit', onExit);
      child.off('close', onExit);
      child.off('error', onError);
      resolve(ok);
    };
    const onExit = () => finish(child.exitCode !== null || child.signalCode !== null);
    const onError = () => finish(false);
    child.once('exit', onExit);
    child.once('close', onExit);
    child.once('error', onError);
    if (child.exitCode !== null || child.signalCode !== null) onExit();
  });
}

export function killTree(child, { unit, processEnv } = {}) {
  if (!child.pid) return undefined;
  if (process.platform === 'win32') {
    const taskkill = windowsSystemPath(processEnv, 'System32', 'taskkill.exe');
    return new Promise(resolve => {
      const killer = spawn(taskkill, ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      // A failed launcher or a non-zero taskkill exit does not mean the child
      // survived: fall back to child.kill() and to the observed exit state.
      killer.once('error', () => resolve(child.kill() || child.exitCode !== null || child.signalCode !== null));
      killer.once('close', code => resolve(code === 0 || child.exitCode !== null || child.signalCode !== null));
    });
  }
  const scopeStop = unit ? systemdCommand('systemctl', ['--user', 'stop', unit], processEnv) : undefined;
  try {
    process.kill(-child.pid, 'SIGKILL');
    return scopeStop ? scopeStop.then(() => true) : Promise.resolve(true);
  } catch (error) {
    // ESRCH means the process group is already gone: that is a confirmed stop.
    if (error.code === 'ESRCH') return scopeStop ? scopeStop.then(res => res !== null) : Promise.resolve(true);
    child.kill('SIGKILL');
    return scopeStop ? scopeStop.then(res => res !== null) : Promise.resolve(false);
  }
}

function captureOutput(child, unit, onChunk, captureOptions) {
  const capture = createCapture(captureOptions?.head, captureOptions?.tail);
  let scopeStarted = false;
  child.stdio[3]?.once('data', () => {
    scopeStarted = true;
    // Only confirmed attempts contribute to the job's byte count and live tail.
    if (onChunk && capture.bytes) {
      const tail = Buffer.from(capture.tailBytes());
      onChunk(tail, capture.bytes - tail.length);
    }
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => {
      capture.push(chunk);
      if (!unit || scopeStarted) onChunk?.(chunk);
    });
  }
  return () => ({ scopeStarted, ...capture.result() });
}

export async function spawnCommand(wrapped, {
  cwd, processEnv, envDenylist, timeoutMs, signal, onChunk, stdin,
  windowsVerbatimArguments, ownProcessTree, beforeSpawn, captureOptions,
} = {}) {
  signal?.throwIfAborted();
  await requireDirectory(cwd);

  const unit = wrapped.unitName && `${wrapped.unitName}.scope`;
  const env = buildSpawnEnv(processEnv, envDenylist);
  let [file, ...args] = wrapped.argv;
  let argv0;
  const windowsJob = ownProcessTree && process.platform === 'win32';
  if (windowsJob) {
    const { windowsAgentCommand } = await import('./windows-agent.mjs');
    beforeSpawn?.();
    ({ file, args, argv0 } = await windowsAgentCommand(wrapped.argv, signal, env));
  }
  signal?.throwIfAborted();
  beforeSpawn?.();
  const child = spawn(file, args, {
    cwd, stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe', ...(unit ? ['pipe'] : [])],
    env, argv0, detached: process.platform !== 'win32', windowsHide: true, windowsVerbatimArguments,
  });
  if (child.stdin) {
    // A CLI may exit (e.g. missing credentials) before consuming its input.
    child.stdin.on('error', () => {});
    child.stdin.end(stdin, 'utf8');
  }

  const output = captureOutput(child, unit, onChunk, captureOptions);
  let reason = null;
  let termination;
  let scopeExitResult;
  let scopeCleanup;
  let groupReaped = false;
  // A CLI can exit while its children still own its pipes. Reap the group on exit, before waiting for close.
  if (ownProcessTree && !windowsJob) {
    child.once('exit', code => {
      if (unit && !reason) {
        scopeExitResult = code === 0 ? Promise.resolve(null) :
          systemdCommand('systemctl', ['--user', 'show', unit, '-p', 'Result', '--value'], processEnv);
        scopeCleanup = scopeExitResult.then(() => systemdCommand('systemctl', ['--user', 'stop', unit], processEnv));
      }
      try {
        process.kill(-child.pid, 'SIGKILL');
        groupReaped = true;
      } catch (error) {
        if (error.code === 'ESRCH') groupReaped = true;
        else if (termination === undefined) termination = false;
      }
    });
  }

  const stop = why => {
    if (reason) return;
    reason = why;
    if (windowsJob) {
      termination = stopWindowsJob(child);
    } else if (groupReaped) {
      termination = scopeCleanup
        ? scopeCleanup.then(() => true)
        : (unit ? systemdCommand('systemctl', ['--user', 'stop', unit], processEnv).then(() => true) : true);
    } else {
      termination = killTree(child, { unit, processEnv });
    }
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
    // Re-read the child's own state before blaming termination: a natural exit
    // racing a timeout/cancel must not be reported as unverified.
    if (termination !== undefined && !await termination && child.exitCode === null && child.signalCode === null) {
      throw new Error('WORKSPACE_TERMINATION_UNVERIFIED');
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  const [, scopeResult] = await Promise.all([scopeCleanup, scopeExitResult]);
  return { code, signal: exitSignal, reason, scopeResult, ...output() };
}

export async function executeCommand(argv, options = {}) {
  const { processEnv, isolateScope, timeoutMs, signal } = options;
  signal?.throwIfAborted();
  const env = processEnv ?? process.env;
  const wantScope = process.platform === 'linux' && (isolateScope ?? (env.TINA_WORKSPACE_ISOLATE_SCOPE === '1'));
  const unscoped = { argv };
  const systemdInfo = wantScope ? (options.systemdRun ?? await (systemdRun ??= findSystemdRun())) : {};
  const scoped = wantScope ? buildIsolatedCommand(argv, { env, isolateScope: true, ...systemdInfo }) : unscoped;

  const startedAt = performance.now();
  let result = await spawnCommand(scoped, options);
  let scopeResult;
  let enforcement;
  let degradedDiagnostic;
  if (scoped.unitName) {
    const unit = `${scoped.unitName}.scope`;
    if (result.code !== 0 || result.reason) {
      scopeResult = result.scopeResult ?? await systemdCommand('systemctl', ['--user', 'show', unit, '-p', 'Result', '--value'], processEnv);
      await systemdCommand('systemctl', ['--user', 'reset-failed', unit], processEnv);
    }
    if (result.scopeStarted || scopeResult) enforcement = scoped.enforcement;
    if (!result.scopeStarted && !result.reason && !result.signal && result.code !== 137 && scopeResult !== 'oom-kill') {
      const remaining = timeoutMs === undefined ? undefined : Math.ceil(timeoutMs - (performance.now() - startedAt));
      if (signal?.aborted) result.reason = 'aborted';
      else if (remaining !== undefined && remaining <= 0) result.reason = 'timeout';
      else if (isolateScope !== true) {
        // Retry without the scope, but say so in the receipt: the command did
        // run without memory isolation.
        result = await spawnCommand(unscoped, { ...options, timeoutMs: remaining });
        enforcement = 'none';
        degradedDiagnostic = 'systemd scope did not start; command ran without memory isolation.';
        scopeResult = undefined;
      }
    }
  }
  const { code, signal: exitSignal, reason, output, truncated } = result;
  const { diagnostic, ...oom } = classifyExitDiagnostic({ code, signal: exitSignal, reason, scopeResult });
  const note = diagnostic ?? degradedDiagnostic;
  return {
    code, signal: exitSignal, reason, ...(enforcement ? { enforcement } : {}),
    output, truncated, ...oom, ...(note ? { diagnostic: note } : {}),
  };
}
