import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { extname, isAbsolute, resolve } from 'node:path';
import { LIMITS } from '../config.mjs';
import { windowsSystemPath } from './env.mjs';
import { executeCommand } from './process.mjs';
import { pathDirectories } from './shell.mjs';

const windows = process.platform === 'win32';
const extensions = ['.exe', '.com', '.cmd', '.bat'];
const IGNORED_PROBE_ERRORS = new Set([
  'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG', 'EINVAL', 'EIO', 'UNKNOWN',
]);
const batch = path => windows && /\.(cmd|bat)$/i.test(path);
const batchLiterals = (path, args) => !args.includes('{prompt}') &&
  [path, ...args].every(value => !/["%!^&|<>\x00-\x1f]/.test(value));

function batchCommand(path, argv, processEnv) {
  if (!batchLiterals(path, argv)) throw new Error('WORKSPACE_SUBAGENT_UNSAFE_BATCH_ARGUMENT');
  const cmd = windowsSystemPath(processEnv, 'System32', 'cmd.exe');
  // npm-style shims forward %* to native argv. Double any backslashes next to the closing quote.
  const line = '"' + [path, ...argv].map(arg => '"' + arg.replace(/\\+$/, slashes => slashes + slashes) + '"').join(' ') + '"';
  return [cmd, '/d', '/v:off', '/s', '/c', line];
}

export async function findExecutable(command, env, allowBatch = true, signal) {
  signal?.throwIfAborted();
  const absolute = isAbsolute(command);
  if (!absolute && /[/\\:]/.test(command)) return null;
  const suffix = extname(command).toLowerCase();
  if (windows && suffix && !extensions.includes(suffix)) return null;
  for (const dir of absolute ? [''] : pathDirectories(env)) {
    for (const ext of windows && !suffix ? extensions : ['']) {
      signal?.throwIfAborted();
      const candidate = resolve(dir, command + ext);
      if (!allowBatch && batch(candidate)) continue;
      try {
        if ((await stat(candidate)).isFile()) {
          await access(candidate, constants.X_OK);
          return candidate;
        }
      } catch (error) {
        if (!IGNORED_PROBE_ERRORS.has(error?.code)) throw error;
      }
    }
  }
  return null;
}

async function openCodeArgs(invoke, signal, probeTimeoutMs) {
  const probe = async argv => {
    signal?.throwIfAborted();
    const deadline = AbortSignal.timeout(probeTimeoutMs);
    const probeSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let res;
    try {
      res = await invoke(argv, undefined, undefined, { signal: probeSignal, captureOptions: undefined });
    } catch (error) {
      if (deadline.aborted && !signal?.aborted) {
        throw new Error('WORKSPACE_SUBAGENT_OPENCODE_VERSION: probe timed out', { cause: error });
      }
      throw error;
    }
    signal?.throwIfAborted();
    if (deadline.aborted) throw new Error('WORKSPACE_SUBAGENT_OPENCODE_VERSION: probe timed out');
    return res;
  };
  const help = await probe(['run', '--help']);
  if (help.code === 0 && /(?:^|\s)--standalone(?:\s|,|$)/m.test(help.output)) return ['run', '--standalone'];
  const version = await probe(['--version']);
  if (version.code === 0 && /^(?:opencode\s+)?v?1\.\d+\.\d+/im.test(version.output)) return ['run'];
  throw new Error('WORKSPACE_SUBAGENT_OPENCODE_VERSION: cannot confirm a standalone or 1.x runner');
}

// The scheduler only needs detect(env, signal) and run(path, task). A protocol adapter
// can implement both without exposing any CLI flags or messages to the World.
function cli({ command, args, probe, probeTimeoutMs = LIMITS.probeTimeoutMs }) {
  return {
    async detect(env, signal) {
      if (!command) return null;
      const executable = await findExecutable(command, env, true, signal);
      if (executable && batch(executable) && !batchLiterals(executable, args)) return null;
      return executable;
    },
    async run(executable, { prompt, onChunk, ...options }) {
      const isBatch = batch(executable);
      function invoke(argv, input, progress, overrides = {}) {
        const merged = { ...options, ...overrides };
        const cmd = isBatch
          ? batchCommand(executable, argv, merged.processEnv)
          : [executable, ...argv.map(arg => arg === '{prompt}' ? prompt : arg)];
        return executeCommand(cmd, {
          captureOptions: { head: 0, tail: LIMITS.subagentTailBytes },
          ...merged,
          onChunk: progress,
          stdin: input,
          ownProcessTree: true,
          windowsVerbatimArguments: isBatch,
        });
      }
      const argv = probe ? await probe(invoke, options.signal, probeTimeoutMs) : args;
      return invoke(argv, argv.includes('{prompt}') ? undefined : prompt, onChunk);
    },
  };
}

export function agentAdapters(custom = [], { probeTimeoutMs = LIMITS.probeTimeoutMs } = {}) {
  const [customCommand = '', ...customArgs] = custom;
  return new Map(Object.entries({
    codex: cli({ command: 'codex', args: ['exec', '--sandbox', 'workspace-write', '-'] }),
    claude: cli({ command: 'claude', args: ['--print'] }),
    opencode: cli({ command: 'opencode', args: [], probe: openCodeArgs, probeTimeoutMs }),
    gemini: cli({ command: 'gemini', args: ['--prompt', 'Read the task from standard input.'] }),
    custom: cli({ command: customCommand, args: customArgs }),
  }));
}
