import { DEFAULT_WAIT_LIMIT, defaultWait, PERMS, validWaitLimit } from '../config.mjs';
import { getWorkspaceSpecs } from '../tool-specs.mjs';
import { CommandJobs } from './command-jobs.mjs';
import { fileTools } from './files.mjs';
import { resolveFromRoot, workspacePaths } from './paths.mjs';
import { executeCommand } from './process.mjs';
import { resolveWorkspaceShell, scriptArguments } from './shell.mjs';

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

function commandTools(jobs, cwdFor, { maxWaitMs, processEnv, envDenylist, isolateScope, loginShell }) {
  const shell = resolveWorkspaceShell(processEnv);
  return {
    async workspace_run({ script, command, args, cwd, timeoutMs, waitMs = defaultWait(maxWaitMs) }, signal) {
      const scripted = script !== undefined;
      if (scripted === (command !== undefined || args !== undefined)) {
        throw new TypeError('Pass either script or command (+ optional args), not both');
      }
      if (scripted && (typeof script !== 'string' || !script)) throw new TypeError('script must be a non-empty string');
      args ??= [];
      if (!scripted && (typeof command !== 'string' || !command || !Array.isArray(args) || !args.every(a => typeof a === 'string'))) {
        throw new TypeError('command must be a non-empty string and args must be an array of strings');
      }
      if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > MAX_TIMEOUT_MS)) {
        throw new TypeError(`timeoutMs must be an integer from 100 to ${MAX_TIMEOUT_MS}`);
      }
      const directory = await cwdFor(cwd);
      const preview = (scripted ? script : [command, ...args].join(' ')).replace(/\s+/g, ' ').trim().slice(0, 120);
      const executable = scripted ? shell : command;
      async function execute(runSignal, onChunk) {
        const prepared = scripted ? scriptArguments(script, { loginShell }) : { args };
        try {
          return await executeCommand([executable, ...prepared.args], {
            cwd: directory, processEnv, envDenylist, isolateScope, timeoutMs, signal: runSignal, onChunk,
          });
        } finally { await prepared.cleanup?.(); }
      }
      return jobs ? jobs.run({ command: executable, preview }, waitMs, signal, execute) : execute(signal);
    },
    workspace_job(args) {
      if (!jobs) throw new Error('WORKSPACE_JOBS_UNAVAILABLE');
      return jobs.operate(args);
    },
  };
}

export async function openWorkspace(options) {
  const { mode, unrestricted = !mode || mode === 'danger-full-access', maxWaitMs = DEFAULT_WAIT_LIMIT,
    jobsDir, isCurrent = () => true, onJobComplete, onJobError } = options;
  if (!validWaitLimit(maxWaitMs)) throw new TypeError('maxWaitMs must be a safe integer between 0 and 3600000');
  const permissions = new Set(options.permissions ?? PERMS);
  const paths = await workspacePaths({ ...options, unrestricted });
  function cwdFor(cwd) {
    if (cwd === undefined) return paths.root;
    if (typeof cwd !== 'string' || !cwd.trim()) throw new TypeError('cwd must be a non-empty string');
    if (unrestricted) return resolveFromRoot(paths.root, cwd);
    if (!permissions.has('read')) throw new Error('WORKSPACE_PERMISSION_DENIED');
    return paths.target(cwd);
  }
  const jobs = permissions.has('execute') && jobsDir
    ? new CommandJobs({ directory: jobsDir, notify: onJobComplete, onError: onJobError, maxWaitMs })
    : null;
  const tools = { ...fileTools(paths.target), ...commandTools(jobs, cwdFor, { ...options, maxWaitMs }) };
  const shutdown = new AbortController();
  const pending = new Set();
  let closing;

  const handlers = new Map(getWorkspaceSpecs({ permissions }).map(({ name }) => [name, async (args = {}, context) => {
    if (shutdown.signal.aborted) throw new Error('WORKSPACE_CLOSED');
    if (!isCurrent()) throw new Error('WORKSPACE_UNAVAILABLE');
    const signal = context?.signal ? AbortSignal.any([shutdown.signal, context.signal]) : shutdown.signal;
    signal.throwIfAborted();
    const op = tools[name](args, signal);
    pending.add(op);
    try { return JSON.stringify(await op); } finally { pending.delete(op); }
  }]));
  function dispose() {
    if (!closing) {
      const jobsClosing = jobs?.close();
      shutdown.abort();
      closing = Promise.all([jobsClosing, Promise.allSettled(pending)]).then(() => {});
    }
    return closing;
  }
  return { handlers, jobs, dispose };
}
