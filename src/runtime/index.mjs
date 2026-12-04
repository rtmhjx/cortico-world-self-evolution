import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { CommandJobs } from './command-jobs.mjs';
import {
  applyEdits, atomicReplace, createExclusive, decodePage, isInside,
  isProtectedPath, listDirectory, readByteRange, resolveCanonicalPath,
  resolveProtectedRoots, statTarget, withPathLock,
} from './files.mjs';
import { executeCommand } from './process.mjs';
import { resolveWorkspaceShell, scriptArguments } from './shell.mjs';

export { resolveWorkspaceShell };

const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const READ_CONFLICT = 'WORKSPACE_REVISION_CONFLICT: Read this file again at offset 0 without version to get its current version.';

/** Create an owned zero-dependency Node.js workspace runtime. Call dispose() when its World stops. */
export async function openWorkspace({
  root,
  jobsDir,
  maxWaitMs = 600000,
  unrestricted,
  mode,
  permissions = new Set(['read', 'write', 'execute']),
  protectedPaths = [],
  loginShell = true,
  isolateScope,
  envDenylist = [],
  processEnv,
  isCurrent = () => true,
  onJobComplete,
  onJobError,
}) {
  if (!Number.isSafeInteger(maxWaitMs) || maxWaitMs < 0 || maxWaitMs > 3600000) {
    throw new TypeError('maxWaitMs must be a safe integer between 0 and 3600000');
  }
  const isUnrestricted = unrestricted ?? (mode ? mode === 'danger-full-access' : true);
  const perms = permissions instanceof Set ? permissions : new Set(permissions);
  const workspace = await realpath(root);
  if (!(await stat(workspace)).isDirectory()) throw new Error('WORKSPACE_NOT_DIRECTORY');
  const protectedRoots = await resolveProtectedRoots(protectedPaths, processEnv ?? process.env);

  const active = new Map();
  const jobs = perms.has('execute') && jobsDir
    ? new CommandJobs({ directory: jobsDir, notify: onJobComplete, onError: onJobError, maxWaitMs })
    : null;
  let closed = false;
  let disposing;

  function dispose() {
    if (disposing) return disposing;
    closed = true;
    disposing = (async () => {
      const jobsClosing = jobs?.close();
      for (const controller of active.values()) controller.abort();
      await jobsClosing;
      await Promise.allSettled([...active.keys()]);
    })();
    return disposing;
  }

  function ensureActive(operation, context) {
    if (closed) throw new Error('WORKSPACE_CLOSED');
    if (!isCurrent()) throw new Error('WORKSPACE_UNAVAILABLE');
    if (!perms.has(operation)) throw new Error('WORKSPACE_PERMISSION_DENIED');
    context?.signal?.throwIfAborted();
  }

  async function targetFor(path, operation, context) {
    ensureActive(operation, context);
    if (typeof path !== 'string' || !path.trim()) throw new TypeError('path is required');
    const raw = isAbsolute(path) ? resolve(path) : resolve(workspace, path);
    const targetKey = await resolveCanonicalPath(raw);
    if (!isUnrestricted && !isInside(workspace, targetKey)) throw new Error('WORKSPACE_PATH_OUTSIDE');
    if (operation === 'write' && isProtectedPath(targetKey, protectedRoots)) {
      throw new Error('WORKSPACE_PROTECTED_PATH: path is protected by the host configuration.');
    }
    context?.signal?.throwIfAborted();
    return targetKey;
  }

  const defaultWaitMs = Math.min(60000, maxWaitMs);
  const shell = resolveWorkspaceShell(processEnv);

  const rawHandlers = {
    async workspace_read({ path, offset = 0, limit = 65536, version } = {}, context) {
      if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new TypeError('offset must be a non-negative safe integer in bytes');
      }
      if (!Number.isSafeInteger(limit) || limit < 4 || limit > 262144) {
        throw new TypeError('limit must be an integer from 4 to 262144 bytes');
      }
      if (version !== undefined && (typeof version !== 'string' || !version)) {
        throw new TypeError('version must be a non-empty string when provided');
      }
      const targetKey = await targetFor(path, 'read', context);
      const before = await statTarget(targetKey, context?.signal);
      if (!before) throw new Error(`WORKSPACE_NOT_FOUND: ${path}`);
      if (before.type === 'directory') {
        return JSON.stringify(await listDirectory(targetKey, context?.signal));
      }
      if (before.type !== 'file') throw new Error('WORKSPACE_NOT_FILE');
      if (version !== undefined && version !== before.version) throw new Error(READ_CONFLICT);
      if (offset > before.size) throw new RangeError('Read offset exceeds file size');
      const bytes = await readByteRange(targetKey, offset, Math.min(limit, before.size - offset), context?.signal);
      const after = await statTarget(targetKey, context?.signal);
      if (!after || before.version !== after.version) throw new Error(READ_CONFLICT);
      if (bytes.includes(0)) throw new Error('WORKSPACE_BINARY_FILE');
      const { text, length } = decodePage(bytes);
      return JSON.stringify({
        text,
        version: after.version,
        nextOffset: offset + length,
        complete: offset + length === after.size,
      });
    },

    async workspace_write({ path, text, version } = {}, context) {
      if (typeof text !== 'string') throw new TypeError('text must be a UTF-8 string');
      if (version !== undefined && (typeof version !== 'string' || !version)) {
        throw new TypeError('version must be a non-empty string when provided');
      }
      const targetKey = await targetFor(path, 'write', context);
      return withPathLock(targetKey, async () => {
        context?.signal?.throwIfAborted();
        if (version === undefined) {
          await createExclusive(targetKey, text, context?.signal);
          const after = await statTarget(targetKey, context?.signal);
          return JSON.stringify({ version: after.version, created: true });
        }
        const before = await statTarget(targetKey, context?.signal);
        if (!before || before.type !== 'file' || before.version !== version) throw new Error(READ_CONFLICT);
        await atomicReplace(targetKey, text, context?.signal);
        const after = await statTarget(targetKey, context?.signal);
        return JSON.stringify({ version: after.version, created: false });
      });
    },

    async workspace_edit({ path, version, edits, oldString, newString } = {}, context) {
      if (typeof version !== 'string' || !version) throw new TypeError('version is required');
      let normalizedEdits;
      if (edits !== undefined) {
        if (!Array.isArray(edits) || !edits.length || oldString !== undefined || newString !== undefined) {
          throw new TypeError('provide a non-empty edits array (do not mix with top-level oldString/newString)');
        }
        normalizedEdits = edits;
      } else if (typeof oldString === 'string' && oldString.length > 0 && typeof newString === 'string') {
        normalizedEdits = [{ oldString, newString }];
      } else {
        throw new TypeError('edits must be a non-empty array of { oldString, newString }');
      }
      const targetKey = await targetFor(path, 'write', context);
      return withPathLock(targetKey, async () => {
        context?.signal?.throwIfAborted();
        const before = await statTarget(targetKey, context?.signal);
        if (!before || before.type !== 'file' || before.version !== version) throw new Error(READ_CONFLICT);
        const bytes = await readFile(targetKey, { signal: context?.signal });
        if (bytes.includes(0)) throw new Error('WORKSPACE_BINARY_FILE');
        let original;
        try {
          original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        } catch {
          throw new Error('WORKSPACE_INVALID_UTF8: file is not valid UTF-8');
        }
        const content = applyEdits(original, normalizedEdits);
        if (content === original) {
          return JSON.stringify({ version: before.version, replacements: normalizedEdits.length, unchanged: true });
        }
        await atomicReplace(targetKey, content, context?.signal);
        const after = await statTarget(targetKey, context?.signal);
        return JSON.stringify({ version: after.version, replacements: normalizedEdits.length });
      });
    },

    async workspace_run({ script, command, args, cwd, timeoutMs, waitMs = defaultWaitMs } = {}, context) {
      ensureActive('execute', context);
      const hasScript = script !== undefined;
      const hasCommand = command !== undefined || args !== undefined;
      if (hasScript && hasCommand) {
        throw new TypeError('Pass either script or command (+ optional args), not both');
      }
      if (!hasScript && command === undefined) {
        throw new TypeError('workspace_run requires a non-empty script or command');
      }
      if (hasScript && (typeof script !== 'string' || !script.length)) {
        throw new TypeError('script must be a non-empty string');
      }
      const resolvedArgs = hasScript ? undefined : (args ?? []);
      if (!hasScript && (typeof command !== 'string' || !command.length ||
          !Array.isArray(resolvedArgs) || !resolvedArgs.every(arg => typeof arg === 'string'))) {
        throw new TypeError('command must be a non-empty string and args must be an array of strings');
      }
      if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > MAX_TIMEOUT_MS)) {
        throw new TypeError(`timeoutMs must be an integer from 100 to ${MAX_TIMEOUT_MS}`);
      }
      let execCwd = workspace;
      if (cwd !== undefined) {
        if (typeof cwd !== 'string' || !cwd.trim()) throw new TypeError('cwd must be a non-empty string');
        execCwd = isUnrestricted
          ? (isAbsolute(cwd) ? resolve(cwd) : resolve(workspace, cwd))
          : await targetFor(cwd, 'read', context);
      }
      const execCommand = hasScript ? shell : command;
      const preview = (hasScript ? script : [command, ...resolvedArgs].join(' '))
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120);
      const execute = async (signal, onChunk) => {
        const prepared = hasScript ? scriptArguments(script, { loginShell }) : { args: resolvedArgs, cleanup: async () => {} };
        try {
          return await executeCommand([execCommand, ...prepared.args], {
            cwd: execCwd,
            processEnv,
            envDenylist,
            isolateScope,
            timeoutMs,
            signal,
            onChunk,
          });
        } finally {
          await prepared.cleanup();
        }
      };
      return jobs
        ? jobs.run({ command: execCommand, preview }, waitMs, context?.signal, execute)
        : execute(context?.signal);
    },

    async workspace_job({ action, id } = {}, context) {
      ensureActive('execute', context);
      if (!jobs) throw new Error('WORKSPACE_JOBS_UNAVAILABLE');
      return JSON.stringify(jobs.operate({ action, id }));
    },
  };

  const allowedTools = [
    ...(perms.has('read') ? ['workspace_read'] : []),
    ...(perms.has('write') ? ['workspace_write', 'workspace_edit'] : []),
    ...(perms.has('execute') ? ['workspace_run', 'workspace_job'] : []),
  ];

  const handlers = new Map();
  for (const name of allowedTools) {
    const fn = rawHandlers[name];
    handlers.set(name, async (args, context = {}) => {
      if (closed) throw new Error('WORKSPACE_CLOSED');
      if (!isCurrent()) throw new Error('WORKSPACE_UNAVAILABLE');
      const controller = new AbortController();
      const signal = context?.signal ? AbortSignal.any([context.signal, controller.signal]) : controller.signal;
      const operation = Promise.resolve().then(() => fn(args, { ...context, signal }));
      active.set(operation, controller);
      try { return await operation; } finally { active.delete(operation); }
    });
  }

  return { handlers, jobs, dispose };
}
