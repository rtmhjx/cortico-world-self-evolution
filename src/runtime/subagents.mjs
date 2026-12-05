import { realpath } from 'node:fs/promises';
import { customCommandArgs, subagentEnabled, validTimeout } from '../config.mjs';
import { buildSpawnEnv } from './process.mjs';
import { agentAdapters, findExecutable } from './subagent-adapters.mjs';
import { worktreeTools } from './subagent-worktrees.mjs';

function summary({ id, state, code = null, elapsedMs, subagent }) {
  return { subagentId: id, jobId: id, state, code, elapsedMs, ...subagent };
}

export function subagentTool(jobs, cwdFor, config) {
  const disabled = () => { throw new Error('WORKSPACE_SUBAGENT_DISABLED'); };
  if (!subagentEnabled(config)) return disabled;
  const { jobsDir, subagentAllowedAgents: allowed, subagentMaxConcurrent, subagentDefaultTimeoutMs } = config;
  const adapters = agentAdapters(customCommandArgs(config.subagentCustomCommand));
  const env = { ...buildSpawnEnv(config.processEnv ?? process.env, config.envDenylist) };
  // A parent Git hook may export a different checkout or index. Every child
  // must discover the repository belonging to its own working directory.
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE)$/i.test(key)) delete env[key];
  }
  const cleaning = new Set();
  function gate() {
    if (config.subagentGate?.() === false) disabled();
  }
  async function spawn({ agent, prompt, cwd, isolateWorktree, timeoutMs = subagentDefaultTimeoutMs }, signal) {
    if (!allowed.includes(agent)) throw new Error('WORKSPACE_SUBAGENT_NOT_ALLOWED');
    if (typeof prompt !== 'string' || !prompt.trim()) throw new TypeError('prompt must be a non-empty string');
    if (isolateWorktree !== undefined && typeof isolateWorktree !== 'boolean') throw new TypeError('isolateWorktree must be a boolean');
    if (!validTimeout(timeoutMs)) throw new TypeError('Invalid subagent timeoutMs');
    const adapter = adapters.get(agent);
    const [path, git, requestedCwd] = await Promise.all([
      adapter.detect(env), findExecutable('git', env), Promise.resolve(cwdFor(cwd)).then(realpath),
    ]);
    if (!path) throw new Error('WORKSPACE_SUBAGENT_UNAVAILABLE: ' + agent);
    const trees = worktreeTools(git, env, jobsDir);
    const subagent = { agent, requestedCwd, cwd: requestedCwd, worktree: null, branch: null, base: null, timeoutMs };
    // No await between admission and CommandJobs recording its running entry.
    gate();
    if (jobs.activeSubagents >= subagentMaxConcurrent) throw new Error('WORKSPACE_SUBAGENT_LIMIT');
    const receipt = await jobs.run({ command: path, preview: agent, subagent }, 0, signal, async (jobSignal, onChunk, id) => {
      const deadline = AbortSignal.timeout(timeoutMs);
      const stop = AbortSignal.any([jobSignal, deadline]);
      let result;
      let prepared = false;
      try {
        await trees.prepare(id, requestedCwd, isolateWorktree, stop, fields => jobs.updateSubagent(id, fields));
        prepared = true;
        stop.throwIfAborted();
        result = await adapter.run(path, { prompt, cwd: subagent.cwd, processEnv: env, isolateScope: config.isolateScope,
          signal: stop, onChunk });
      } catch (error) {
        result = { error: error.message.slice(0, 1000) };
        if (stop.aborted && (error === stop.reason || error.name === 'AbortError')) result.reason = 'aborted';
      }
      if (result.reason === 'aborted' && stop.reason === deadline.reason && deadline.aborted) {
        result.reason = 'timeout';
        result.diagnostic = 'Subagent exceeded timeoutMs.';
      }
      if (prepared) {
        try { Object.assign(result, await trees.changes(subagent)); }
        catch (error) { result.changesError = error.message.slice(0, 1000); }
      }
      return result;
    });
    return { subagentId: receipt.id, jobId: receipt.id, agent, state: receipt.state,
      notifyOnCompletion: receipt.notifyOnCompletion, hint: receipt.hint };
  }
  return async (args, signal) => {
    gate();
    const { action, id } = args;
    if (action === 'detect') {
      const agents = await Promise.all(allowed.map(async agent => ({ agent, path: await adapters.get(agent).detect(env) })));
      return { agents: agents.filter(a => a.path) };
    }
    if (!jobs) throw new Error('WORKSPACE_JOBS_UNAVAILABLE');
    if (action === 'spawn') return spawn(args, signal);
    if (action === 'list') {
      const offset = args.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError('Invalid list offset');
      const all = jobs.operate({ action }, true).jobs;
      const end = offset + 48;
      return { subagents: all.slice(offset, end).map(summary), ...(end < all.length && { nextOffset: end }) };
    }
    if (!['read', 'cancel', 'cleanup'].includes(action)) throw new Error('WORKSPACE_SUBAGENT_INVALID_ACTION');
    const entry = jobs.operate({ action: action === 'cancel' ? 'cancel' : 'read', id }, true);
    if (action === 'cancel') return { ...summary(entry), cancellationRequested: entry.cancellationRequested };
    const { result = {}, subagent } = entry;
    if (action === 'read') return { ...summary(entry), changedFiles: result.changedFiles ?? null,
      changedFileCount: result.changedFileCount ?? null, diffShortstat: result.diffShortstat ?? null,
      head: result.head ?? null, headBranch: result.headBranch ?? null,
      outputTail: entry.outputTail ?? (result.output ?? '').slice(-4000), outputBytes: entry.outputBytes ?? 0,
      ...(result.error && { error: result.error }), ...(result.changesError && { changesError: result.changesError }),
      ...(result.diagnostic && { diagnostic: result.diagnostic }) };
    if (entry.state === 'running' || entry.state === 'unknown-after-restart' ||
        result.error === 'WORKSPACE_TERMINATION_UNVERIFIED' || cleaning.has(id)) throw new Error('WORKSPACE_SUBAGENT_WORKTREE_BUSY');
    if (!subagent.worktree || subagent.cleaned) return { ...summary(entry), cleaned: Boolean(subagent.cleaned) };
    cleaning.add(id);
    try {
      const trees = worktreeTools(await findExecutable('git', env), env, jobsDir);
      jobs.updateSubagent(id, await trees.cleanup(id, subagent));
      return summary(entry);
    } finally { cleaning.delete(id); }
  };
}
