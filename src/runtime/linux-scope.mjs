import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

const exec = promisify(execFile);

const scopeLauncher = String.raw`
{ printf '%s\n' "$1" > /proc/self/oom_score_adj; } 2>/dev/null || :
shift
printf '1' >&3 || exit 125
exec "$@" 3>&-
`;

export function buildIsolatedCommand(argv, {
  platform = process.platform, env = process.env, isolateScope, systemdRunPath, systemdVersion = 0, unitName,
} = {}) {
  const enabled = isolateScope ?? (env.TINA_WORKSPACE_ISOLATE_SCOPE === '1');
  if (platform !== 'linux' || !enabled || !systemdRunPath) return { argv };
  unitName ??= `cortico-ws-${randomUUID().slice(0, 8)}`;
  return {
    argv: [
      typeof systemdRunPath === 'string' ? systemdRunPath : 'systemd-run', '--user', '--scope', '--quiet',
      `--unit=${unitName}`,
      '-p', `MemoryHigh=${env.TINA_WORKSPACE_MEM_HIGH ?? '4G'}`,
      '-p', `MemoryMax=${env.TINA_WORKSPACE_MEM_MAX ?? '6G'}`,
      '-p', `MemorySwapMax=${env.TINA_WORKSPACE_MEM_SWAP_MAX ?? '2G'}`,
      '-p', 'KillSignal=SIGKILL',
      ...(systemdVersion >= 253 ? ['-p', 'OOMPolicy=kill'] : []),
      ...(systemdVersion >= 254 ? ['--expand-environment=no'] : []),
      '--', '/bin/sh', '-c', scopeLauncher, 'cortico-workspace', env.TINA_WORKSPACE_OOM_SCORE_ADJ ?? '400', ...argv,
    ],
    enforcement: 'systemd-user-scope',
    unitName,
  };
}

export function classifyExitDiagnostic({ code, signal, reason = null, scopeResult }) {
  if (scopeResult === 'oom-kill') {
    return { oomKilled: true, diagnostic: 'Process was terminated by the Linux OOM killer inside the isolated workspace memory scope. Reduce memory usage or offload weights.' };
  }
  if (reason === 'timeout') {
    return { diagnostic: 'Process exceeded timeoutMs and was terminated. For heavy or long tasks, pass waitMs=0 to run as a background job with sufficient timeoutMs.' };
  }
  if (reason === 'aborted') return { diagnostic: 'Process was cancelled/aborted before completion.' };
  if (reason === null && signal === 'SIGKILL') return { suspectedOom: true, diagnostic: 'Process received SIGKILL. Its cause is unknown.' };
  if (reason === null && code === 137) return { diagnostic: 'Exit code 137; the cause is unknown.' };
  return { diagnostic: null };
}

export async function systemdCommand(file, args, env, timeout = 5000) {
  try {
    const { stdout } = await exec(file, args, { env, timeout, killSignal: 'SIGKILL', maxBuffer: 8192 });
    return stdout.trim();
  } catch { return null; }
}

export async function findSystemdRun() {
  for (const systemdRunPath of ['/usr/bin/systemd-run', 'systemd-run']) {
    const version = await systemdCommand(systemdRunPath, ['--version']);
    if (version !== null) return { systemdRunPath, systemdVersion: Number(/^systemd (\d+)/.exec(version)?.[1] ?? 0) };
  }
  return {};
}
