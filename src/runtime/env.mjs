import { win32 } from 'node:path';

const GIT_OVERRIDE_RE = /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE)$/i;

export const PUBLIC_DEFAULT_ENV_DENYLIST = Object.freeze([
  'CORTICO_KEY_*',
  '*_API_KEY',
  '*_SECRET',
  '*_TOKEN',
  'GITHUB_TOKEN',
  'NPM_TOKEN',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
]);

function compileDenylist(envDenylist, win) {
  const exact = new Set();
  const patterns = [];
  for (const raw of envDenylist ?? []) {
    if (typeof raw !== 'string' || !raw) continue;
    if (raw.includes('*')) {
      const escaped = raw.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
      patterns.push(new RegExp(`^${escaped}$`, win ? 'i' : ''));
    } else {
      exact.add(win ? raw.toUpperCase() : raw);
    }
  }
  return (key, norm) => exact.has(norm) || patterns.some(re => re.test(key));
}

/**
 * Look up an environment variable, honoring Windows case-insensitive semantics
 * where later keys in a plain object override earlier ones.
 */
export function getEnv(env, key, platform = process.platform) {
  if (!env) return undefined;
  if (platform !== 'win32') return env[key];
  const target = key.toUpperCase();
  let found;
  for (const [k, value] of Object.entries(env)) {
    if (k.toUpperCase() === target) found = value;
  }
  return found;
}

/**
 * Resolve a path under Windows SystemRoot with fallback to process.env and C:\Windows.
 */
export function windowsSystemPath(env, ...parts) {
  const root = getEnv(env, 'SystemRoot', 'win32')?.trim()
    || getEnv(process.env, 'SystemRoot', 'win32')?.trim()
    || 'C:\\Windows';
  return win32.join(root, ...parts);
}

/**
 * Normalize a child process environment dictionary: deduplicate case-colliding
 * keys on Windows (last write wins), remove denylisted keys, and optionally strip
 * parent Git repository overrides or merge extra entries.
 */
export function normalizeSpawnEnv(
  processEnv,
  envDenylist = [],
  { stripGit = false, extra, platform = process.platform } = {},
) {
  const hasDenylist = Boolean(envDenylist?.length);
  const hasExtra = Boolean(extra && Object.keys(extra).length);
  if (processEnv === undefined && !hasDenylist && !stripGit && !hasExtra) return undefined;

  const source = processEnv ?? process.env;
  const win = platform === 'win32';
  const normalize = key => (win ? key.toUpperCase() : key);
  const isBlocked = compileDenylist(envDenylist, win);
  const entries = new Map();

  const apply = (obj, honorFilters) => {
    if (!obj) return;
    for (const [key, value] of Object.entries(obj)) {
      const norm = normalize(key);
      if (value === undefined) {
        entries.delete(norm);
        continue;
      }
      if (honorFilters && (isBlocked(key, norm) || (stripGit && GIT_OVERRIDE_RE.test(key)))) continue;
      entries.set(norm, [key, value]);
    }
  };

  apply(source, true);
  apply(extra, false);
  return Object.fromEntries(entries.values());
}
