import { execFile } from 'node:child_process';
import { rmSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { windowsSystemPath } from './env.mjs';

const exec = promisify(execFile);
const launcherDirs = new Set();
let exitCleanupRegistered = false;
let launcher;

function cleanupLauncherDirs() {
  for (const dir of launcherDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may still be releasing the image on host exit. */ }
  }
  launcherDirs.clear();
}

function registerExitCleanup() {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.once('exit', cleanupLauncherDirs);
  for (const sig of ['SIGINT', 'SIGTERM']) {
    const onSignal = () => {
      cleanupLauncherDirs();
      if (process.listenerCount(sig) === 0) {
        try { process.kill(process.pid, sig); } catch { process.exit(128); }
      }
    };
    process.once(sig, onSignal);
  }
}

async function isLiveFile(file) {
  try { return (await stat(file)).isFile(); }
  catch { return false; }
}

async function compileLauncher(processEnv) {
  const dir = await mkdtemp(join(tmpdir(), 'cortico-agent-'));
  const exe = join(dir, 'supervisor.exe');
  const compiler = windowsSystemPath(processEnv, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe');
  const source = fileURLToPath(new URL('../../assets/WindowsAgent.cs', import.meta.url));
  try {
    await exec(compiler, ['/nologo', '/target:exe', '/out:' + exe, source],
      { cwd: dir, env: processEnv, windowsHide: true, timeout: 30000 });
    if (!(await isLiveFile(exe))) throw new Error('Compiled supervisor executable was not produced');
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw new Error(`WORKSPACE_SUBAGENT_WINDOWS_SUPERVISOR_UNAVAILABLE: ${error.message}`, { cause: error });
  }
  launcherDirs.add(dir);
  registerExitCleanup();
  return exe;
}

function raceSignal(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers();
  const stop = () => cancelled.reject(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  return Promise.race([promise, cancelled.promise]).finally(() => signal.removeEventListener('abort', stop));
}

async function ensureLauncher(processEnv, signal) {
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted();
    if (!launcher) {
      const pending = compileLauncher(processEnv).catch(error => {
        if (launcher === pending) launcher = undefined;
        throw error;
      });
      launcher = pending;
    }
    const current = launcher;
    const exe = await raceSignal(current, signal);
    if (await isLiveFile(exe)) return exe;
    if (launcher === current) launcher = undefined;
  }
  throw new Error('WORKSPACE_SUBAGENT_WINDOWS_SUPERVISOR_UNAVAILABLE: compiled supervisor executable is missing');
}

export async function windowsAgentCommand([file, ...args], signal, processEnv) {
  const exe = await ensureLauncher(processEnv, signal);
  // A space-free prefix lets the supervisor forward native and cmd.exe arguments verbatim.
  return {
    file: exe,
    args: [String(process.pid), Buffer.from(file).toString('base64'), ...args],
    argv0: 'workspace-agent',
  };
}
