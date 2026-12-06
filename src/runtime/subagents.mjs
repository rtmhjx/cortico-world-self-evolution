import { realpath } from 'node:fs/promises';
import { customCommandArgs, LIMITS, subagentEnabled, validTimeout } from '../config.mjs';
import { normalizeSpawnEnv } from './env.mjs';
import { isInside, requireDirectory } from './paths.mjs';
import { agentAdapters, findExecutable } from './subagent-adapters.mjs';
import { worktreeTools } from './subagent-worktrees.mjs';

function summary({ id, state, code = null, elapsedMs, subagent }) {
  const { worktreePrepared, ...pub } = subagent ?? {};
  return { subagentId: id, jobId: id, state, code, elapsedMs, ...pub };
}

function isBusy(entry) {
  return entry.state === 'running'
    || entry.state === 'unknown-after-restart'
    || entry.result?.error === 'WORKSPACE_TERMINATION_UNVERIFIED';
}

export function subagentTool(jobs, cwdFor, config) {
  const disabled = () => { throw new Error('WORKSPACE_SUBAGENT_DISABLED'); };
  if (!subagentEnabled(config)) return disabled;
  const { jobsDir, subagentAllowedAgents: allowed, subagentMaxConcurrent, subagentDefaultTimeoutMs } = config;
  const adapters = agentAdapters(customCommandArgs(config.subagentCustomCommand), { probeTimeoutMs: config.probeTimeoutMs });
  const env = normalizeSpawnEnv(config.processEnv ?? process.env, config.envDenylist, { stripGit: true });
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
    const [executable, git, requestedCwd] = await Promise.all([
      adapter.detect(env, signal),
      findExecutable('git', env, false, signal),
      Promise.resolve(cwdFor(cwd)).then(requireDirectory).then(realpath),
    ]);
    if (!executable) throw new Error('WORKSPACE_SUBAGENT_UNAVAILABLE: ' + agent);
    const trees = worktreeTools(git, env, jobsDir, gate);
    const subagent = { agent, requestedCwd, cwd: requestedCwd, worktree: null, branch: null, base: null, timeoutMs };
    // No await between admission and CommandJobs recording its running entry.
    gate();
    if ([...cleaning].some(tree => isInside(tree, requestedCwd))) throw new Error('WORKSPACE_SUBAGENT_WORKTREE_BUSY');
    if (jobs.activeSubagents >= subagentMaxConcurrent) throw new Error('WORKSPACE_SUBAGENT_LIMIT');

    const receipt = await jobs.run({ command: executable, preview: agent, subagent }, 0, signal, async (jobSignal, onChunk, id) => {
      const deadline = AbortSignal.timeout(timeoutMs);
      const stop = AbortSignal.any([jobSignal, deadline]);
      let currentSubagent = subagent;
      const applySubagent = fields => { currentSubagent = jobs.updateSubagent(id, fields).subagent; };
      let result;
      let prepared = false;
      try {
        stop.throwIfAborted();
        gate();
        await trees.prepare(id, requestedCwd, isolateWorktree, stop, applySubagent);
        prepared = true;
        stop.throwIfAborted();
        gate();
        result = await adapter.run(executable, {
          prompt, cwd: currentSubagent.cwd, processEnv: env, isolateScope: config.isolateScope,
          signal: stop, onChunk, beforeSpawn: gate,
        });
      } catch (error) {
        result = { error: error.message.slice(0, LIMITS.errorMaxChars) };
        if (stop.aborted && (error === stop.reason || error.name === 'AbortError')) result.reason = 'aborted';
      }
      if (result.reason === 'aborted' && stop.reason === deadline.reason && deadline.aborted) {
        result.reason = 'timeout';
        result.diagnostic = 'Subagent exceeded timeoutMs.';
      }
      if (prepared) {
        try { Object.assign(result, await trees.changes(currentSubagent)); }
        catch (error) { result.changesError = error.message.slice(0, LIMITS.errorMaxChars); }
      }
      return result;
    });
    return {
      subagentId: receipt.id, jobId: receipt.id, agent, state: receipt.state,
      notifyOnCompletion: receipt.notifyOnCompletion, hint: receipt.hint,
    };
  }

  return async (args, signal) => {
    gate();
    const { action, id } = args;
    if (action === 'detect') {
      const agents = await Promise.all(allowed.map(async agent => ({ agent, path: await adapters.get(agent).detect(env, signal) })));
      gate();
      return { agents: agents.filter(a => a.path) };
    }
    if (!jobs) throw new Error('WORKSPACE_JOBS_UNAVAILABLE');
    if (action === 'spawn') return spawn(args, signal);
    if (action === 'list') {
      const offset = args.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError('Invalid list offset');
      const all = jobs.operate({ action }, 'subagent').jobs;
      const end = offset + LIMITS.listPageSize;
      return { subagents: all.slice(offset, end).map(summary), ...(end < all.length && { nextOffset: end }) };
    }
    if (!['read', 'cancel', 'cleanup'].includes(action)) throw new Error('WORKSPACE_SUBAGENT_INVALID_ACTION');
    if (action === 'cancel') {
      const res = jobs.operate({ action: 'cancel', id }, 'subagent');
      return { ...summary(res), cancellationRequested: res.cancellationRequested };
    }
    const entry = jobs.getEntry(id, 'subagent');
    if (action === 'read') {
      const receipt = jobs.readReceipt(entry);
      const { result = {} } = receipt;
      return {
        ...summary(receipt),
        changedFiles: result.changedFiles ?? null,
        changedFileCount: result.changedFileCount ?? null,
        diffShortstat: result.diffShortstat ?? null,
        head: result.head ?? null,
        headBranch: result.headBranch ?? null,
        outputTail: receipt.outputTail ?? '',
        outputBytes: receipt.outputBytes ?? 0,
        ...(receipt.idleMs !== undefined && { idleMs: receipt.idleMs }),
        ...(receipt.stalled && { stalled: true }),
        ...(result.error && { error: result.error }),
        ...(result.changesError && { changesError: result.changesError }),
        ...(result.diagnostic && { diagnostic: result.diagnostic }),
      };
    }
    const { subagent } = entry;
    if (isBusy(entry) || cleaning.has(subagent.worktree)) throw new Error('WORKSPACE_SUBAGENT_WORKTREE_BUSY');
    if (!subagent.worktree || subagent.cleaned) return { ...summary(jobs.view(entry)), cleaned: Boolean(subagent.cleaned) };
    if ([...jobs.store.records.values()].some(e => e.subagent && isBusy(e) &&
        isInside(subagent.worktree, e.subagent.requestedCwd))) throw new Error('WORKSPACE_SUBAGENT_WORKTREE_BUSY');
    cleaning.add(subagent.worktree);
    try {
      const trees = worktreeTools(await findExecutable('git', env, false, signal), env, jobsDir, gate);
      gate();
      const updated = jobs.updateSubagent(id, await trees.cleanup(id, subagent, signal));
      return summary(jobs.view(updated));
    } finally {
      cleaning.delete(subagent.worktree);
    }
  };
}
