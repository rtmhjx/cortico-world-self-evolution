import { isAbsolute, join, relative, resolve } from 'node:path';
import { createPolicy } from './policy/index.mjs';
import { MAX_PROFILE, resolveProfile } from './policy/profile.mjs';
import { PUBLIC_DEFAULT_ENV_DENYLIST } from './runtime/env.mjs';
import { isGuardedPath, isInside, realpathNearestSync } from './runtime/paths.mjs';

export const ID = 'workspace';
const toggles = { read: 'allowRead', write: 'allowWrite', execute: 'allowExecute' };
export const PERMS = Object.keys(toggles);
export const AGENTS = ['codex', 'claude', 'opencode', 'gemini', 'custom'];
export const SANDBOX_ENGINES = ['auto', 'podman', 'docker', 'bwrap', 'wsl-bwrap', 'weak'];

export const LIMITS = Object.freeze({
  waitMs: Object.freeze({ min: 0, max: 3_600_000, defaultMax: 600_000, defaultSyncCap: 60_000 }),
  timeoutMs: Object.freeze({ min: 100, max: 2 ** 31 - 1, defaultCommand: 1_800_000, defaultSubagent: 1_800_000 }),
  idleAlertMs: Object.freeze({ min: 100, max: 2 ** 31 - 1, default: 600_000 }),
  subagentConcurrent: Object.freeze({ min: 1, max: 16, default: 3 }),
  laneTtlMs: Object.freeze({ min: 10_000, max: 7 * 86400_000, default: 3_600_000 }),
  listPageSize: 48,
  maxRetainedJobs: 48,
  maxJobAgeMs: 7 * 86400_000,
  maxPinnedJobs: 16,
  maxPinnedAgeMs: 14 * 86400_000,
  outputHeadBytes: 4000,
  outputTailBytes: 12000,
  subagentTailBytes: 4000,
  previewMaxChars: 120,
  errorMaxChars: 1000,
  probeTimeoutMs: 15_000,
  readBytes: Object.freeze({ min: 4, max: 262_144, default: 65_536 }),
  dirEntriesMax: 1000,
  changedFilesMax: 100,
  editFileBytesMax: 8 * 1024 * 1024,
  maxRunningJobs: 8,
  skillsIndexMax: Object.freeze({ min: 1, max: 32, default: 12 }),
  skillsIndexBytes: 1024,
  skillsStaleMs: 30 * 86400_000,
  skillFileBytesMax: 256 * 1024,
  skillUsageBytesMax: 256 * 1024,
  skillsScanMax: 1000,
});

export const DEFAULT_WAIT_LIMIT = LIMITS.waitMs.defaultMax;
export const MAX_TIMEOUT_MS = LIMITS.timeoutMs.max;

export const inIntRange = (value, { min, max }) =>
  Number.isSafeInteger(value) && value >= min && value <= max;

export function assertIntRange(value, range, message, ErrorType = RangeError) {
  if (!inIntRange(value, range)) throw new ErrorType(message);
  return value;
}

export const validWaitLimit = ms => inIntRange(ms, LIMITS.waitMs);
export const defaultWait = limit => Math.min(LIMITS.waitMs.defaultSyncCap, limit);
export const validTimeout = ms => inIntRange(ms, LIMITS.timeoutMs);
export const validDefaultTimeout = ms => ms === 0 || validTimeout(ms);
export const validIdleAlert = ms => ms === 0 || inIntRange(ms, LIMITS.idleAlertMs);

export function permits(cfg, permission) {
  const { permissions = PERMS } = cfg ?? {};
  const toggle = cfg?.[toggles[permission]];
  return (toggle === undefined || toggle === true) &&
    (permissions instanceof Set ? permissions.has(permission) : Array.isArray(permissions) && permissions.includes(permission));
}

export function subagentEnabled(cfg) {
  return cfg?.allowSubagent === true && permits(cfg, 'execute');
}

export function skillsEnabled(cfg) {
  return cfg?.allowSkills === true && permits(cfg, 'read') && permits(cfg, 'write');
}

