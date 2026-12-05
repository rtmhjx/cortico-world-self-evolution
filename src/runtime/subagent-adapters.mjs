import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { extname, isAbsolute, join } from 'node:path';
import { executeCommand } from './process.mjs';
import { pathDirectories } from './shell.mjs';

const windows = process.platform === 'win32';
const extensions = ['.exe', '.com', '.cmd', '.bat'];

export async function findExecutable(command, env) {
  const absolute = isAbsolute(command);
  if (!absolute && /[/\\:]/.test(command)) return null;
  const suffix = extname(command).toLowerCase();
  if (windows && suffix && !extensions.includes(suffix)) return null;
  for (const dir of absolute ? [''] : pathDirectories(env)) {
    for (const ext of windows && !suffix ? extensions : ['']) {
      const path = (absolute ? command : join(dir, command)) + ext;
      try {
        if ((await stat(path)).isFile()) {
          await access(path, constants.X_OK);
          return path;
        }
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error;
      }
    }
  }
  return null;
}

// The scheduler only needs detect(env) and run(path, task). A protocol adapter
// can implement both without exposing any CLI flags or messages to the World.
function cli([command, ...args]) {
  const batch = path => windows && /\.(cmd|bat)$/i.test(path);
  const safeBatchArg = value => !/["%!\^&|<>\r\n]/.test(value);
  return {
    async detect(env) {
      if (!command) return null;
      const path = await findExecutable(command, env);
      if (path && batch(path) && (args.includes('{prompt}') || ![path, ...args].every(safeBatchArg))) return null;
      return path;
    },
    run(path, { prompt, ...options }) {
      if (batch(path)) {
        // Only host-configured, checked literals enter cmd.exe. The entire task
        // (including quotes, newlines and %variables%) travels through stdin.
        const cmd = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
        const line = '"' + [path, ...args].map(arg => '"' + arg + '"').join(' ') + '"';
        return executeCommand([cmd, '/d', '/v:off', '/s', '/c', line],
          { ...options, stdin: prompt, windowsVerbatimArguments: true });
      }
      return executeCommand([path, ...args.map(arg => arg === '{prompt}' ? prompt : arg)],
        { ...options, stdin: args.includes('{prompt}') ? undefined : prompt });
    },
  };
}

export function agentAdapters(custom) {
  return new Map(Object.entries({
    codex: cli(['codex', 'exec', '--sandbox', 'workspace-write', '-']),
    claude: cli(['claude', '--print']),
    opencode: cli(['opencode', 'run', '--standalone']),
    gemini: cli(['gemini', '--prompt', 'Read the task from standard input.']),
    custom: cli(custom),
  }));
}
