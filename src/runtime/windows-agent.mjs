import { execFile } from 'node:child_process';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

let launcher;

async function compileLauncher() {
  const dir = await mkdtemp(join(tmpdir(), 'cortico-agent-'));
  const exe = join(dir, 'supervisor.exe');
  const compiler = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe');
  const source = fileURLToPath(new URL('../../assets/WindowsAgent.cs', import.meta.url));
  try {
    await promisify(execFile)(compiler, ['/nologo', '/target:exe', '/out:' + exe, source],
      { cwd: dir, windowsHide: true, timeout: 30000 });
  } catch (error) {
    await rm(exe, { force: true });
    await rmdir(dir);
    throw error;
  }
  process.once('exit', () => {
    try { rmSync(exe); rmdirSync(dir); } catch { /* Windows may still be releasing the image on host exit. */ }
  });
  return exe;
}

export async function windowsAgentCommand([file, ...args], signal) {
  signal?.throwIfAborted();
  launcher ??= compileLauncher().catch(error => { launcher = undefined; throw error; });
  const cancelled = Promise.withResolvers();
  const stop = () => cancelled.reject(signal.reason);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    // A space-free prefix lets the supervisor forward native and cmd.exe arguments verbatim.
    return { file: await Promise.race([launcher, cancelled.promise]),
      args: [String(process.pid), Buffer.from(file).toString('base64'), ...args], argv0: 'workspace-agent' };
  } finally { signal?.removeEventListener('abort', stop); }
}
