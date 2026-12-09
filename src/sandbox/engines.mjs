import { execFile } from 'node:child_process';
import { constants, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { promisify } from 'node:util';
import { findExecutable } from '../runtime/subagent-adapters.mjs';
import { findSystemdRun } from '../runtime/linux-scope.mjs';

const execFileAsync = promisify(execFile);

export const SANDBOX_TIERS = Object.freeze({
  podman: 'A',
  docker: 'A',
  bwrap: 'B-Linux',
  'wsl-bwrap': 'B-Win',
  'weak-node-permission': 'C',
});

const DEFAULT_SANDBOX_IMAGE = 'node:24-alpine';
const CONTAINER_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

// Built-in rlimit ceilings for bwrap / wsl-bwrap so sandboxed workloads remain
// bounded even on hosts without systemd-run cgroups.
// NOTE: RLIMIT_AS is intentionally NOT imposed on Node.js 24 workloads because
// V8 reserves >4 GiB of virtual address space (CodeRange / pointer-compression
// cage / Wasm trap handler); capping RLIMIT_AS to 1-2 GiB causes immediate
// startup OOM crashes ("Failed to reserve virtual memory for CodeRange").
// Physical memory limits remain handled by systemd-run cgroups (MemoryMax=1G)
// when available on Linux, or Tier A container --memory=1g.
export const DEFAULT_BWRAP_RLIMITS = Object.freeze({
  coreBytes: 0,
  cpuSeconds: 300,
  fsizeBytes: 128 * 1024 * 1024,
  nofile: 1024,
  nproc: 128,
});

const RLIMIT_RANGES = Object.freeze({
  cpuSeconds: Object.freeze({ min: 1, max: 86_400 }),
  fsizeBytes: Object.freeze({ min: 1024, max: 10 * 1024 * 1024 * 1024 }),
  nofile: Object.freeze({ min: 16, max: 1_048_576 }),
  nproc: Object.freeze({ min: 1, max: 65_536 }),
});

// Pure static POSIX /bin/sh wrapper (all numeric limits passed via positional
// argv, zero string interpolation). Prefers `prlimit` when present inside the
// namespace/WSL2 distro and falls back to portable POSIX `ulimit` across dash,
// bash, and Alpine busybox ash.
const RLIMIT_SH_WRAPPER = [
  'cpu="$1"; fbytes="$2"; fblocks="$3"; nofile="$4"; nproc="$5"; shift 5',
  'if command -v prlimit >/dev/null 2>&1; then',
  '  clamp_p() {',
  '    flag="$1"; req="$2"',
  '    cur=$(prlimit -o HARD --noheadings "$flag" 2>/dev/null || true)',
  '    set -- $cur; cur="${1:-}"',
  '    case "$cur" in',
  '      ""|unlimited|*[!0-9]*) printf "%s" "$req" ;;',
  '      *) [ "$cur" -lt "$req" ] && printf "%s" "$cur" || printf "%s" "$req" ;;',
  '    esac',
  '  }',
  '  exec prlimit --core=0 "--cpu=$(clamp_p --cpu "$cpu")" "--fsize=$(clamp_p --fsize "$fbytes")" "--nofile=$(clamp_p --nofile "$nofile")" "--nproc=$(clamp_p --nproc "$nproc")" -- "$@"',
  'fi',
  'had_posix=0; [ "${POSIXLY_CORRECT+set}" = set ] && had_posix=1 && old_posix="$POSIXLY_CORRECT"',
  'POSIXLY_CORRECT=1',
  'clamp_u() {',
  '  flag="$1"; req="$2"',
  '  cur=$(ulimit -H "$flag" 2>/dev/null || true)',
  '  set -- $cur; cur="${1:-}"',
  '  case "$cur" in',
  '    ""|unlimited|*[!0-9]*) val="$req" ;;',
  '    *) [ "$cur" -lt "$req" ] && val="$cur" || val="$req" ;;',
  '  esac',
  '  ulimit "$flag" "$val" 2>/dev/null || ulimit -S "$flag" "$val"',
  '}',
  'ulimit -c 0 2>/dev/null || ulimit -S -c 0',
  'clamp_u -t "$cpu"',
  'clamp_u -f "$fblocks"',
  'clamp_u -n "$nofile"',
  'if (ulimit -u >/dev/null 2>&1); then clamp_u -u "$nproc"; else clamp_u -p "$nproc"; fi',
  'if [ "$had_posix" -eq 1 ]; then POSIXLY_CORRECT="$old_posix"; else unset POSIXLY_CORRECT; fi',
  'exec "$@"',
].join('\n');

const BWRAP_PROBE_ARGS = Object.freeze([
  '--ro-bind', '/', '/',
  '--dev', '/dev',
  '--proc', '/proc',
  '--unshare-all',
  '--die-with-parent',
  '--clearenv',
  '--setenv', 'PATH', '/usr/bin:/bin',
  '/bin/true',
]);

const FORBIDDEN_NODE_FLAGS = new Set([
  '--permission',
  '--experimental-permission',
  '--allow-child-process',
  '--allow-worker',
  '--allow-addons',
  '--allow-wasi',
  '--allow-fs-read',
  '--allow-fs-write',
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--env-file',
  '--env-file-if-exists',
  '--inspect',
  '--inspect-brk',
  '--inspect-port',
  '--inspect-wait',
  '--inspect-publish-uid',
  '--debug',
  '--debug-brk',
  '--debug-port',
  '--experimental-policy',
  '--policy-integrity',
  '--experimental-sea-config',
  '--heap-prof',
  '--cpu-prof',
  '--diagnostic-dir',
  '--redirect-warnings',
  '--watch',
  '--watch-path',
  '--run',
]);

const FORBIDDEN_NODE_PREFIXES = [
  '--allow-',
  '--inspect',
  '--debug',
  '--env-file',
  '--heap-prof',
  '--cpu-prof',
  '--watch',
  '--experimental-loader',
  '--experimental-policy',
  '--policy-integrity',
  '--redirect-warnings',
  '--diagnostic-dir',
];

async function defaultExecProbe(cmd, args, { env, timeoutMs = 5000, signal } = {}) {
  try {
    const { stdout = '', stderr = '' } = await execFileAsync(cmd, args, {
      env,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 256 * 1024,
      windowsHide: true,
      signal,
    });
    return { code: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (error) {
    return {
      code: Number.isInteger(error?.code) ? error.code : 1,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? error?.message ?? ''),
      error,
    };
  }
}

async function defaultReadText(filePath) {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

async function defaultGroups(execProbe) {
  const res = await execProbe('id', ['-Gn'], { timeoutMs: 2000 });
  if (res.code !== 0) return [];
  return res.stdout.trim().split(/\s+/).filter(Boolean);
}

function cleanHostProbeEnv(processEnv = process.env) {
  const out = {};
  for (const key of ['PATH', 'Path', 'HOME', 'USER', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'DOCKER_HOST', 'SystemRoot', 'WINDIR']) {
    if (processEnv[key] !== undefined) out[key] = processEnv[key];
  }
  return out;
}

export function buildMinimalSandboxEnv({
  laneDir = '/lane',
  homeDir = '/lane/home',
  pathValue = '/usr/local/bin:/usr/bin:/bin',
  platform = process.platform,
  processEnv = process.env,
  includeLaneRoot = true,
} = {}) {
  const env = {
    PATH: pathValue,
    HOME: homeDir,
    LANG: 'C.UTF-8',
    NODE_NO_WARNINGS: '1',
  };
  if (includeLaneRoot && laneDir) env.LANE_ROOT = laneDir;
  if (platform === 'win32') {
    const sysRoot = processEnv?.SystemRoot || processEnv?.SYSTEMROOT;
    if (sysRoot) env.SystemRoot = sysRoot;
  }
  return env;
}

export function toWslPath(inputPath) {
  if (typeof inputPath !== 'string' || !inputPath) return inputPath;
  if (inputPath.startsWith('/')) return inputPath;
  const normalized = win32.normalize(inputPath);
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(normalized);
  if (!match) return normalized.replaceAll('\\', '/');
  const drive = match[1].toLowerCase();
  const rest = match[2].replaceAll('\\', '/');
  return rest ? posix.join('/mnt', drive, rest) : posix.join('/mnt', drive);
}

const SENSITIVE_MOUNT_PREFIXES = ['/etc', '/proc', '/sys', '/dev', '/run', '/var/run', '/root', '/boot'];
const SENSITIVE_EXACT_MOUNTS = new Set(['/', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/home', '/Users']);
const SENSITIVE_MOUNT_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.docker', '.kube']);

function assertSafeMountPath(value, label, { isExtraRoBind = false } = {}) {
  if (!value && !isExtraRoBind) return;
  if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/.test(value)) {
    throw new Error(`WORKSPACE_SANDBOX_UNSAFE_MOUNT: unsafe ${label} mount "${value}"`);
  }
  const withoutDrive = value.replace(/^[A-Za-z]:(?=[\\/])/, '');
  if (withoutDrive.includes(':')) {
    throw new Error(`WORKSPACE_SANDBOX_UNSAFE_MOUNT: colon bind specification is not allowed in ${label} "${value}"`);
  }
  if (/(?:docker|podman|containerd|crio)\.sock/i.test(value) || /(?:^|[\\/])[^\\/]+\.sock(?:$|[\\/])/i.test(value)) {
    throw new Error(`WORKSPACE_SANDBOX_UNSAFE_MOUNT: unsafe socket ${label} mount "${value}"`);
  }
  if (/(?:^|[\\/])\.env(?:\.[^\\/]*)?$/i.test(value)) {
    throw new Error(`WORKSPACE_SANDBOX_UNSAFE_MOUNT: unsafe .env ${label} mount "${value}"`);
  }
  const norm = posix.normalize(value.replaceAll('\\', '/')).replace(/\/+$/, '') || '/';
  if (SENSITIVE_EXACT_MOUNTS.has(norm) || /^[A-Za-z]:\/?$/i.test(norm)) {
    throw new Error(`WORKSPACE_SANDBOX_UNSAFE_MOUNT: unsafe host root ${label} mount "${value}"`);
  }
  const segments = norm.split('/').filter(Boolean);
  if (segments.some(seg => SENSITIVE_MOUNT_SEGMENTS.has(seg.toLowerCase()))) {
    throw new Error(`WORKSPACE_SANDBOX_UNSAFE_MOUNT: unsafe credential ${label} mount "${value}"`);
  }
  if (SENSITIVE_MOUNT_PREFIXES.some(prefix => norm === prefix || norm.startsWith(`${prefix}/`))) {
    throw new Error(`WORKSPACE_SANDBOX_UNSAFE_MOUNT: unsafe system ${label} mount "${value}"`);
  }
  if (isExtraRoBind) {
    let st;
    try { st = lstatSync(value); } catch { st = null; }
    if (st) {
      if (st.isSymbolicLink()) {
        throw new Error(`WORKSPACE_SANDBOX_UNSAFE_MOUNT: symlink extraRoBind is not allowed "${value}"`);
      }
      let real;
      try { real = realpathSync(value); } catch { real = null; }
      if (real && real !== value) {
        assertSafeMountPath(real, `${label}(resolved)`, { isExtraRoBind: false });
      }
    }
  }
}

export function assertSafeNodeArgs(args = []) {
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.includes('\0')) {
      throw new TypeError('node args must be NUL-free strings');
    }
    const flag = arg.split('=')[0];
    if (
      (arg.startsWith('-r') && !arg.startsWith('--')) ||
      FORBIDDEN_NODE_FLAGS.has(flag) ||
      FORBIDDEN_NODE_PREFIXES.some(prefix => flag === prefix || flag.startsWith(`${prefix}-`) || flag.startsWith(`${prefix}=`))
    ) {
      throw new Error(`WORKSPACE_SANDBOX_UNSAFE_FLAG: disallowed node flag "${flag}" in weak-node-permission mode`);
    }
  }
}

function isPodmanRootless(stdout) {
  if (/rootless\s*:\s*true/i.test(stdout)) return true;
  if (/rootless\s*:\s*false/i.test(stdout)) return false;
  return undefined;
}

function isDockerRootless(stdout) {
  return /rootless/i.test(stdout) && (/Security Options:[\s\S]*rootless/i.test(stdout) || /Context:\s*rootless/i.test(stdout));
}

function bwrapRootBindings(nodePath, prlimitPath) {
  const binds = ['--ro-bind', '/usr', '/usr'];
  for (const dir of ['/bin', '/lib', '/lib64']) {
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink()) {
        binds.push('--symlink', `usr${dir}`, dir);
      } else {
        binds.push('--ro-bind', dir, dir);
      }
    } catch {
      // Optional multilib directory (e.g. /lib64) may be absent.
    }
  }
  binds.push('--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache');
  binds.push('--ro-bind-try', '/etc/alternatives', '/etc/alternatives');
  for (const exePath of [nodePath, prlimitPath]) {
    if (exePath && isAbsolute(exePath)) {
      const exeDir = dirname(resolve(exePath));
      if (!exeDir.startsWith('/usr/') && exeDir !== '/usr' && !exeDir.startsWith('/bin/') && exeDir !== '/bin') {
        assertSafeMountPath(exeDir, exePath === prlimitPath ? 'prlimitDir' : 'nodeDir');
        if (!binds.includes(exeDir)) binds.push('--ro-bind-try', exeDir, exeDir);
      }
    }
  }
  return binds;
}

