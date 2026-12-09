import { delimiter, resolve } from 'node:path';
import {
  checkPathBoundary,
  isInside,
  realpathNearestSync,
  resolveFromRoot,
} from '../runtime/paths.mjs';
import { MAX_PROFILE, resolveProfile } from './profile.mjs';

const FILE_READ_OPS = new Set(['read', 'list']);
const FILE_WRITE_OPS = new Set(['write', 'edit']);
const LANE_OPS = new Set(['lane', 'lane_spawn', 'lane_read', 'lane_write', 'lane_edit', 'lane_run', 'lane_apply']);

function toPermSet(permissions) {
  return permissions instanceof Set ? permissions : new Set(Array.isArray(permissions) ? permissions : []);
}

export function createPolicy(options = {}) {
  const {
    maxProfile = MAX_PROFILE,
    profileInfo: providedProfileInfo,
    root = '',
    botDir = '',
    skillsDir = '',
    unrestricted = false,
    permissions = [],
    unconfinedExecute = false,
    allowSubagent = false,
    allowSkills = false,
    requireSkillApproval = false,
    protectedPaths = [],
    guardedPaths = [],
    guardedExemptPaths = [],
    processEnv = process.env,
    platform = process.platform,
    homeDir,
    laneEvaluator,
  } = options;

  const perms = toPermSet(permissions);
  const profileInfo = providedProfileInfo ?? resolveProfile({
    maxProfile,
    processEnv,
    platform,
    homeDir,
    root,
    botDir,
    packageDir: options.packageDir ?? '',
    unrestricted,
    permissions: perms,
    guardedPaths,
    guardedExemptPaths,
    protectedPaths,
  });

  const profile = profileInfo.effectiveProfile;
  const realRoot = root ? realpathNearestSync(root) : '';
  const realBotDir = botDir ? realpathNearestSync(botDir) : '';
  const realSkillsDir = skillsDir ? realpathNearestSync(skillsDir) : '';
  const allowProtectedEnvBypass = profile !== 'public' && processEnv.TINA_ALLOW_PROTECTED_WRITES === '1';
  const envPaths = allowProtectedEnvBypass
    ? []
    : (processEnv.TINA_PROTECTED_WRITE_PATHS ?? '').split(delimiter).map(p => p.trim()).filter(Boolean);
  const protectedRoots = [...protectedPaths, ...envPaths].filter(Boolean).map(p => realpathNearestSync(resolve(p)));
  const guardedRoots = guardedPaths.filter(Boolean).map(p => realpathNearestSync(resolve(p)));
  const guardedExempts = guardedExemptPaths.filter(Boolean).map(p => realpathNearestSync(resolve(p)));

  const rootCoversBotDir = Boolean(realRoot && realBotDir && isInside(realRoot, realBotDir));

  function resolveCandidate(targetPath) {
    if (!targetPath) return '';
    return realpathNearestSync(realRoot ? resolveFromRoot(realRoot, targetPath) : resolve(targetPath));
  }

  function checkPath(key, write, ctx = {}) {
    return checkPathBoundary({
      key,
      write,
      root: realRoot,
      unrestricted: ctx.unrestricted ?? unrestricted,
      guardedRoots,
      guardedExempts,
      protectedRoots,
      platform,
    });
  }

  function checkExecute(targetPath, ctx = {}) {
    if (!perms.has('execute')) {
      return { allowed: false, code: 'WORKSPACE_PERMISSION_DENIED', reason: 'execute permission is disabled' };
    }
    const modeAllowed = (ctx.unrestricted ?? unrestricted) || unconfinedExecute === true;
    if (!modeAllowed) {
      return { allowed: false, code: 'WORKSPACE_PERMISSION_DENIED', reason: 'unconfinedExecute is required in workspace-write mode' };
    }
    if (profile === 'public' && rootCoversBotDir) {
      return {
        allowed: false,
        code: 'WORKSPACE_PERMISSION_DENIED',
        reason: 'execute is forced off in public profile when workspace root covers botDir',
      };
    }
    if (targetPath) {
      const key = resolveCandidate(targetPath);
      const pathRes = checkPath(key, false, ctx);
      if (!pathRes.allowed) return pathRes;
      return { allowed: true, resolvedPath: key };
    }
    return { allowed: true };
  }

  function checkSkillPromote(targetPath, ctx = {}) {
    if (!allowSkills || !perms.has('read') || !perms.has('write')) {
      return { allowed: false, code: 'WORKSPACE_PERMISSION_DENIED', reason: 'allowSkills requires read and write permissions' };
    }
    const key = resolveCandidate(targetPath);
    if (realSkillsDir && !isInside(realSkillsDir, key)) {
      return { allowed: false, code: 'WORKSPACE_PATH_OUTSIDE', reason: 'skill target must reside inside skillsDir' };
    }
    const pathRes = checkPath(key, false, ctx);
    if (!pathRes.allowed) return pathRes;
    if (requireSkillApproval) {
      const status = ctx.approvalStatus;
      if (status === 'tampered' || (ctx.sha256 && ctx.approvedSha256 && ctx.sha256 !== ctx.approvedSha256)) {
        return {
          allowed: false,
          code: 'WORKSPACE_SKILL_TAMPERED',
          status: 'tampered',
          reason: 'skill SKILL.md sha256 does not match approved-skills.json',
        };
      }
      if (status !== 'approved') {
        return {
          allowed: false,
          code: 'WORKSPACE_SKILL_NOT_APPROVED',
          status: 'pending_review',
          reason: 'skill has not been approved in approved-skills.json',
        };
      }
    }
    return { allowed: true, status: requireSkillApproval ? 'approved' : 'not_required', resolvedPath: key };
  }

  function checkLane(op, targetPath, ctx = {}) {
    if (typeof laneEvaluator === 'function') {
      return laneEvaluator({ op, targetPath, ctx, policy: api });
    }
    const action = op === 'lane' ? (ctx.action || 'status') : op.slice('lane_'.length);
    const lane = ctx.lane;
    if (action === 'apply') {
      if (targetPath && /(?:^|[\\/])\.\.(?:[\\/]|$)|^~|(?:^|[\\/])\.git(?:[\\/]|$)/.test(String(targetPath))) {
        return { allowed: false, code: 'WORKSPACE_LANE_UNSAFE_PATCH', reason: 'unsafe patch target in lane apply' };
      }
      if (ctx.humanApproved !== true || !ctx.bundleHash || ctx.bundleHash !== ctx.approvedBundleHash) {
        return {
          allowed: false,
          code: 'WORKSPACE_LANE_APPROVAL_REQUIRED',
          reason: 'lane apply requires explicit human approval bound to bundleHash',
        };
      }
      return { allowed: true, profile };
    }
    if (lane?.root && targetPath) {
      const laneRoot = realpathNearestSync(lane.root);
      const key = realpathNearestSync(resolveFromRoot(laneRoot, targetPath));
      if (!isInside(laneRoot, key)) {
        return { allowed: false, code: 'WORKSPACE_PATH_OUTSIDE', reason: 'path escapes lane root' };
      }
      const hostRes = checkPathBoundary({
        key,
        write: action === 'write' || action === 'edit',
        root: laneRoot,
        unrestricted: false,
        guardedRoots,
        guardedExempts: [],
        protectedRoots,
        platform,
      });
      if (!hostRes.allowed) return hostRes;
      return { allowed: true, profile, resolvedPath: key };
    }
    if (action === 'spawn' || action === 'run') {
      if (profile === 'public' && ctx.sandboxRequired === false) {
        return { allowed: false, code: 'WORKSPACE_PERMISSION_DENIED', reason: 'unsandboxed lane execution is not allowed in public profile' };
      }
      return { allowed: true, profile, network: lane?.network ?? 'none' };
    }
    return { allowed: true, profile };
  }

  function check(op, targetPath = '', ctx = {}) {
    let result;
    if (FILE_READ_OPS.has(op)) {
      if (!perms.has('read')) {
        result = { allowed: false, code: 'WORKSPACE_PERMISSION_DENIED', reason: 'read permission is disabled' };
      } else if (targetPath) {
        const key = resolveCandidate(targetPath);
        result = { ...checkPath(key, false, ctx), resolvedPath: key };
      } else {
        result = { allowed: true };
      }
    } else if (FILE_WRITE_OPS.has(op)) {
      if (!perms.has('write')) {
        result = { allowed: false, code: 'WORKSPACE_PERMISSION_DENIED', reason: 'write permission is disabled' };
      } else if (targetPath) {
        const key = resolveCandidate(targetPath);
        result = { ...checkPath(key, true, ctx), resolvedPath: key };
      } else {
        result = { allowed: true };
      }
    } else if (op === 'execute') {
      result = checkExecute(targetPath, ctx);
    } else if (op === 'subagent') {
      if (!allowSubagent) {
        result = { allowed: false, code: 'WORKSPACE_SUBAGENT_DISABLED', reason: 'allowSubagent is disabled' };
      } else {
        result = checkExecute(targetPath, ctx);
      }
    } else if (op === 'skill_promote') {
      result = checkSkillPromote(targetPath, ctx);
    } else if (LANE_OPS.has(op)) {
      result = checkLane(op, targetPath, ctx);
    } else {
      result = { allowed: false, code: 'WORKSPACE_POLICY_UNKNOWN_OP', reason: `Unsupported policy op: ${op}` };
    }
    return { ...result, profile, maxProfile: profileInfo.maxProfile };
  }

  function forLane(laneSpec = {}) {
    const laneRoot = laneSpec.root ? realpathNearestSync(laneSpec.root) : '';
    const network = laneSpec.network ?? 'none';
    return Object.freeze({
      id: laneSpec.id ?? '',
      root: laneRoot,
      network,
      profile,
      check(op, targetPath = '', ctx = {}) {
        const mapped = op.startsWith('lane_') || op === 'lane' ? op : `lane_${op}`;
        return check(mapped, targetPath, { ...ctx, lane: { ...laneSpec, root: laneRoot, network } });
      },
    });
  }

  const executeDecision = checkExecute('', {});
  const api = Object.freeze({
    profile,
    maxProfile: profileInfo.maxProfile,
    requestedProfile: profileInfo.requestedProfile,
    profileSource: profileInfo.source,
    rootCoversBotDir,
    capabilities: Object.freeze({
      read: perms.has('read'),
      write: perms.has('write'),
      edit: perms.has('write'),
      list: perms.has('read'),
      execute: executeDecision.allowed,
      subagent: Boolean(allowSubagent && executeDecision.allowed),
      skillPromote: Boolean(allowSkills && perms.has('read') && perms.has('write')),
      lane: Object.freeze({
        networkDefault: 'none',
        applyRequiresHumanApproval: true,
        sandboxRequired: profile === 'public',
      }),
    }),
    check,
    forLane,
  });
  return api;
}

export function assertPolicyAllowed(decision) {
  if (!decision?.allowed) {
    throw new Error(decision?.reason ? `${decision.code}: ${decision.reason}` : (decision?.code || 'WORKSPACE_PERMISSION_DENIED'));
  }
  return decision;
}
