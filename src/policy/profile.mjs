import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { isGuardedPath, isInside, realpathNearestSync } from '../runtime/paths.mjs';

// Compile-time ceiling: `scripts/build-profiles.mjs` flips this to 'unbound'
// only when building the private `-unbound` distribution.
export const MAX_PROFILE = 'public';
export const MAX_PROFILE_FILE_BYTES = 64 * 1024;

export const PROFILES = Object.freeze(['public', 'unbound']);
const PROFILE_RANK = Object.freeze({ public: 0, unbound: 1 });

export function normalizeProfile(value, label = 'profile') {
  if (typeof value !== 'string') throw new Error(`WORKSPACE_INVALID_PROFILE: ${label} must be a string`);
  const normalized = value.trim();
  if (!Object.hasOwn(PROFILE_RANK, normalized)) {
    throw new Error(`WORKSPACE_INVALID_PROFILE: ${label} must be "public" or "unbound"`);
  }
  return normalized;
}

export function minProfile(a, b) {
  const pa = normalizeProfile(a, 'maxProfile');
  const pb = normalizeProfile(b, 'requestedProfile');
  return PROFILE_RANK[pa] <= PROFILE_RANK[pb] ? pa : pb;
}

export function defaultProfileFilePath({
  processEnv = process.env,
  platform = process.platform,
  homeDir = homedir(),
} = {}) {
  const override = typeof processEnv.CORTICO_WSE_PROFILE_FILE === 'string'
    ? processEnv.CORTICO_WSE_PROFILE_FILE.trim()
    : '';
  if (override) return resolve(override);
  if (platform === 'win32') {
    const base = processEnv.APPDATA || join(homeDir, 'AppData', 'Roaming');
    return join(base, 'cortico-wse', 'profile.json');
  }
  const base = processEnv.XDG_CONFIG_HOME || join(homeDir, '.config');
  return join(base, 'cortico-wse', 'profile.json');
}

function readOutOfBandFile(filePath) {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new Error(`WORKSPACE_INVALID_PROFILE: cannot stat profile file ${filePath}: ${error.message}`, { cause: error });
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`WORKSPACE_INVALID_PROFILE: profile file ${filePath} must be a regular non-symlink file`);
  }
  if (st.size > MAX_PROFILE_FILE_BYTES) {
    throw new Error(`WORKSPACE_INVALID_PROFILE: profile file ${filePath} exceeds ${MAX_PROFILE_FILE_BYTES} bytes`);
  }
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new Error(`WORKSPACE_INVALID_PROFILE: cannot read profile file ${filePath}: ${error.message}`, { cause: error });
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`WORKSPACE_INVALID_PROFILE: invalid JSON in profile file ${filePath}`, { cause: error });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`WORKSPACE_INVALID_PROFILE: profile file ${filePath} must be a JSON object`);
  }
  return normalizeProfile(parsed.profile, `${filePath}.profile`);
}

function canWriteTarget(realTarget, realRoot, guardedRoots, guardedExempts, protectedRoots, unrestricted = false) {
  if (!unrestricted && (!realRoot || !isInside(realRoot, realTarget))) return false;
  if (isGuardedPath(realTarget, guardedRoots, guardedExempts)) return false;
  if (protectedRoots.some(dir => isInside(dir, realTarget))) return false;
  return true;
}

export function resolveProfile({
  maxProfile = MAX_PROFILE,
  processEnv = process.env,
  platform = process.platform,
  homeDir = homedir(),
  root = '',
  botDir = '',
  packageDir = '',
  unrestricted = false,
  permissions = [],
  guardedPaths = [],
  guardedExemptPaths = [],
  protectedPaths = [],
} = {}) {
  const ceiling = normalizeProfile(maxProfile, 'MAX_PROFILE');
  const realRoot = root ? realpathNearestSync(root) : '';
  const profileFile = defaultProfileFilePath({ processEnv, platform, homeDir });
  const envRaw = typeof processEnv.CORTICO_WSE_PROFILE === 'string'
    ? processEnv.CORTICO_WSE_PROFILE.trim()
    : '';

  let requestedProfile = 'public';
  let source = 'default';

  if (envRaw) {
    requestedProfile = normalizeProfile(envRaw, 'CORTICO_WSE_PROFILE');
    source = 'env';
  } else if (profileFile) {
    const fileRequested = readOutOfBandFile(profileFile);
    if (fileRequested !== null) {
      const realProfileFile = realpathNearestSync(profileFile);
      const insideWritableRoot = Boolean(realRoot) && isInside(realRoot, realProfileFile);
      if (insideWritableRoot) {
        if (ceiling === 'unbound' && fileRequested === 'unbound') {
          throw new Error(
            `WORKSPACE_UNBOUND_UNSAFE_ROOT: out-of-band profile file ${profileFile} lies inside writable root ${realRoot}.`,
          );
        }
        // Untrusted in-root file cannot escalate above public.
        requestedProfile = 'public';
        source = 'default';
      } else {
        requestedProfile = fileRequested;
        source = 'file';
      }
    }
  }

  const effectiveProfile = minProfile(ceiling, requestedProfile);

  // Startup self-check: refuse to enter unbound if config.json or packageDir
  // is writable (inside root, or anywhere under danger-full-access) without
  // guard/protected isolation.
  if (requestedProfile === 'unbound' && ceiling === 'unbound') {
    const perms = permissions instanceof Set ? permissions : new Set(permissions);
    if (perms.has('write') && (unrestricted || realRoot)) {
      const envProtected = processEnv.TINA_ALLOW_PROTECTED_WRITES === '1'
        ? []
        : (processEnv.TINA_PROTECTED_WRITE_PATHS ?? '').split(delimiter).map(p => p.trim()).filter(Boolean);
      const guardedRoots = guardedPaths.filter(Boolean).map(p => realpathNearestSync(p));
      const guardedExempts = guardedExemptPaths.filter(Boolean).map(p => realpathNearestSync(p));
      const protectedRoots = [...protectedPaths, ...envProtected].filter(Boolean).map(p => realpathNearestSync(p));

      const configPath = botDir ? realpathNearestSync(join(botDir, 'config.json')) : '';
      if (configPath && canWriteTarget(configPath, realRoot, guardedRoots, guardedExempts, protectedRoots, unrestricted)) {
        throw new Error(
          `WORKSPACE_UNBOUND_UNSAFE_ROOT: deployment config.json (${configPath}) is writable inside root (${realRoot}) without guard isolation.`,
        );
      }
      const realPkg = packageDir ? realpathNearestSync(packageDir) : '';
      if (realPkg && canWriteTarget(realPkg, realRoot, guardedRoots, guardedExempts, protectedRoots, unrestricted)) {
        throw new Error(
          `WORKSPACE_UNBOUND_UNSAFE_ROOT: extension packageDir (${realPkg}) is writable inside root (${realRoot}) without guard isolation.`,
        );
      }
    }
  }

  return {
    maxProfile: ceiling,
    requestedProfile,
    effectiveProfile,
    source,
    profileFile,
  };
}