export function resolveSandboxRlimits(spec = {}) {
  const nested = spec?.rlimits;
  if (nested !== undefined && (nested === null || typeof nested !== 'object' || Array.isArray(nested))) {
    throw new Error('WORKSPACE_SANDBOX_UNSAFE_LIMIT: rlimits must be a plain object');
  }
  const validateInt = (key, val, min, max) => {
    if (!Number.isSafeInteger(val) || val < min || val > max) {
      throw new Error(
        `WORKSPACE_SANDBOX_UNSAFE_LIMIT: invalid rlimit ${key} "${val}" (expected safe integer ${min}..${max})`,
      );
    }
    return val;
  };
  for (const container of [spec, nested]) {
    if (!container) continue;
    if (container.coreBytes !== undefined && container.coreBytes !== 0) {
      throw new Error(`WORKSPACE_SANDBOX_UNSAFE_LIMIT: invalid rlimit coreBytes "${container.coreBytes}" (must be 0)`);
    }
    for (const [key, { min, max }] of Object.entries(RLIMIT_RANGES)) {
      if (container[key] !== undefined) validateInt(key, container[key], min, max);
    }
  }
  return {
    coreBytes: 0,
    cpuSeconds: nested?.cpuSeconds ?? spec?.cpuSeconds ?? DEFAULT_BWRAP_RLIMITS.cpuSeconds,
    fsizeBytes: nested?.fsizeBytes ?? spec?.fsizeBytes ?? DEFAULT_BWRAP_RLIMITS.fsizeBytes,
    nofile: nested?.nofile ?? spec?.nofile ?? DEFAULT_BWRAP_RLIMITS.nofile,
    nproc: nested?.nproc ?? spec?.nproc ?? DEFAULT_BWRAP_RLIMITS.nproc,
  };
}

