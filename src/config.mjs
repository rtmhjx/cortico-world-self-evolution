import { isAbsolute, join } from 'node:path';

export const ID = 'workspace';
const toggles = { read: 'allowRead', write: 'allowWrite', execute: 'allowExecute' };
export const PERMS = Object.keys(toggles);
export const DEFAULT_WAIT_LIMIT = 600000;
export const validWaitLimit = ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= 3600000;
export const defaultWait = limit => Math.min(60000, limit);

export function defaults() {
  return {
    enabled: false, mode: 'danger-full-access', root: '', jobsDir: '', maxWaitMs: DEFAULT_WAIT_LIMIT,
    allowRead: true, allowWrite: true, allowExecute: true, permissions: [...PERMS],
    protectedPaths: [], unconfinedExecute: false, loginShell: true, envDenylist: [],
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
  const { mode, maxWaitMs, protectedPaths, isolateScope, loginShell, envDenylist } = cfg;
  if (!['danger-full-access', 'workspace-write'].includes(mode)) throw new Error('Unsupported workspace mode');
  if (!validWaitLimit(maxWaitMs)) throw new Error('maxWaitMs must be an integer from 0 to 3600000');
  for (const key of [...Object.values(toggles), 'unconfinedExecute', 'loginShell']) {
    if (typeof cfg[key] !== 'boolean') throw new Error(`${key} must be a boolean`);
  }
  if (!Array.isArray(cfg.permissions) || cfg.permissions.some(p => p !== 'network' && !PERMS.includes(p))) {
    throw new Error('permissions must be a subset of read, write, execute');
  }
  const permissions = new Set(PERMS.filter(p => cfg.permissions.includes(p) && cfg[toggles[p]]));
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
  return {
    mode, unrestricted, permissions, maxWaitMs, protectedPaths, loginShell, isolateScope, envDenylist,
    root: hostPath(cfg, 'root', ctx?.botDir || ''),
    jobsDir: hostPath(cfg, 'jobsDir', ctx?.dataDir ? join(ctx.dataDir, 'workspace-jobs') : ''),
    deprecated: [
      cfg.search === true && 'search',
      cfg.download?.enabled === true && 'download',
      cfg.permissions.includes('network') && 'permissions.network',
    ].filter(Boolean),
  };
}
