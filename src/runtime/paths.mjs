import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { lstat, readlink, realpath, stat } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';

// A drive-less absolute Windows path refers to the host's current drive.
export const resolveFromRoot = (root, path) => isAbsolute(path) ? resolve(path) : resolve(root, path);

export const samePath = (a, b) => relative(a, b) === '';

export function isInside(root, target) {
  const rel = relative(root, target);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\s*(?:\.|$))/i;

// NTFS alternate data streams, drive-relative names, device namespaces,
// trailing dots/spaces and reserved device names alias or alter meaning on win32.
export function windowsPathProblem(path) {
  if (typeof path !== 'string' || !path) return 'path is empty';
  if (/^[A-Za-z]:(?![\\/])/.test(path)) return 'drive-relative path';
  if (/^[\\/]{2}[.?](?:[\\/]|$)/.test(path)) return 'device namespace path';
  const parsed = win32.parse(path);
  if (/^[A-Za-z]:$/.test(parsed.root)) return 'drive-relative path';
  if (parsed.root.startsWith('\\\\.\\')) return 'device namespace path';
  const segments = path.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
  for (const segment of segments) {
    if (segment.includes(':')) return `stream or drive-relative segment: ${segment}`;
    if (/[. ]$/.test(segment)) return `segment ends with a dot or space: ${segment}`;
    if (WINDOWS_RESERVED.test(segment)) return `reserved device name: ${segment}`;
  }
  return null;
}

export function realpathNearestSync(target, seen = new Set()) {
  const abs = resolve(target);
  try { return realpathSync(abs); }
  catch (err) {
    if (err?.code === 'ENOENT') {
      try {
        const link = lstatSync(abs);
        if (link.isSymbolicLink() && !seen.has(abs) && seen.size < 32) {
          seen.add(abs);
          return realpathNearestSync(resolve(dirname(abs), readlinkSync(abs)), seen);
        }
      } catch { /* Fall through to parent walk. */ }
    } else if (err?.code !== 'ENOTDIR') {
      throw err;
    }
    const parent = dirname(abs);
    return parent === abs ? abs : join(realpathNearestSync(parent, seen), basename(abs));
  }
}

// New files do not have a realpath yet. Resolve the nearest existing parent.
// Dangling symlinks are followed (bounded) so an outside link target cannot
// masquerade as an in-root file; ENOTDIR leaves the non-directory tail intact.
export async function canonical(path, seen = new Set()) {
  try { return await realpath(path); }
  catch (error) {
    if (error.code === 'ENOENT') {
      const link = await lstat(path).catch(() => null);
      if (link?.isSymbolicLink()) {
        if (seen.has(path) || seen.size >= 32) {
          const loopErr = new Error(`ELOOP: too many levels of symbolic links, realpath '${path}'`);
          loopErr.code = 'ELOOP';
          throw loopErr;
        }
        seen.add(path);
        return canonical(resolve(dirname(path), await readlink(path)), seen);
      }
    } else if (error.code !== 'ENOTDIR') {
      throw error;
    }
    const parent = dirname(path);
    return parent === path ? path : join(await canonical(parent, seen), basename(path));
  }
}

export async function requireDirectory(path) {
  let st;
  try { st = await stat(path); }
  catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      throw new Error(`WORKSPACE_CWD_NOT_FOUND: ${path}`, { cause: error });
    }
    throw error;
  }
  if (!st.isDirectory()) throw new Error(`WORKSPACE_CWD_NOT_FOUND: ${path}`);
  return path;
}

export function isGuardedPath(key, guardedRoots, guardedExempts) {
  return guardedRoots.some(dir =>
    isInside(dir, key) && !guardedExempts.some(exempt => isInside(dir, exempt) && isInside(exempt, key)));
}

export function checkPathBoundary({
  key,
  write = false,
  root,
  unrestricted = false,
  guardedRoots = [],
  guardedExempts = [],
  protectedRoots = [],
  platform = process.platform,
}) {
  if (platform === 'win32') {
    const problem = windowsPathProblem(key);
    if (problem) return { allowed: false, code: 'WORKSPACE_PATH_OUTSIDE', reason: problem };
  }
  if (!unrestricted && (!root || !isInside(root, key))) {
    return { allowed: false, code: 'WORKSPACE_PATH_OUTSIDE', reason: 'path is outside workspace root' };
  }
  if (write && protectedRoots.some(dir => isInside(dir, key))) {
    return {
      allowed: false,
      code: 'WORKSPACE_PROTECTED_PATH',
      reason: 'path is protected by the host configuration.',
    };
  }
  if (isGuardedPath(key, guardedRoots, guardedExempts)) {
    return {
      allowed: false,
      code: 'WORKSPACE_DEPLOYMENT_PATH',
      reason: 'path belongs to the deployment or Memory and is blocked; set allowDeploymentAccess to use it.',
    };
  }
  return { allowed: true };
}

export async function workspacePaths({
  root, unrestricted, protectedPaths = [], guardedPaths = [], guardedExemptPaths = [], processEnv = process.env, profile = 'public',
}) {
  root = await realpath(root);
  if (!(await stat(root)).isDirectory()) throw new Error('WORKSPACE_NOT_DIRECTORY');
  const allowProtectedEnvBypass = profile !== 'public' && processEnv.TINA_ALLOW_PROTECTED_WRITES === '1';
  const envPaths = allowProtectedEnvBypass ? []
    : (processEnv.TINA_PROTECTED_WRITE_PATHS ?? '').split(delimiter).map(p => p.trim()).filter(Boolean);
  const protectedRoots = await Promise.all([...protectedPaths, ...envPaths].map(p => canonical(resolve(p))));
  const guardedRoots = await Promise.all(guardedPaths.filter(Boolean).map(p => canonical(resolve(p))));
  const guardedExempts = await Promise.all(guardedExemptPaths.filter(Boolean).map(p => canonical(resolve(p))));

  function verifyResolved(key, write = false) {
    const decision = checkPathBoundary({
      key,
      write,
      root,
      unrestricted,
      guardedRoots,
      guardedExempts,
      protectedRoots,
    });
    if (!decision.allowed) {
      throw new Error(decision.reason ? `${decision.code}: ${decision.reason}` : decision.code);
    }
    return key;
  }

  async function target(path, write = false) {
    if (typeof path !== 'string' || !path.trim()) throw new TypeError('path is required');
    if (process.platform === 'win32' && /^[A-Za-z]:(?![\\/])/.test(path.trim())) {
      throw new Error('WORKSPACE_PATH_OUTSIDE: drive-relative path');
    }
    const key = await canonical(resolveFromRoot(root, path));
    return verifyResolved(key, write);
  }
  return { root, target, verifyResolved };
}
