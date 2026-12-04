import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

function pathDirectories(env) {
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH');
  return (pathKey ? env[pathKey] ?? '' : '')
    .split(delimiter)
    .map(entry => entry.trim().replace(/^"+|"+$/g, ''))
    .filter(entry => entry && isAbsolute(entry));
}

export function resolveWorkspaceShell(env = process.env) {
  const directories = pathDirectories(env);
  if (process.platform !== 'win32') {
    if (existsSync('/bin/bash')) return '/bin/bash';
    for (const dir of directories) if (existsSync(join(dir, 'bash'))) return join(dir, 'bash');
    return '/bin/sh';
  }
  for (const dir of directories) if (existsSync(join(dir, 'pwsh.exe'))) return join(dir, 'pwsh.exe');
  return join(env.SystemRoot ?? process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function scriptArguments(script, { platform = process.platform, loginShell = true, tmpDir = tmpdir() } = {}) {
  if (platform !== 'win32') return { args: [loginShell ? '-lc' : '-c', script], cleanup: async () => {} };
  const source = [
    '$ProgressPreference = \'SilentlyContinue\'',
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    '$OutputEncoding = [Console]::OutputEncoding',
    script,
    'if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }',
  ].join('\n');
  const encoded = Buffer.from(source, 'utf16le').toString('base64');
  if (encoded.length <= 30000) {
    return { args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], cleanup: async () => {} };
  }
  const ps1Path = join(tmpDir, `cortico-ws-${randomUUID()}.ps1`);
  writeFileSync(ps1Path, '\ufeff' + source, { encoding: 'utf8', mode: 0o600 });
  return {
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1Path],
    cleanup: async () => { await unlink(ps1Path).catch(() => {}); },
  };
}
