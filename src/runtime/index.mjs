import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_WAIT_LIMIT, defaultWait, LIMITS, PERMS, permits, skillsEnabled, skillsSettings, subagentEnabled, subagentSettings, validDefaultTimeout, validIdleAlert, validTimeout, validWaitLimit } from '../config.mjs';
import { createPolicy } from '../policy/index.mjs';
import { getWorkspaceSpecs } from '../tool-specs.mjs';
import { CommandJobs } from './command-jobs.mjs';
import { fileTools } from './files.mjs';
import { workspacePaths } from './paths.mjs';
import { executeCommand } from './process.mjs';
import { jobPreview } from './redact.mjs';
import { resolveWorkspaceShell, scriptArguments } from './shell.mjs';
import { createSkillsIndex, recordSkillUsageFromRun, resolveSkillApprovalFile, resolveSkillUsageFile } from './skills.mjs';
import { subagentTool } from './subagents.mjs';

function commandTools(jobs, cwdFor, { maxWaitMs, defaultTimeoutMs, processEnv, envDenylist, isolateScope, loginShell, executeGate, onRun, secretValues = [] }) {
  const shell = resolveWorkspaceShell(processEnv);
  const gate = () => { if (executeGate?.() === false) throw new Error('WORKSPACE_PERMISSION_DENIED'); };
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
      if (timeoutMs !== undefined && !validTimeout(timeoutMs)) {
        throw new TypeError(`timeoutMs must be an integer from ${LIMITS.timeoutMs.min} to ${LIMITS.timeoutMs.max}`);
      }
      const effectiveTimeoutMs = timeoutMs ?? (defaultTimeoutMs > 0 ? defaultTimeoutMs : undefined);
      const directory = await cwdFor(cwd);
      gate();
      onRun?.({ script, command, args, cwd: directory });
      const preview = jobPreview(scripted ? script : [command, ...args].join(' '), LIMITS.previewMaxChars, secretValues);
      const executable = scripted ? shell : command;
      async function execute(runSignal, onChunk) {
        const prepared = scripted ? scriptArguments(script, { loginShell }) : { args };
        try {
          return await executeCommand([executable, ...prepared.args], {
            cwd: directory, processEnv, envDenylist, isolateScope, timeoutMs: effectiveTimeoutMs, signal: runSignal, onChunk, beforeSpawn: gate,
          });
        } finally { await prepared.cleanup?.(); }
      }
      return jobs ? jobs.run({ command: executable, preview }, waitMs, signal, execute) : execute(signal);
    },
    workspace_job(args) {
      gate();
      if (!jobs) throw new Error('WORKSPACE_JOBS_UNAVAILABLE');
      return jobs.operate(args, 'job');
    },
  };
}

export async function openWorkspace(options) {
  const { mode, unrestricted = !mode || mode === 'danger-full-access', maxWaitMs = DEFAULT_WAIT_LIMIT,
    defaultTimeoutMs = LIMITS.timeoutMs.defaultCommand, idleAlertMs = LIMITS.idleAlertMs.default,
    root, createRoot = false, jobsDir, isCurrent = () => true, onJobComplete, onJobStall, onJobError,
    secretValues = [] } = options;
  if (!validWaitLimit(maxWaitMs)) {
    throw new TypeError(`maxWaitMs must be a safe integer between ${LIMITS.waitMs.min} and ${LIMITS.waitMs.max}`);
  }
  if (!validDefaultTimeout(defaultTimeoutMs)) {
    throw new TypeError(`defaultTimeoutMs must be 0 or a safe integer between ${LIMITS.timeoutMs.min} and ${LIMITS.timeoutMs.max}`);
  }
  if (!validIdleAlert(idleAlertMs)) {
    throw new TypeError(`idleAlertMs must be 0 or a safe integer between ${LIMITS.idleAlertMs.min} and ${LIMITS.idleAlertMs.max}`);
  }
  // Only the implicit default root is created; an explicitly configured root
  // must already exist so typos stay visible.
  if (createRoot && root) await mkdir(root, { recursive: true });
  const permissions = new Set(PERMS.filter(p => permits(options, p)));
  const subagents = subagentSettings(options);
  const skills = skillsSettings(options);
  const paths = await workspacePaths({ ...options, unrestricted });
  const resolvedSkillsDir = skills.skillsDir ? skills.skillsDir : join(paths.root, 'skills');
  const policy = options.policy ?? createPolicy({
    ...options,
    root: paths.root,
    skillsDir: resolvedSkillsDir,
    unrestricted,
    permissions,
  });
  const useSkills = skillsEnabled({ ...options, permissions });
  const skillUsageFile = useSkills ? resolveSkillUsageFile(resolvedSkillsDir, jobsDir) : '';
  const skillApprovalFile = useSkills ? resolveSkillApprovalFile(resolvedSkillsDir, jobsDir) : '';
  const skillsIndex = useSkills
    ? createSkillsIndex({
      skillsDir: resolvedSkillsDir,
      maxItems: skills.skillsIndexMax,
      usageFile: skillUsageFile,
      approvalFile: skillApprovalFile,
      requireSkillApproval: skills.requireSkillApproval,
    })
    : null;
  const onRun = useSkills
    ? info => recordSkillUsageFromRun({ skillsDir: resolvedSkillsDir, usageFile: skillUsageFile, ...info })
    : undefined;
  async function cwdFor(cwd) {
    if (cwd === undefined) return paths.verifyResolved(paths.root, false);
    if (typeof cwd !== 'string' || !cwd.trim()) throw new TypeError('cwd must be a non-empty string');
    if (!unrestricted && !permissions.has('read')) throw new Error('WORKSPACE_PERMISSION_DENIED');
    return paths.target(cwd);
  }
  const jobs = permissions.has('execute') && jobsDir
    ? new CommandJobs({
      directory: jobsDir, notify: onJobComplete, onStall: onJobStall, onError: onJobError,
      maxWaitMs, idleAlertMs, secretValues,
    })
    : null;
  const executeGate = () => isCurrent() && policy.check('execute', '', { unrestricted }).allowed && options.executeGate?.() !== false;
  const tools = {
    ...fileTools(paths.target, paths.verifyResolved),
    ...commandTools(jobs, cwdFor, { ...options, maxWaitMs, defaultTimeoutMs, executeGate, onRun, secretValues }),
    workspace_subagent: subagentTool(jobs, cwdFor, { ...options, ...subagents, permissions,
      subagentGate: () => executeGate() && subagentEnabled(options) && options.subagentGate?.() !== false }),
  };
  const shutdown = new AbortController();
  const pending = new Set();
  let closing;

  // The private handler remains callable to reject stale or direct dispatch.
  const names = [...getWorkspaceSpecs({ permissions }).map(spec => spec.name), 'workspace_subagent'];
  const handlers = new Map(names.map(name => [name, async (args = {}, context) => {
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
      shutdown.abort();
      const drain = Promise.allSettled(pending);
      closing = (jobs?.close(drain) ?? drain).then(() => {});
    }
    return closing;
  }
  return { handlers, jobs, skillsIndex, policy, dispose };
}
