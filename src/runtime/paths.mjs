import { realpath, stat } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

// A drive-less absolute Windows path refers to the host's current drive.
export const resolveFromRoot = (root, path) => isAbsolute(path) ? resolve(path) : resolve(root, path);

export const samePath = (a, b) => relative(a, b) === '';

export function isInside(root, target) {
  const rel = relative(root, target);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

// New files do not have a realpath yet. Resolve the nearest existing parent.
export async function canonical(path) {
  try { return await realpath(path); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = dirname(path);
    return parent === path ? path : join(await canonical(parent), basename(path));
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

export async function workspacePaths({ root, unrestricted, protectedPaths = [], processEnv = process.env }) {
  root = await realpath(root);
  if (!(await stat(root)).isDirectory()) throw new Error('WORKSPACE_NOT_DIRECTORY');
  const envPaths = processEnv.TINA_ALLOW_PROTECTED_WRITES === '1' ? []
    : (processEnv.TINA_PROTECTED_WRITE_PATHS ?? '').split(delimiter).map(p => p.trim()).filter(Boolean);
  const protectedRoots = await Promise.all([...protectedPaths, ...envPaths].map(p => canonical(resolve(p))));

  async function target(path, write = false) {
    if (typeof path !== 'string' || !path.trim()) throw new TypeError('path is required');
    const key = await canonical(resolveFromRoot(root, path));
    if (!unrestricted && !isInside(root, key)) throw new Error('WORKSPACE_PATH_OUTSIDE');
    if (write && protectedRoots.some(dir => isInside(dir, key))) {
      throw new Error('WORKSPACE_PROTECTED_PATH: path is protected by the host configuration.');
    }
    return key;
  }
  return { root, target };
}