export function skillsSettings({
  allowSkills = false,
  skillsDir = '',
  skillsIndexMax = LIMITS.skillsIndexMax.default,
  requireSkillApproval = false,
} = {}) {
  if (typeof allowSkills !== 'boolean') throw new Error('allowSkills must be a boolean');
  if (typeof requireSkillApproval !== 'boolean') throw new Error('requireSkillApproval must be a boolean');
  if (typeof skillsDir !== 'string' || (skillsDir.trim() && !isAbsolute(skillsDir.trim()))) {
    throw new Error('skillsDir must be empty or an absolute path on the World host');
  }
  assertIntRange(
    skillsIndexMax,
    LIMITS.skillsIndexMax,
    `skillsIndexMax must be an integer from ${LIMITS.skillsIndexMax.min} to ${LIMITS.skillsIndexMax.max}`,
    Error,
  );
  return { allowSkills, skillsDir: skillsDir.trim(), skillsIndexMax, requireSkillApproval };
}

// The API 6 generic config editor supports text and numeric pairs, but no
// string-array editor. JSON preserves argv boundaries (including commas).
export function customCommandArgs(text) {
  let argv;
  try {
    if (typeof text === 'string') argv = JSON.parse(text.trim() || '[]');
  } catch { /* Report the expected format below. */ }
  if (!Array.isArray(argv) || argv.some(v => typeof v !== 'string' || v.includes('\0')) ||
      (argv.length && (!argv[0].trim() || argv[0] === '{prompt}')) || argv.filter(v => v === '{prompt}').length > 1) {
    throw new Error('subagentCustomCommand must be JSON text [executable, ...args] with at most one {prompt} argument, or empty');
  }
  return argv;
}

export function subagentSettings({
  allowSubagent = false,
  subagentAllowedAgents = AGENTS,
  subagentMaxConcurrent = LIMITS.subagentConcurrent.default,
  subagentDefaultTimeoutMs = LIMITS.timeoutMs.defaultSubagent,
  subagentCustomCommand = '',
} = {}) {
  if (typeof allowSubagent !== 'boolean') throw new Error('allowSubagent must be a boolean');
  if (typeof subagentAllowedAgents === 'string') {
    subagentAllowedAgents = subagentAllowedAgents.split(',').map(v => v.trim()).filter(Boolean);
  }
  if (!Array.isArray(subagentAllowedAgents) || subagentAllowedAgents.some(a => !AGENTS.includes(a))) {
    throw new Error('subagentAllowedAgents must be a list of known adapter names');
  }
  assertIntRange(
    subagentMaxConcurrent,
    LIMITS.subagentConcurrent,
    `subagentMaxConcurrent must be an integer from ${LIMITS.subagentConcurrent.min} to ${LIMITS.subagentConcurrent.max}`,
    Error,
  );
  assertIntRange(
    subagentDefaultTimeoutMs,
    LIMITS.timeoutMs,
    `subagentDefaultTimeoutMs must be ${LIMITS.timeoutMs.min}..${LIMITS.timeoutMs.max}`,
    Error,
  );
  customCommandArgs(subagentCustomCommand);
  return {
    allowSubagent,
    subagentAllowedAgents: [...new Set(subagentAllowedAgents)],
    subagentMaxConcurrent,
    subagentDefaultTimeoutMs,
    subagentCustomCommand,
  };
}

export function sandboxSettings({
  sandboxEngine = 'auto',
  allowWeakSandbox = false,
  laneTtlMs = LIMITS.laneTtlMs.default,
} = {}) {
  if (typeof sandboxEngine !== 'string' || !SANDBOX_ENGINES.includes(sandboxEngine)) {
    throw new Error(`sandboxEngine must be one of ${SANDBOX_ENGINES.join(', ')}`);
  }
  if (typeof allowWeakSandbox !== 'boolean') {
    throw new Error('allowWeakSandbox must be a boolean');
  }
  assertIntRange(
    laneTtlMs,
    LIMITS.laneTtlMs,
    `laneTtlMs must be an integer from ${LIMITS.laneTtlMs.min} to ${LIMITS.laneTtlMs.max}`,
    Error,
  );
  return { sandboxEngine, allowWeakSandbox, laneTtlMs };
}

export function defaults() {
  return {
    enabled: false, mode: 'workspace-write', root: '', jobsDir: '', maxWaitMs: DEFAULT_WAIT_LIMIT,
    defaultTimeoutMs: LIMITS.timeoutMs.defaultCommand, idleAlertMs: LIMITS.idleAlertMs.default,
    allowRead: true, allowWrite: true, allowExecute: false, permissions: [...PERMS],
    protectedPaths: [], unconfinedExecute: false, loginShell: true, envDenylist: [],
    allowDeploymentAccess: false,
    ...subagentSettings(),
    ...sandboxSettings(),
    ...skillsSettings(),
  };
}