export function parseProcSelfLimits(rawText) {
  if (typeof rawText !== 'string' || !rawText) return {};
  const map = {
    'Max core file size': 'coreBytes',
    'Max cpu time': 'cpuSeconds',
    'Max file size': 'fsizeBytes',
    'Max open files': 'nofile',
    'Max processes': 'nproc',
  };
  const out = {};
  for (const line of rawText.split(/\r?\n/)) {
    for (const [label, key] of Object.entries(map)) {
      if (!line.startsWith(label)) continue;
      if (line.length > label.length && !/\s/.test(line[label.length])) continue;
      const parts = line.slice(label.length).trim().split(/\s+/);
      const hardRaw = parts[1];
      if (hardRaw && /^\d+$/.test(hardRaw)) {
        const hard = Number(hardRaw);
        if (Number.isSafeInteger(hard) && hard >= 0) out[key] = hard;
      }
      break;
    }
  }
  return out;
}

function readCurrentHostHardLimits() {
  if (process.platform !== 'linux') return {};
  try {
    return parseProcSelfLimits(readFileSync('/proc/self/limits', 'utf8'));
  } catch {
    return {};
  }
}

function clampRlimitsToHard(requested, hardLimits) {
  const effective = { ...requested };
  if (!hardLimits || typeof hardLimits !== 'object') return effective;
  for (const key of ['coreBytes', 'cpuSeconds', 'fsizeBytes', 'nofile', 'nproc']) {
    const hard = hardLimits[key];
    if (Number.isSafeInteger(hard) && hard >= 0 && hard < effective[key]) {
      effective[key] = hard;
    }
  }
  return effective;
}

