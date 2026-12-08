import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isInside } from './runtime/paths.mjs';

function realpathNearestSync(target) {
  const abs = resolve(target);
  try { return realpathSync(abs); }
  catch (err) {
    if (err?.code !== 'ENOENT') return abs;
    const parent = dirname(abs);
    return parent === abs ? abs : join(realpathNearestSync(parent), basename(abs));
  }
}

export const ID = 'workspace';
const toggles = { read: 'allowRead', write: 'allowWrite', execute: 'allowExecute' };
export const PERMS = Object.keys(toggles);
export const AGENTS = ['codex', 'claude', 'opencode', 'gemini', 'custom'];

export const LIMITS = Object.freeze({
  waitMs: Object.freeze({ min: 0, max: 3_600_000, defaultMax: 600_000, defaultSyncCap: 60_000 }),
  timeoutMs: Object.freeze({ min: 100, max: 2 ** 31 - 1, defaultCommand: 1_800_000, defaultSubagent: 1_800_000 }),
  idleAlertMs: Object.freeze({ min: 100, max: 2 ** 31 - 1, default: 600_000 }),
  subagentConcurrent: Object.freeze({ min: 1, max: 16, default: 3 }),
  listPageSize: 48,
  maxRetainedJobs: 48,
  maxJobAgeMs: 7 * 86400_000,
  outputHeadBytes: 4000,
  outputTailBytes: 12000,
  subagentTailBytes: 4000,
  previewMaxChars: 120,
  errorMaxChars: 1000,
  probeTimeoutMs: 15_000,
  readBytes: Object.freeze({ min: 4, max: 262_144, default: 65_536 }),
  dirEntriesMax: 1000,
  changedFilesMax: 100,
  skillsIndexMax: Object.freeze({ min: 1, max: 32, default: 12 }),
  skillsIndexBytes: 1024,
  skillsStaleMs: 30 * 86400_000,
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
} = {}) {
  if (typeof allowSkills !== 'boolean') throw new Error('allowSkills must be a boolean');
  if (typeof skillsDir !== 'string' || (skillsDir.trim() && !isAbsolute(skillsDir.trim()))) {
    throw new Error('skillsDir must be empty or an absolute path on the World host');
  }
  assertIntRange(
    skillsIndexMax,
    LIMITS.skillsIndexMax,
    `skillsIndexMax must be an integer from ${LIMITS.skillsIndexMax.min} to ${LIMITS.skillsIndexMax.max}`,
    Error,
  );
  return { allowSkills, skillsDir: skillsDir.trim(), skillsIndexMax };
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

export function defaults() {
  return {
    enabled: false, mode: 'workspace-write', root: '', jobsDir: '', maxWaitMs: DEFAULT_WAIT_LIMIT,
    defaultTimeoutMs: LIMITS.timeoutMs.defaultCommand, idleAlertMs: LIMITS.idleAlertMs.default,
    allowRead: true, allowWrite: true, allowExecute: false, permissions: [...PERMS],
    protectedPaths: [], unconfinedExecute: false, loginShell: true, envDenylist: [],
    ...subagentSettings(),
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
  for (const key of [...Object.values(toggles), 'unconfinedExecute', 'loginShell']) {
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
  const root = hostPath(cfg, 'root', ctx?.botDir || '');
  const skills = skillsSettings(cfg);
  const skillsDir = skills.skillsDir || (root ? join(root, 'skills') : '');
  if (!unrestricted && skills.allowSkills && skillsDir) {
    if (!root || !isInside(realpathNearestSync(root), realpathNearestSync(skillsDir))) {
      throw new Error('skillsDir must be inside root in workspace-write mode');
    }
  }
  return {
    mode, unrestricted, permissions, maxWaitMs, defaultTimeoutMs, idleAlertMs,
    protectedPaths, loginShell, isolateScope, envDenylist, ...subagentSettings(cfg),
    ...skills, skillsDir,
    root,
    jobsDir: hostPath(cfg, 'jobsDir', ctx?.dataDir ? join(ctx.dataDir, 'workspace-jobs') : ''),
    deprecated: [
      cfg.search === true && 'search',
      cfg.download?.enabled === true && 'download',
      cfg.permissions.includes('network') && 'permissions.network',
    ].filter(Boolean),
  };
}
