import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

function pathDirectories(env, pathModuleIsAbsolute = isAbsolute) {
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH');
  return (pathKey ? env[pathKey] ?? '' : '')
    .split(delimiter)
    .map(entry => entry.trim().replace(/^"+|"+$/g, ''))
    .filter(entry => entry && pathModuleIsAbsolute(entry));
}

export function resolveWorkspaceShell(env = process.env) {
  const directories = pathDirectories(env);
  if (process.platform !== 'win32') {
    if (existsSync('/bin/bash')) return '/bin/bash';
    for (const directory of directories) {
      const candidate = join(directory, 'bash');
      if (existsSync(candidate)) return candidate;
    }
    return '/bin/sh';
  }
  for (const directory of directories) {
    const executable = join(directory, 'pwsh.exe');
    if (existsSync(executable)) return executable;
  }
  return join(env.SystemRoot ?? process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function scriptArguments(script, { platform = process.platform, loginShell = true, tmpDir = tmpdir() } = {}) {
  if (platform !== 'win32') {
    return { args: [loginShell ? '-lc' : '-c', script], cleanup: async () => {} };
  }
  // Windows PowerShell 5 defaults to the console code page and loses a native
  // program's exit code under -Command. Preserve Unicode and diagnostic codes.
  const source = [
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    '$OutputEncoding = [Console]::OutputEncoding',
    script,
    'if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }',
  ].join('\n');
  const encoded = Buffer.from(source, 'utf16le').toString('base64');
  if (encoded.length <= 30000) {
    return {
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      cleanup: async () => {},
    };
  }
  const ps1Path = join(tmpDir, `cortico-ws-${randomUUID()}.ps1`);
  writeFileSync(ps1Path, '\ufeff' + source, { encoding: 'utf8', mode: 0o600 });
  return {
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1Path],
    cleanup: async () => { await unlink(ps1Path).catch(() => {}); },
  };
}
