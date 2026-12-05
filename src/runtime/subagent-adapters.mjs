import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { executeCommand } from './process.mjs';
import { pathDirectories } from './shell.mjs';

const windows = process.platform === 'win32';
const extensions = ['.exe', '.com', '.cmd', '.bat'];
const batch = path => windows && /\.(cmd|bat)$/i.test(path);
const batchLiterals = (path, args) => !args.includes('{prompt}') &&
  [path, ...args].every(value => !/["%!^&|<>\x00-\x1f]/.test(value));

export async function findExecutable(command, env, allowBatch = true) {
  const absolute = isAbsolute(command);
  if (!absolute && /[/\\:]/.test(command)) return null;
  const suffix = extname(command).toLowerCase();
  if (windows && suffix && !extensions.includes(suffix)) return null;
  for (const dir of absolute ? [''] : pathDirectories(env)) {
    for (const ext of windows && !suffix ? extensions : ['']) {
      const path = resolve(dir, command + ext);
      if (!allowBatch && batch(path)) continue;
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
function cli([command, ...args], selectArgs) {
  return {
    async detect(env) {
      if (!command) return null;
      const path = await findExecutable(command, env);
      if (path && batch(path) && !batchLiterals(path, args)) return null;
      return path;
    },
    async run(path, { prompt, onChunk, ...options }) {
      function invoke(argv, input, progress) {
        let command = [path, ...argv];
        if (batch(path)) {
          if (!batchLiterals(path, argv)) throw new Error('WORKSPACE_SUBAGENT_UNSAFE_BATCH_ARGUMENT');
          const cmd = join(process.env.SystemRoot, 'System32', 'cmd.exe');
          // npm-style shims forward %* to native argv. Double any backslashes next to the closing quote.
          const line = '"' + command.map(arg => '"' + arg.replace(/\\+$/, slashes => slashes + slashes) + '"').join(' ') + '"';
          command = [cmd, '/d', '/v:off', '/s', '/c', line];
        } else command = [path, ...argv.map(arg => arg === '{prompt}' ? prompt : arg)];
        return executeCommand(command, { ...options, onChunk: progress, stdin: input,
          ownProcessTree: true, windowsVerbatimArguments: batch(path) });
      }
      const argv = selectArgs ? await selectArgs(invoke, options.signal) : args;
      return invoke(argv, argv.includes('{prompt}') ? undefined : prompt, onChunk);
    },
  };
}

async function openCodeArgs(invoke, signal) {
  const help = await invoke(['run', '--help']);
  signal?.throwIfAborted();
  if (help.code === 0 && /(?:^|\s)--standalone(?:\s|,|$)/m.test(help.output)) return ['run', '--standalone'];
  const version = await invoke(['--version']);
  signal?.throwIfAborted();
  if (version.code === 0 && /^(?:opencode\s+)?v?1\.\d+\.\d+/im.test(version.output)) return ['run'];
  throw new Error('WORKSPACE_SUBAGENT_OPENCODE_VERSION: cannot confirm a private runner');
}

export function agentAdapters(custom) {
  return new Map(Object.entries({
    codex: cli(['codex', 'exec', '--sandbox', 'workspace-write', '-']),
    claude: cli(['claude', '--print']),
    opencode: cli(['opencode'], openCodeArgs),
    gemini: cli(['gemini', '--prompt', 'Read the task from standard input.']),
    custom: cli(custom),
  }));
}