function isDefaultExecutableSync(exePath) {
  try {
    const st = lstatSync(exePath);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function wrapCommandWithRlimit(innerCmd, { prlimitPath, rlimits }) {
  if (prlimitPath) {
    return {
      rlimitMethod: 'prlimit',
      argv: [
        prlimitPath,
        `--core=${rlimits.coreBytes}`,
        `--cpu=${rlimits.cpuSeconds}`,
        `--fsize=${rlimits.fsizeBytes}`,
        `--nofile=${rlimits.nofile}`,
        `--nproc=${rlimits.nproc}`,
        '--',
        ...innerCmd,
      ],
    };
  }
  const fsizeBlocks = Math.max(1, Math.floor(rlimits.fsizeBytes / 512));
  return {
    rlimitMethod: 'posix-sh-ulimit',
    argv: [
      '/bin/sh',
      '-c',
      RLIMIT_SH_WRAPPER,
      'cortico-rlimit',
      String(rlimits.cpuSeconds),
      String(rlimits.fsizeBytes),
      String(fsizeBlocks),
      String(rlimits.nofile),
      String(rlimits.nproc),
      ...innerCmd,
    ],
  };
}

async function resolveBwrapOverride(processEnv, { statFn, accessFn, signal } = {}) {
  const raw = processEnv?.CORTICO_WSE_BWRAP_PATH;
  if (raw === undefined || raw === '') return { set: false, valid: false, path: null };
  if (typeof raw !== 'string') {
    return { set: true, valid: false, reason: 'invalid CORTICO_WSE_BWRAP_PATH override: must be a string' };
  }
  if (/[\x00-\x1f\x7f\s]/.test(raw)) {
    return {
      set: true,
      valid: false,
      reason: `invalid CORTICO_WSE_BWRAP_PATH override (${JSON.stringify(raw)}): must not contain whitespace or control characters`,
    };
  }
  if (!posix.isAbsolute(raw)) {
    return {
      set: true,
      valid: false,
      reason: `invalid CORTICO_WSE_BWRAP_PATH override (${raw}): must be an absolute path`,
    };
  }
  signal?.throwIfAborted();
  let st;
  try {
    st = await statFn(raw);
  } catch (error) {
    const code = error?.code ? `${error.code}: ` : '';
    return {
      set: true,
      valid: false,
      reason: `invalid CORTICO_WSE_BWRAP_PATH override (${raw}): ${code}${error?.message || 'stat failed'}`,
    };
  }
  if (st.isDirectory()) {
    return {
      set: true,
      valid: false,
      reason: `invalid CORTICO_WSE_BWRAP_PATH override (${raw}): path is a directory, not an executable file`,
    };
  }
  if (!st.isFile()) {
    return {
      set: true,
      valid: false,
      reason: `invalid CORTICO_WSE_BWRAP_PATH override (${raw}): path is not a regular file`,
    };
  }
  if (typeof st.mode === 'number' && (st.mode & 0o111) === 0) {
    return {
      set: true,
      valid: false,
      reason: `invalid CORTICO_WSE_BWRAP_PATH override (${raw}): file is not executable (missing execute permission bits)`,
    };
  }
  try {
    await accessFn(raw, constants.X_OK);
  } catch (error) {
    const code = error?.code ? `${error.code}: ` : '';
    return {
      set: true,
      valid: false,
      reason: `invalid CORTICO_WSE_BWRAP_PATH override (${raw}): file is not executable (${code}${error?.message || 'permission denied'})`,
    };
  }
  return { set: true, valid: true, path: raw };
}

export async function detectSandboxEngines(options = {}) {
  const {
    platform = process.platform,
    processEnv = process.env,
    nodePath = process.execPath,
    execProbe = defaultExecProbe,
    findExec,
    readFileFn = defaultReadText,
    statFn = stat,
    accessFn = options.statFn ? async () => {} : access,
    groupsFn,
    systemdRun,
    probeTimeoutMs = 5000,
    signal,
  } = options;

  const probeEnv = cleanHostProbeEnv(processEnv);
  const resolveExec = findExec ?? (platform === process.platform
    ? (name, env, sig) => findExecutable(name, env, false, sig)
    : (options.execProbe ? async name => name : async () => null));

  const engines = {};

  // Tier A: rootless Podman (preferred) -> Docker
  const podmanPath = await resolveExec('podman', processEnv, signal);
  if (!podmanPath) {
    engines.podman = {
      engine: 'podman',
      tier: 'A',
      available: false,
      isolation: 'container',
      isTrueSandbox: true,
      reason: 'podman binary not found in PATH',
      remediation: 'Install rootless Podman (e.g. `sudo apt install podman`) for Tier A container isolation.',
    };
  } else {
    const res = await execProbe(podmanPath, ['info'], { env: probeEnv, timeoutMs: probeTimeoutMs, signal });
    if (res.code === 0) {
      engines.podman = {
        engine: 'podman',
        tier: 'A',
        available: true,
        executable: podmanPath,
        rootless: isPodmanRootless(res.stdout) ?? true,
        isolation: 'container',
        isTrueSandbox: true,
        networkModes: ['none'],
      };
    } else {
      const detail = (res.stderr || res.stdout || 'podman info failed').trim();
      engines.podman = {
        engine: 'podman',
        tier: 'A',
        available: false,
        executable: podmanPath,
        isolation: 'container',
        isTrueSandbox: true,
        reason: `podman daemon/runtime probe failed: ${detail}`,
        remediation: 'Ensure rootless Podman user session and subuid/subgid mappings are configured (`podman info`).',
      };
    }
  }

  const dockerName = platform === 'win32' ? 'docker.exe' : 'docker';
  const dockerPath = await resolveExec(dockerName, processEnv, signal);
  const groups = platform === 'linux'
    ? await (groupsFn ? groupsFn() : defaultGroups(execProbe))
    : [];
  const inDockerGroup = groups.includes('docker');

  if (!dockerPath) {
    engines.docker = {
      engine: 'docker',
      tier: 'A',
      available: false,
      isolation: 'container',
      isTrueSandbox: true,
      dockerGroupEquivalentToRoot: inDockerGroup,
      reason: `${dockerName} binary not found in PATH`,
      remediation: 'Install rootless Podman or Docker for Tier A container isolation.',
    };
  } else {
    const res = await execProbe(dockerPath, ['info'], { env: probeEnv, timeoutMs: probeTimeoutMs, signal });
    const rootless = res.code === 0 ? isDockerRootless(res.stdout) : false;
    const dockerGroupEquivalentToRoot = Boolean(inDockerGroup && !rootless);
    if (res.code === 0) {
      engines.docker = {
        engine: 'docker',
        tier: 'A',
        available: true,
        executable: dockerPath,
        rootless,
        dockerGroupEquivalentToRoot,
        isolation: 'container',
        isTrueSandbox: true,
        networkModes: ['none'],
        ...(dockerGroupEquivalentToRoot && {
          securityNote: 'User belongs to the docker group (equivalent to host root access); prefer rootless Podman or rootless Docker.',
        }),
      };
    } else {
      const detail = (res.stderr || res.stdout || 'docker info failed').trim();
      const sockDenied = /permission denied.*docker\.sock|connect: permission denied/i.test(detail);
      engines.docker = {
        engine: 'docker',
        tier: 'A',
        available: false,
        executable: dockerPath,
        dockerGroupEquivalentToRoot,
        isolation: 'container',
        isTrueSandbox: true,
        reason: `docker daemon unreachable: ${detail}`,
        remediation: sockDenied
          ? 'Docker socket permission denied. Prefer rootless Podman or rootless Docker (note: adding user to the `docker` group is equivalent to granting host root).'
          : 'Start the Docker daemon (or prefer rootless Podman) and verify `docker info` succeeds.',
      };
    }
  }

  // Tier B-Linux: bubblewrap (bwrap) with real smoke probe
  if (platform === 'linux') {
    const apparmorRaw = await readFileFn('/proc/sys/kernel/apparmor_restrict_unprivileged_userns');
    const apparmorRestricted = apparmorRaw?.trim() === '1';
    const bwrapOverride = await resolveBwrapOverride(processEnv, { statFn, accessFn, signal });
    if (bwrapOverride.set && !bwrapOverride.valid) {
      engines.bwrap = {
        engine: 'bwrap',
        tier: 'B-Linux',
        available: false,
        isolation: 'namespace',
        isTrueSandbox: true,
        apparmorRestricted,
        reason: bwrapOverride.reason,
        remediation: 'Set CORTICO_WSE_BWRAP_PATH to an existing executable bwrap binary, or unset it to use PATH `bwrap`.',
      };
    } else {
      const bwrapPath = bwrapOverride.set
        ? bwrapOverride.path
        : await resolveExec('bwrap', processEnv, signal);
      if (!bwrapPath) {
        engines.bwrap = {
          engine: 'bwrap',
          tier: 'B-Linux',
          available: false,
          isolation: 'namespace',
          isTrueSandbox: true,
          apparmorRestricted,
          reason: 'bwrap (bubblewrap) binary not found in PATH',
          remediation: 'Install bubblewrap (`sudo apt install bubblewrap`) for Tier B-Linux namespace isolation.',
        };
      } else {
        const res = await execProbe(bwrapPath, [...BWRAP_PROBE_ARGS], {
          env: probeEnv,
          timeoutMs: probeTimeoutMs,
          signal,
        });
        if (res.code === 0) {
          const systemdInfo = systemdRun === undefined ? await findSystemdRun() : (systemdRun || {});
          const prlimitPath = await resolveExec('prlimit', processEnv, signal);
          engines.bwrap = {
            engine: 'bwrap',
            tier: 'B-Linux',
            available: true,
            executable: bwrapPath,
            prlimitPath: prlimitPath || null,
            isolation: 'namespace',
            isTrueSandbox: true,
            apparmorRestricted: false,
            networkModes: ['none'],
            ...(systemdInfo?.systemdRunPath ? { systemdRun: systemdInfo } : {}),
          };
        } else {
          const detail = (res.stderr || res.stdout || 'bwrap smoke probe failed').trim();
          const usernsBlocked = apparmorRestricted || /RTM_NEWADDR|Operation not permitted|uid map|Permission denied|userns/i.test(detail);
          engines.bwrap = {
            engine: 'bwrap',
            tier: 'B-Linux',
            available: false,
            executable: bwrapPath,
            isolation: 'namespace',
            isTrueSandbox: true,
            apparmorRestricted: usernsBlocked,
            reason: usernsBlocked
              ? `bwrap blocked by unprivileged userns/AppArmor restriction (apparmor_restrict_unprivileged_userns=${apparmorRaw?.trim() ?? 'unknown'}): ${detail}`
              : `bwrap smoke probe failed: ${detail}`,
            remediation: usernsBlocked
              ? `Configure a targeted AppArmor profile allowing userns for ${bwrapPath} on Ubuntu 23.10+, or install rootless Podman.`
              : `Verify \`${bwrapPath} --ro-bind / / --dev /dev --proc /proc --unshare-all /bin/true\` succeeds for this user.`,
          };
        }
      }
    }
  } else {
    engines.bwrap = {
      engine: 'bwrap',
      tier: 'B-Linux',
      available: false,
      isolation: 'namespace',
      isTrueSandbox: true,
      reason: `bwrap is only available on linux hosts (current platform: ${platform})`,
      remediation: platform === 'win32' ? 'On Windows, use WSL2 + bwrap (`wsl-bwrap`) or rootless Podman/Docker.' : 'Run on Linux.',
    };
  }

  // Tier B-Win: WSL2 + bwrap
  if (platform === 'win32') {
    const wslPath = await resolveExec('wsl.exe', processEnv, signal);
    if (!wslPath) {
      engines['wsl-bwrap'] = {
        engine: 'wsl-bwrap',
        tier: 'B-Win',
        available: false,
        isolation: 'namespace',
        isTrueSandbox: true,
        reason: 'wsl.exe not found on Windows host',
        remediation: 'Install WSL2 (`wsl --install`) and bubblewrap inside WSL (`sudo apt install bubblewrap`). Native AppContainer is planned for a future release.',
      };
    } else {
      const wslProbeArgs = ['--exec', 'bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-all', '/bin/sh', '-c', 'command -v node >/dev/null 2>&1'];
      const res = await execProbe(wslPath, wslProbeArgs, {
        env: probeEnv,
        timeoutMs: probeTimeoutMs,
        signal,
      });
      if (res.code === 0) {
        engines['wsl-bwrap'] = {
          engine: 'wsl-bwrap',
          tier: 'B-Win',
          available: true,
          executable: wslPath,
          isolation: 'namespace',
          isTrueSandbox: true,
          networkModes: ['none'],
          note: 'Native AppContainer isolation is deferred to a future release; using WSL2 + bwrap.',
        };
      } else {
        const detail = (res.stderr || res.stdout || 'wsl bwrap + node probe failed').trim();
        engines['wsl-bwrap'] = {
          engine: 'wsl-bwrap',
          tier: 'B-Win',
          available: false,
          executable: wslPath,
          isolation: 'namespace',
          isTrueSandbox: true,
          reason: `WSL2 bwrap/node probe failed: ${detail}`,
          remediation: 'Ensure a default WSL2 Linux distro is installed with both bubblewrap and Node.js (`sudo apt install bubblewrap nodejs`). Native AppContainer is deferred to a future release.',
        };
      }
    }
  } else {
    engines['wsl-bwrap'] = {
      engine: 'wsl-bwrap',
      tier: 'B-Win',
      available: false,
      isolation: 'namespace',
      isTrueSandbox: true,
      reason: `wsl-bwrap is only applicable on win32 hosts (current platform: ${platform})`,
      remediation: 'Use podman, docker, or bwrap on Linux.',
    };
  }

  // Tier C: honest weak fallback (Node --permission without child_process)
  engines['weak-node-permission'] = {
    engine: 'weak-node-permission',
    tier: 'C',
    available: true,
    executable: nodePath,
    isolation: 'weak',
    isTrueSandbox: false,
    childProcessAllowed: false,
    networkModes: ['host-not-blocked'],
    reason: 'Weak fallback only: Node.js --permission restricts FS paths and disables child_process, but does not isolate network or protect against malicious native code.',
    remediation: platform === 'win32'
      ? 'Install WSL2 + bwrap or Podman/Docker Desktop for true OS sandboxing.'
      : 'Install rootless Podman or fix bwrap userns/AppArmor permissions for true OS sandboxing.',
  };

  const priority = ['podman', 'docker', 'bwrap', 'wsl-bwrap', 'weak-node-permission'];
  const ordered = priority.map(name => engines[name]);
  const recommended = ordered.find(item => item.available) ?? engines['weak-node-permission'];
  const strongAvailable = ordered.some(item => item.available && item.isTrueSandbox);
  const diagnostics = ordered
    .filter(item => !item.available && (platform === 'win32' ? item.tier !== 'B-Linux' : item.tier !== 'B-Win'))
    .map(item => `${item.engine} (Tier ${item.tier}): ${item.reason} -> ${item.remediation}`);

  return {
    platform,
    engines,
    ordered,
    recommended,
    strongAvailable,
    diagnostics,
    nativeAppContainer: {
      available: false,
      plannedVersion: 'future',
      note: 'Native Windows AppContainer + Job Object isolation is deferred to a future release; use WSL2 + bwrap or Podman/Docker on win32.',
    },
  };
}

export function selectSandboxEngine(probeResult, {
  preferredEngine = 'auto',
  allowWeakSandbox = false,
  allowWeakFallback = false,
  profile = 'public',
} = {}) {
  const allowWeak = allowWeakSandbox === true || allowWeakFallback === true;
  const diagText = probeResult.diagnostics?.length ? ` Diagnostics: ${probeResult.diagnostics.join(' | ')}` : '';
  const requested = preferredEngine === 'weak' ? 'weak-node-permission' : (preferredEngine || 'auto');

  if (requested !== 'auto') {
    const candidate = probeResult.engines?.[requested];
    if (!candidate) {
      throw new Error(`WORKSPACE_SANDBOX_UNAVAILABLE: unknown sandbox engine "${preferredEngine}".`);
    }
    if (!candidate.available) {
      throw new Error(`WORKSPACE_SANDBOX_UNAVAILABLE: ${candidate.engine} is unavailable (${candidate.reason}). ${candidate.remediation}`);
    }
    if (!candidate.isTrueSandbox && !allowWeak) {
      throw new Error(
        `WORKSPACE_SANDBOX_UNAVAILABLE: ${candidate.engine} provides weak isolation only (profile=${profile}); set allowWeakSandbox/allowWeakFallback=true to explicitly opt in.${diagText}`,
      );
    }
    return candidate;
  }

  const strong = probeResult.ordered.find(item => item.available && item.isTrueSandbox);
  if (strong) return strong;
  if (allowWeak) return probeResult.engines['weak-node-permission'];

  throw new Error(
    `WORKSPACE_SANDBOX_UNAVAILABLE: no OS sandbox engine (podman/docker/bwrap${probeResult.platform === 'win32' ? '/wsl-bwrap' : ''}) is available (profile=${profile}); refusing unsandboxed or weak execution without explicit allowWeakSandbox/allowWeakFallback opt-in.${diagText}`,
  );
}

export function buildSandboxSpawnSpec(engineOrName, spec = {}) {
  const engine = typeof engineOrName === 'string'
    ? { engine: engineOrName === 'weak' ? 'weak-node-permission' : engineOrName, tier: SANDBOX_TIERS[engineOrName === 'weak' ? 'weak-node-permission' : engineOrName] }
    : engineOrName;
  if (!engine?.engine) throw new TypeError('engine is required');

  const {
    laneDir,
    homeDir,
    runnerPath,
    command,
    args = [],
    image = process.env.CORTICO_WSE_SANDBOX_IMAGE || DEFAULT_SANDBOX_IMAGE,
    pullPolicy = process.env.CORTICO_WSE_SANDBOX_PULL_POLICY || '',
    memory = '1g',
    pidsLimit = 128,
    tmpfsSize = '128m',
    network = 'none',
    nodePath = process.execPath,
    platform = process.platform,
    useSystemdScope = false,
    laneLabel,
    extraRoBinds = [],
    processEnv = process.env,
  } = spec;

  if (typeof laneDir !== 'string' || !laneDir) throw new TypeError('laneDir is required');
  if (network !== 'none') {
    throw new Error(`WORKSPACE_LANE_NETWORK_DENIED: sandbox network "${network}" is not permitted in v2.5.0 (only "none")`);
  }
  if (typeof image !== 'string' || !image || image.startsWith('-') || !/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/.test(image)) {
    throw new Error(`WORKSPACE_SANDBOX_UNSAFE_MOUNT: invalid sandbox image "${image}"`);
  }
  if (pullPolicy && !['never', 'missing'].includes(pullPolicy)) {
    throw new Error(`WORKSPACE_SANDBOX_UNSAFE_MOUNT: invalid pullPolicy "${pullPolicy}" (expected never or missing)`);
  }
  if (typeof tmpfsSize !== 'string' || !/^[1-9]\d*[kmgKMG]?$/.test(tmpfsSize)) {
    throw new Error(`WORKSPACE_SANDBOX_UNSAFE_MOUNT: invalid tmpfsSize "${tmpfsSize}"`);
  }
  if (typeof memory !== 'string' || !/^[1-9]\d*[kmgbKMGB]?$/.test(memory)) {
    throw new Error(`WORKSPACE_SANDBOX_UNSAFE_MOUNT: invalid memory limit "${memory}"`);
  }
  if (!Number.isInteger(pidsLimit) || pidsLimit < 1 || pidsLimit > 65536) {
    throw new Error(`WORKSPACE_SANDBOX_UNSAFE_MOUNT: invalid pidsLimit "${pidsLimit}"`);
  }
  if (laneLabel !== undefined && (typeof laneLabel !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(laneLabel))) {
    throw new Error(`WORKSPACE_SANDBOX_UNSAFE_MOUNT: invalid laneLabel "${laneLabel}"`);
  }

  assertSafeMountPath(laneDir, 'laneDir');
  assertSafeMountPath(homeDir, 'homeDir');
  assertSafeMountPath(runnerPath, 'runnerPath');
  for (const bind of extraRoBinds) assertSafeMountPath(bind, 'extraRoBind', { isExtraRoBind: true });
  const requestedRlimits = resolveSandboxRlimits(spec);

  const runnerInSandbox = '/opt/cortico/lane-runner.mjs';

  if (engine.engine === 'podman' || engine.engine === 'docker') {
    const executable = engine.executable || engine.engine;
    const containerHome = homeDir ? '/lane-home' : '/lane/home';
    const innerCmd = runnerPath
      ? ['node', runnerInSandbox, '--root', '/lane']
      : [command || 'node', ...args];
    const spawnArgs = [
      'run', '--rm', '-i',
      ...(pullPolicy ? [`--pull=${pullPolicy}`] : []),
      '--network', 'none',
      '--read-only',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--pids-limit', String(pidsLimit),
      '--memory', String(memory),
      '--tmpfs', `/tmp:rw,noexec,nosuid,size=${tmpfsSize}`,
      '-v', `${laneDir}:/lane:rw`,
      ...(homeDir ? ['-v', `${homeDir}:/lane-home:rw`] : []),
      ...(runnerPath ? ['-v', `${runnerPath}:${runnerInSandbox}:ro`] : []),
      ...extraRoBinds.flatMap(p => ['-v', `${p}:${p}:ro`]),
      '-e', `PATH=${CONTAINER_PATH}`,
      '-e', `HOME=${containerHome}`,
      '-e', 'LANG=C.UTF-8',
      '-e', 'NODE_NO_WARNINGS=1',
      '-e', 'LANE_ROOT=/lane',
      ...(laneLabel ? ['--label', `cortico.lane=${laneLabel}`, '--name', `cortico-lane-${laneLabel}`] : []),
      '-w', '/lane',
      image,
      ...innerCmd,
    ];
    return {
      engine: engine.engine,
      tier: 'A',
      isolation: 'container',
      isTrueSandbox: true,
      network: 'none',
      ...(laneLabel && { containerName: `cortico-lane-${laneLabel}` }),
      ...(engine.dockerGroupEquivalentToRoot !== undefined && {
        dockerGroupEquivalentToRoot: engine.dockerGroupEquivalentToRoot,
      }),
      command: executable,
      args: spawnArgs,
      env: cleanHostProbeEnv(processEnv),
      cwd: laneDir,
    };
  }

  if (engine.engine === 'bwrap') {
    const bwrapExe = engine.executable || 'bwrap';
    const bwrapHome = homeDir ? '/lane-home' : '/lane/home';
    const extraPath = nodePath && isAbsolute(nodePath) ? `${dirname(resolve(nodePath))}:` : '';
    const innerCmd = runnerPath
      ? [nodePath, runnerInSandbox, '--root', '/lane']
      : [command || nodePath, ...args];
    let effectivePrlimitPath = null;
    if (spec.prlimitPath !== undefined) {
      if (spec.prlimitPath !== null) {
        if (typeof spec.prlimitPath !== 'string' || !posix.isAbsolute(spec.prlimitPath) || /[\x00-\x1f\x7f\s]/.test(spec.prlimitPath)) {
          throw new Error(`WORKSPACE_SANDBOX_UNSAFE_LIMIT: invalid prlimitPath "${spec.prlimitPath}"`);
        }
        try {
          assertSafeMountPath(spec.prlimitPath, 'prlimitPath');
          const pDir = dirname(resolve(spec.prlimitPath));
          if (!pDir.startsWith('/usr/') && pDir !== '/usr' && !pDir.startsWith('/bin/') && pDir !== '/bin') {
            assertSafeMountPath(pDir, 'prlimitDir');
          }
        } catch (err) {
          throw new Error(`WORKSPACE_SANDBOX_UNSAFE_LIMIT: unsafe prlimitPath "${spec.prlimitPath}"`, { cause: err });
        }
        effectivePrlimitPath = spec.prlimitPath;
      }
    } else if (engine.prlimitPath !== undefined) {
      effectivePrlimitPath = engine.prlimitPath || null;
    } else if (platform === 'linux' && process.platform === 'linux') {
      effectivePrlimitPath = isDefaultExecutableSync('/usr/bin/prlimit') ? '/usr/bin/prlimit' : null;
    }
    const hostHardLimits = spec.hostHardLimits ?? (platform === 'linux' ? readCurrentHostHardLimits() : {});
    const effectiveRlimits = clampRlimitsToHard(requestedRlimits, hostHardLimits);
    const rlimitWrap = wrapCommandWithRlimit(innerCmd, {
      prlimitPath: effectivePrlimitPath,
      rlimits: effectiveRlimits,
    });
    const bwrapArgs = [
      '--unshare-all',
      '--die-with-parent',
      '--clearenv',
      '--setenv', 'PATH', `${extraPath}/usr/local/bin:/usr/bin:/bin`,
      '--setenv', 'HOME', bwrapHome,
      '--setenv', 'LANG', 'C.UTF-8',
      '--setenv', 'NODE_NO_WARNINGS', '1',
      '--setenv', 'LANE_ROOT', '/lane',
      ...bwrapRootBindings(nodePath, effectivePrlimitPath),
      '--dev', '/dev',
      '--proc', '/proc',
      '--tmpfs', '/tmp',
      ...(runnerPath ? ['--ro-bind', runnerPath, runnerInSandbox] : []),
      ...extraRoBinds.flatMap(p => ['--ro-bind', p, p]),
      '--bind', laneDir, '/lane',
      ...(homeDir ? ['--bind', homeDir, '/lane-home'] : []),
      '--chdir', '/lane',
      '--',
      ...rlimitWrap.argv,
    ];
    const scopePath = useSystemdScope ? engine.systemdRun?.systemdRunPath : '';
    const finalCmd = scopePath || bwrapExe;
    const finalArgs = scopePath
      ? [
          '--user', '--scope', '--quiet',
          ...(laneLabel ? [`--unit=cortico-lane-${laneLabel}`] : []),
          '-p', 'MemoryMax=1G',
          '-p', 'TasksMax=128',
          '--', bwrapExe, ...bwrapArgs,
        ]
      : bwrapArgs;
    return {
      engine: 'bwrap',
      tier: 'B-Linux',
      isolation: 'namespace',
      isTrueSandbox: true,
      network: 'none',
      rlimitApplied: true,
      rlimitMethod: rlimitWrap.rlimitMethod,
      rlimits: effectiveRlimits,
      command: finalCmd,
      args: finalArgs,
      env: cleanHostProbeEnv(processEnv),
      cwd: laneDir,
    };
  }

  if (engine.engine === 'wsl-bwrap') {
    const wslExe = engine.executable || 'wsl.exe';
    const wslLane = toWslPath(laneDir);
    const wslHome = homeDir ? toWslPath(homeDir) : '';
    const wslRunner = runnerPath ? toWslPath(runnerPath) : '';
    const convertWslArg = arg => (/^[A-Za-z]:[\\/]/.test(String(arg ?? '')) ? toWslPath(arg) : arg);
    const wslCommand = !command || /(?:^|[\\/])node(?:\.exe)?$/i.test(command) ? 'node' : convertWslArg(command);
    const innerCmd = runnerPath
      ? ['node', runnerInSandbox, '--root', '/lane']
      : [wslCommand, ...args.map(convertWslArg)];
    const rlimitWrap = wrapCommandWithRlimit(innerCmd, {
      prlimitPath: null,
      rlimits: requestedRlimits,
    });
    const wslBwrapArgs = [
      '--exec', 'bwrap',
      '--unshare-all',
      '--die-with-parent',
      '--clearenv',
      '--setenv', 'PATH', '/usr/local/bin:/usr/bin:/bin',
      '--setenv', 'HOME', wslHome ? '/lane-home' : '/lane/home',
      '--setenv', 'LANG', 'C.UTF-8',
      '--setenv', 'NODE_NO_WARNINGS', '1',
      '--setenv', 'LANE_ROOT', '/lane',
      '--ro-bind', '/usr', '/usr',
      '--ro-bind-try', '/bin', '/bin',
      '--ro-bind-try', '/lib', '/lib',
      '--ro-bind-try', '/lib64', '/lib64',
      '--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache',
      '--dev', '/dev',
      '--proc', '/proc',
      '--tmpfs', '/tmp',
      ...(wslRunner ? ['--ro-bind', wslRunner, runnerInSandbox] : []),
      ...extraRoBinds.flatMap(p => ['--ro-bind', toWslPath(p), toWslPath(p)]),
      '--bind', wslLane, '/lane',
      ...(wslHome ? ['--bind', wslHome, '/lane-home'] : []),
      '--chdir', '/lane',
      '--',
      ...rlimitWrap.argv,
    ];
    return {
      engine: 'wsl-bwrap',
      tier: 'B-Win',
      isolation: 'namespace',
      isTrueSandbox: true,
      network: 'none',
      rlimitApplied: true,
      rlimitMethod: rlimitWrap.rlimitMethod,
      rlimits: requestedRlimits,
      command: wslExe,
      args: wslBwrapArgs,
      env: cleanHostProbeEnv(processEnv),
      cwd: laneDir,
    };
  }

  if (engine.engine === 'weak-node-permission') {
    const exe = engine.executable || nodePath;
    if (!runnerPath && command && command !== nodePath && !/(?:^|[\\/])node(?:\.exe)?$/i.test(command)) {
      throw new Error(
        `WORKSPACE_SANDBOX_RUN_RESTRICTED: weak-node-permission only permits Node.js scripts without child_process (got "${command}").`,
      );
    }
    if (!runnerPath) assertSafeNodeArgs(args);

    const fsRead = [laneDir, ...(homeDir ? [homeDir] : []), ...extraRoBinds];
    const fsWrite = [laneDir, ...(homeDir ? [homeDir] : [])];
    const spawnArgs = [
      '--permission',
      ...fsRead.map(p => `--allow-fs-read=${p}`),
      ...fsWrite.map(p => `--allow-fs-write=${p}`),
      ...(runnerPath ? [runnerPath, '--root', laneDir, '--mode', 'weak'] : args),
    ];
    const cleanEnv = buildMinimalSandboxEnv({
      laneDir,
      homeDir: homeDir || join(laneDir, 'home'),
      pathValue: dirname(resolve(exe)),
      platform,
      processEnv,
    });
    return {
      engine: 'weak-node-permission',
      tier: 'C',
      isolation: 'weak',
      isTrueSandbox: false,
      childProcessAllowed: false,
      network: 'host-not-blocked',
      command: exe,
      args: spawnArgs,
      env: cleanEnv,
      cwd: laneDir,
    };
  }

  throw new Error(`WORKSPACE_SANDBOX_UNAVAILABLE: unsupported engine "${engine.engine}"`);
}
