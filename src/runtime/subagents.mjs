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

function resolveStaticAgentArgv(agent, executable, prompt, customRaw) {
  if (agent === 'custom') {
    const [, ...customArgs] = customCommandArgs(customRaw);
    return [executable, ...customArgs.map(a => (a === '{prompt}' ? prompt : a))];
  }
  if (agent === 'codex') return [executable, 'exec', '--sandbox', 'workspace-write', '-'];
  if (agent === 'claude') return [executable, '--print'];
  if (agent === 'opencode') return [executable, 'run', '--standalone'];
  if (agent === 'gemini') return [executable, '--prompt', 'Read the task from standard input.'];
  return [executable];
}

export function subagentTool(jobs, cwdFor, config) {
  const disabled = () => { throw new Error('WORKSPACE_SUBAGENT_DISABLED'); };
  if (!subagentEnabled(config)) return disabled;
  const {
    jobsDir,
    subagentAllowedAgents: allowed,
    subagentMaxConcurrent,
    subagentDefaultTimeoutMs,
    laneManager = null,
    policy = null,
    allowWeakFallback = false,
  } = config;
  const adapters = agentAdapters(customCommandArgs(config.subagentCustomCommand), { probeTimeoutMs: config.probeTimeoutMs });
  const env = normalizeSpawnEnv(config.processEnv ?? process.env, config.envDenylist, { stripGit: true });
  const cleaning = new Set();

  function gate() {
    if (config.subagentGate?.() === false) disabled();
  }

  async function spawnSandbox({
    agent,
    prompt,
    cwd,
    sandboxNetwork = 'none',
    tests,
    timeoutMs = subagentDefaultTimeoutMs,
  }, signal) {
    if (sandboxNetwork !== 'none') {
      throw new Error(`WORKSPACE_LANE_NETWORK_DENIED: unsupported sandboxNetwork "${sandboxNetwork}" (only "none")`);
    }
    if (tests !== undefined && (typeof tests !== 'string' || !tests.trim())) {
      throw new TypeError('tests must be a non-empty string');
    }
    if (!laneManager) throw new Error('WORKSPACE_LANE_UNAVAILABLE: lanesDir is not configured');

    let executable = null;
    if (agent !== undefined) {
      if (!allowed.includes(agent)) throw new Error('WORKSPACE_SUBAGENT_NOT_ALLOWED');
      executable = await adapters.get(agent).detect(env, signal);
      if (!executable) throw new Error('WORKSPACE_SUBAGENT_UNAVAILABLE: ' + agent);
    }

    const requestedCwd = await Promise.resolve(cwdFor(cwd)).then(requireDirectory).then(realpath);
    const lanePolicy = policy?.forLane?.({ id: 'admission', root: requestedCwd, network: sandboxNetwork });
    if (lanePolicy) {
      const dec = lanePolicy.check('spawn', '', { sandboxRequired: true });
      if (!dec.allowed) throw new Error(dec.reason ? `${dec.code}: ${dec.reason}` : dec.code);
    }

    const { selected } = await laneManager.selectEngine({ allowWeakFallback, policy, signal });
    const agentCommand = executable
      ? resolveStaticAgentArgv(agent, executable, prompt, config.subagentCustomCommand)
      : undefined;
    const agentLabel = agent ?? 'lane-runner';
    const subagent = {
      agent: agentLabel,
      sandbox: true,
      requestedCwd,
      cwd: requestedCwd,
      tier: selected.tier,
      engine: selected.engine,
      isolation: selected.isolation,
      isTrueSandbox: selected.isTrueSandbox,
      network: sandboxNetwork,
      timeoutMs,
    };

    gate();
    if (jobs.activeSubagents >= subagentMaxConcurrent) throw new Error('WORKSPACE_SUBAGENT_LIMIT');

    const receipt = await jobs.run(
      { command: selected.executable || agentLabel, preview: `sandbox:${agentLabel}`, subagent },
      0,
      signal,
      async (jobSignal, onChunk, id) => {
        const deadline = AbortSignal.timeout(timeoutMs);
        const stop = AbortSignal.any([jobSignal, deadline]);
        jobs.updateSubagent(id, { laneId: id });
        try {
          stop.throwIfAborted();
          gate();
          const laneRes = await laneManager.runLane({
            id,
            sourceRoot: requestedCwd,
            tests,
            agentCommand,
            prompt,
            engine: selected.engine,
            network: sandboxNetwork,
            ttlMs: config.laneTtlMs,
            timeoutMs,
            allowWeakFallback,
            policy,
            signal: stop,
          });
          if (laneRes.hostVerified?.stdoutTail) onChunk(laneRes.hostVerified.stdoutTail);
          if (laneRes.hostVerified?.stderrTail) onChunk(laneRes.hostVerified.stderrTail);
          jobs.updateSubagent(id, {
            laneId: laneRes.laneId,
            tier: laneRes.tier,
            engine: laneRes.engine,
            isolation: laneRes.isolation,
            isTrueSandbox: laneRes.isTrueSandbox,
            network: laneRes.network,
            bundleHash: laneRes.bundleHash,
            patchSummary: laneRes.patchSummary,
            applyCommand: laneRes.applyCommand,
          });
          const result = {
            code: Number.isInteger(laneRes.exitCode) ? laneRes.exitCode : (laneRes.state === 'completed' ? 0 : 1),
            laneId: laneRes.laneId,
            tier: laneRes.tier,
            engine: laneRes.engine,
            isolation: laneRes.isolation,
            isTrueSandbox: laneRes.isTrueSandbox,
            network: laneRes.network,
            bundleHash: laneRes.bundleHash,
            patchSummary: laneRes.patchSummary,
            applyCommand: laneRes.applyCommand,
            hostVerified: laneRes.hostVerified,
            sandboxReported: laneRes.sandboxReported,
          };
          if (laneRes.error) result.error = laneRes.error.slice(0, LIMITS.errorMaxChars);
          if (laneRes.state === 'cancelled') result.reason = 'aborted';
          if (laneRes.state === 'timed-out' || (stop.aborted && deadline.aborted)) {
            result.reason = 'timeout';
            result.diagnostic = 'Sandbox lane exceeded timeoutMs.';
          }
          return result;
        } catch (error) {
          const result = { error: error.message.slice(0, LIMITS.errorMaxChars), laneId: id };
          if (stop.aborted && (error === stop.reason || error.name === 'AbortError')) result.reason = 'aborted';
          if (result.reason === 'aborted' && stop.reason === deadline.reason && deadline.aborted) {
            result.reason = 'timeout';
            result.diagnostic = 'Sandbox lane exceeded timeoutMs.';
          }
          return result;
        }
      },
    );

    return {
      subagentId: receipt.id,
      jobId: receipt.id,
      laneId: receipt.id,
      agent: agentLabel,
      sandbox: true,
      tier: selected.tier,
      engine: selected.engine,
      isolation: selected.isolation,
      isTrueSandbox: selected.isTrueSandbox,
      network: sandboxNetwork,
      ...(selected.dockerGroupEquivalentToRoot !== undefined && {
        dockerGroupEquivalentToRoot: selected.dockerGroupEquivalentToRoot,
      }),
      state: receipt.state,
      notifyOnCompletion: receipt.notifyOnCompletion,
      hint: receipt.hint,
    };
  }

  async function spawn({ agent, prompt, cwd, isolateWorktree, sandbox, sandboxNetwork, tests, timeoutMs = subagentDefaultTimeoutMs }, signal) {
    if (sandbox !== undefined && typeof sandbox !== 'boolean') throw new TypeError('sandbox must be a boolean');
    if (typeof prompt !== 'string' || !prompt.trim()) throw new TypeError('prompt must be a non-empty string');
    if (!validTimeout(timeoutMs)) throw new TypeError('Invalid subagent timeoutMs');
    if (sandbox === true) {
      return spawnSandbox({ agent, prompt, cwd, sandboxNetwork, tests, timeoutMs }, signal);
    }
    if (!allowed.includes(agent)) throw new Error('WORKSPACE_SUBAGENT_NOT_ALLOWED');
    if (isolateWorktree !== undefined && typeof isolateWorktree !== 'boolean') throw new TypeError('isolateWorktree must be a boolean');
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
      const entry = jobs.getEntry(id, 'subagent');
      const res = jobs.operate({ action: 'cancel', id }, 'subagent');
      if (entry.subagent?.sandbox) await laneManager?.cancelLane(id).catch(() => {});
      return { ...summary(res), cancellationRequested: res.cancellationRequested };
    }
    const entry = jobs.getEntry(id, 'subagent');
    if (action === 'read') {
      const receipt = jobs.readReceipt(entry);
      const { result = {} } = receipt;
      if (receipt.subagent?.sandbox) {
        const patchSummary = result.patchSummary ?? receipt.subagent.patchSummary ?? null;
        return {
          ...summary(receipt),
          sandbox: true,
          laneId: result.laneId ?? receipt.subagent.laneId ?? receipt.id,
          engine: result.engine ?? receipt.subagent.engine ?? null,
          tier: result.tier ?? receipt.subagent.tier ?? null,
          isolation: result.isolation ?? receipt.subagent.isolation ?? null,
          isTrueSandbox: result.isTrueSandbox ?? receipt.subagent.isTrueSandbox ?? null,
          network: result.network ?? receipt.subagent.network ?? 'none',
          bundleHash: result.bundleHash ?? receipt.subagent.bundleHash ?? null,
          patchSummary,
          changedFiles: patchSummary?.changedFiles ?? null,
          changedFileCount: patchSummary?.changedFileCount ?? null,
          diffShortstat: patchSummary?.diffShortstat ?? null,
          applyCommand: result.applyCommand ?? receipt.subagent.applyCommand ?? null,
          hostVerified: result.hostVerified ?? null,
          sandboxReported: result.sandboxReported ?? null,
          outputTail: receipt.outputTail ?? '',
          outputBytes: receipt.outputBytes ?? 0,
          ...(receipt.idleMs !== undefined && { idleMs: receipt.idleMs }),
          ...(receipt.stalled && { stalled: true }),
          ...(result.error && { error: result.error }),
          ...(result.diagnostic && { diagnostic: result.diagnostic }),
        };
      }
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
    if (subagent.sandbox) {
      if (isBusy(entry) || laneManager?.activeRuns?.has(id)) throw new Error('WORKSPACE_LANE_BUSY');
      if (subagent.cleaned) return { ...summary(jobs.view(entry)), cleaned: true, discarded: true };
      await laneManager?.discardLane(id);
      const updated = jobs.updateSubagent(id, { cleaned: true });
      return { ...summary(jobs.view(updated)), cleaned: true, discarded: true };
    }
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