function hostPath(cfg, key, fallback) {
  const path = cfg[key];
  if (typeof path !== 'string' || (path.trim() && !isAbsolute(path.trim()))) {
    throw new Error(`${key} must be empty or an absolute path on the World host`);
  }
  return path.trim() || fallback;
}

const samePathName = (a, b) => Boolean(a) && Boolean(b) && relative(resolve(a), resolve(b)) === '';

// Deployment roots are read+write guarded unless the operator opts out. The
// current root, the built-in SKILL.md manual inside packageDir, and subagent
// worktrees stay reachable inside the guarded root that contains them; a deeper
// guarded root (for example <botDir>/memory) still wins over an exemption on
// its parent.
export function deploymentGuardPaths({ botDir, dataDir, packageDir, root, jobsDir }) {
  const guardedPaths = [];
  if (botDir) {
    guardedPaths.push(
      join(botDir, 'memory'),
      join(botDir, 'workspace'),
      join(botDir, '.env'),
      join(botDir, 'config.json'),
      join(botDir, 'providers'),
    );
  }
  if (dataDir) guardedPaths.push(dataDir);
  if (packageDir) guardedPaths.push(packageDir);
  const builtinSkill = packageDir ? join(packageDir, 'skills', 'workspace', 'SKILL.md') : '';
  const guardedExemptPaths = [root, builtinSkill, jobsDir ? join(jobsDir, 'worktrees') : ''].filter(Boolean);
  return { guardedPaths, guardedExemptPaths };
}

export function settings(ctx) {
  const cfg = { ...defaults(), ...ctx?.cfg };
  const { mode, maxWaitMs, defaultTimeoutMs, idleAlertMs, protectedPaths, isolateScope, loginShell, envDenylist } = cfg;
  if (!['danger-full-access', 'workspace-write'].includes(mode)) throw new Error('Unsupported workspace mode');
  assertIntRange(maxWaitMs, LIMITS.waitMs, `maxWaitMs must be an integer from ${LIMITS.waitMs.min} to ${LIMITS.waitMs.max}`, Error);
  if (!validDefaultTimeout(defaultTimeoutMs)) {
    throw new Error(`defaultTimeoutMs must be 0 or an integer from ${LIMITS.timeoutMs.min} to ${LIMITS.timeoutMs.max}`);
  }
  if (!validIdleAlert(idleAlertMs)) {
    throw new Error(`idleAlertMs must be 0 or an integer from ${LIMITS.idleAlertMs.min} to ${LIMITS.idleAlertMs.max}`);
  }
  for (const key of [...Object.values(toggles), 'unconfinedExecute', 'loginShell', 'allowDeploymentAccess']) {
    if (typeof cfg[key] !== 'boolean') throw new Error(`${key} must be a boolean`);
  }
  if (!Array.isArray(cfg.permissions) || cfg.permissions.some(p => p !== 'network' && !PERMS.includes(p))) {
    throw new Error('permissions must be a subset of read, write, execute');
  }
  const permissions = new Set(PERMS.filter(p => permits(cfg, p)));
  const unrestricted = mode === 'danger-full-access';
  if (!unrestricted && permissions.has('execute') && !cfg.unconfinedExecute) {
    throw new Error(
      'workspace-write mode does not sandbox workspace_run: commands run with the full rights of the OS account. ' +
      'Disable allowExecute (or remove "execute" from permissions), or set unconfinedExecute: true to accept this.',
    );
  }
  if (!Array.isArray(protectedPaths) || protectedPaths.some(p => typeof p !== 'string' || !isAbsolute(p))) {
    throw new Error('protectedPaths must be absolute paths');
  }
  if (isolateScope !== undefined && typeof isolateScope !== 'boolean') throw new Error('isolateScope must be a boolean');
  if (!Array.isArray(envDenylist) || envDenylist.some(k => typeof k !== 'string' || !k)) {
    throw new Error('envDenylist must be an array of non-empty variable names');
  }

  const botDir = ctx?.botDir || '';
  const dataDir = ctx?.dataDir || '';
  const packageDir = ctx?.packageDir || '';
  const root = hostPath(cfg, 'root', dataDir ? join(dataDir, 'workspace') : botDir);
  const jobsDir = hostPath(cfg, 'jobsDir', dataDir ? join(dataDir, 'workspace-jobs') : '');
  const rootIsDefault = !cfg.root.trim();

  const { guardedPaths, guardedExemptPaths } = cfg.allowDeploymentAccess
    ? { guardedPaths: [], guardedExemptPaths: [] }
    : deploymentGuardPaths({ botDir, dataDir, packageDir, root, jobsDir });

  const guardedProtectedPaths = packageDir && !samePathName(packageDir, botDir) && !samePathName(packageDir, root)
    ? [...protectedPaths, packageDir]
    : [...protectedPaths];

  const skills = skillsSettings(cfg);
  const skillsDir = skills.skillsDir || (root ? join(root, 'skills') : '');
  if (!unrestricted && skills.allowSkills && skillsDir) {
    const realSkillsDir = realpathNearestSync(skillsDir);
    if (!root || !isInside(realpathNearestSync(root), realSkillsDir)) {
      throw new Error('skillsDir must be inside root in workspace-write mode');
    }
    const guardRoots = guardedPaths.filter(Boolean).map(p => realpathNearestSync(p));
    const guardExempts = guardedExemptPaths.filter(Boolean).map(p => realpathNearestSync(p));
    if (isGuardedPath(realSkillsDir, guardRoots, guardExempts)) {
      throw new Error('skillsDir falls inside a guarded deployment/Memory path; choose a different skillsDir or set allowDeploymentAccess');
    }
  }
  const skillApprovalFile = skills.allowSkills && skillsDir
    ? (jobsDir ? join(jobsDir, 'approved-skills.json') : join(skillsDir, 'approved-skills.json'))
    : '';
  if (skills.allowSkills && skills.requireSkillApproval && skillApprovalFile) {
    if (!guardedProtectedPaths.some(p => samePathName(p, skillApprovalFile))) {
      guardedProtectedPaths.push(skillApprovalFile);
    }
  }

  const subagents = subagentSettings(cfg);
  const sandbox = sandboxSettings(cfg);
  const lanesDir = dataDir ? join(dataDir, 'lanes') : (jobsDir ? join(jobsDir, 'lanes') : '');
  const processEnv = ctx?.processEnv ?? process.env;
  const profileInfo = resolveProfile({
    maxProfile: MAX_PROFILE,
    processEnv,
    homeDir: ctx?.homeDir,
    platform: ctx?.platform,
    root,
    botDir,
    packageDir,
    unrestricted,
    permissions,
    guardedPaths,
    guardedExemptPaths,
    protectedPaths: guardedProtectedPaths,
  });
  const policy = createPolicy({
    maxProfile: MAX_PROFILE,
    profileInfo,
    root,
    botDir,
    packageDir,
    skillsDir,
    unrestricted,
    permissions,
    unconfinedExecute: cfg.unconfinedExecute,
    allowSubagent: subagents.allowSubagent,
    allowSkills: skills.allowSkills,
    requireSkillApproval: skills.requireSkillApproval,
    protectedPaths: guardedProtectedPaths,
    guardedPaths,
    guardedExemptPaths,
    processEnv,
    homeDir: ctx?.homeDir,
    platform: ctx?.platform,
  });

  const effectiveEnvDenylist = ctx?.cfg?.envDenylist === undefined && policy.profile === 'public'
    ? [...PUBLIC_DEFAULT_ENV_DENYLIST]
    : envDenylist;

  return {
    mode, unrestricted, permissions, maxWaitMs, defaultTimeoutMs, idleAlertMs,
    protectedPaths: guardedProtectedPaths, loginShell, isolateScope, envDenylist: effectiveEnvDenylist, ...subagents,
    ...sandbox, lanesDir,
    ...skills, skillsDir, skillApprovalFile,
    unconfinedExecute: cfg.unconfinedExecute,
    root, rootIsDefault, jobsDir, botDir, dataDir, packageDir,
    guardedPaths, guardedExemptPaths, allowDeploymentAccess: cfg.allowDeploymentAccess,
    profile: policy.profile, maxProfile: policy.maxProfile, policy,
    deprecated: [
      cfg.search === true && 'search',
      cfg.download?.enabled === true && 'download',
      cfg.permissions.includes('network') && 'permissions.network',
    ].filter(Boolean),
  };
}
