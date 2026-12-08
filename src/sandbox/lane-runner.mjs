#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, readFileSync, realpathSync } from 'node:fs';
import { lstat, mkdir, open, readdir, readlink, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;
const READ_FLAGS = constants.O_RDONLY | NOFOLLOW | NONBLOCK;
const WRITE_INSPECT_FLAGS = constants.O_WRONLY | NOFOLLOW | NONBLOCK;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_EDIT_BYTES = 8 * 1024 * 1024;
const ALLOWED_ENV = new Set(['PATH', 'HOME', 'LANG', 'LC_ALL', 'NODE_NO_WARNINGS', 'LANE_ROOT', 'HOSTNAME', 'TERM', 'TZ', 'SYSTEMROOT', 'WINDIR']);
const SECRET_KEY_RE = /(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|PRIVATE|COOKIE|BEARER|DATABASE_URL|CORTICO_|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|(?:^|_)PAT(?:_|$))/i;
const SECRET_VAL_RE = /(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\bsk-[A-Za-z0-9_-]{8,}|\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{8,}|\bgithub_pat_[A-Za-z0-9_]{8,}|\bxox[baprs]-[A-Za-z0-9-]{8,}|\b(?:AKIA|ASIA)[0-9A-Z]{12,}|\bAIza[0-9A-Za-z_-]{16,}|\beyJ[A-Za-z0-9_-]{8,}\.eyJ|\bBearer\s+[A-Za-z0-9._~+/=-]{8,})/i;
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\s*(?:\.|$))/i;

const isInside = (root, target) => {
  const rel = relative(root, target);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
};
const hasGitSegment = p => String(p).split(/[\\/]+/).some(s => s.toLowerCase() === '.git');
const makeErr = (code, msg) => Object.assign(new Error(`${code}: ${msg}`), { code });

function winPathInvalid(p) {
  if (process.platform !== 'win32') return false;
  if (/^[A-Za-z]:(?![\\/])/.test(p)) return true;
  if (/^[\\/]{2}[.?](?:[\\/]|$)/.test(p)) return true;
  const parsed = win32.parse(p);
  if (/^[A-Za-z]:$/.test(parsed.root) || parsed.root.startsWith('\\\\.\\')) return true;
  return p.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean)
    .some(s => s.includes(':') || /[. ]$/.test(s) || WIN_RESERVED_RE.test(s));
}

export function scrubAndVerifyEnv(envObj = process.env) {
  for (const [key, val] of Object.entries(envObj)) {
    if (val === undefined) continue;
    if (SECRET_KEY_RE.test(key) || SECRET_VAL_RE.test(String(val))) {
      throw makeErr('WORKSPACE_SANDBOX_CREDENTIAL_LEAK', `forbidden credential environment entry (${key})`);
    }
  }
  for (const key of Object.keys(envObj)) {
    if (!ALLOWED_ENV.has(key.toUpperCase()) && !ALLOWED_ENV.has(key)) delete envObj[key];
  }
}

async function canonicalNearest(target, seen = new Set()) {
  try { return await realpath(target); } catch (err) {
    if (err?.code === 'ERR_ACCESS_DENIED') {
      throw makeErr('WORKSPACE_PATH_OUTSIDE', 'path escapes permitted sandbox root');
    }
    if (err?.code === 'ENOENT') {
      let link = null;
      try {
        link = await lstat(target);
      } catch (lstatErr) {
        if (lstatErr?.code === 'ERR_ACCESS_DENIED') {
          throw makeErr('WORKSPACE_PATH_OUTSIDE', 'path escapes permitted sandbox root');
        }
      }
      if (link?.isSymbolicLink() && !seen.has(target) && seen.size < 32) {
        seen.add(target);
        const linkTarget = await readlink(target).catch(readErr => {
          if (readErr?.code === 'ERR_ACCESS_DENIED') {
            throw makeErr('WORKSPACE_PATH_OUTSIDE', 'path escapes permitted sandbox root');
          }
          throw readErr;
        });
        return canonicalNearest(resolve(dirname(target), linkTarget), seen);
      }
    } else if (err?.code !== 'ENOTDIR') throw err;
    const parent = dirname(target);
    return parent === target ? target : join(await canonicalNearest(parent, seen), basename(target));
  }
}

function createBoundedOutput(maxBytes) {
  const chunks = [];
  let kept = 0, total = 0;
  return {
    push(buf) {
      const data = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf));
      total += data.length;
      if (kept < maxBytes) {
        const slice = data.subarray(0, maxBytes - kept);
        chunks.push(slice);
        kept += slice.length;
      }
    },
    finish: () => ({ text: Buffer.concat(chunks).toString('utf8'), bytes: total, truncated: total > kept }),
  };
}

function applyEdits(original, edits) {
  let text = original;
  for (const { oldString, newString } of edits) {
    if (typeof oldString !== 'string' || !oldString || typeof newString !== 'string') {
      throw makeErr('WORKSPACE_INVALID_EDIT', 'each edit needs non-empty oldString and string newString');
    }
    let idx = text.indexOf(oldString), matched = oldString, rep = newString;
    if (idx === -1 && text.includes('\r\n') && !oldString.includes('\r\n')) {
      const crlf = oldString.replaceAll('\n', '\r\n');
      idx = text.indexOf(crlf);
      if (idx !== -1) { matched = crlf; rep = newString.replace(/(?<!\r)\n/g, '\r\n'); }
    }
    if (idx === -1) throw makeErr('WORKSPACE_EDIT_NOT_FOUND', 'oldString not found');
    if (text.indexOf(matched, idx + matched.length) !== -1) throw makeErr('WORKSPACE_EDIT_AMBIGUOUS', 'oldString matched multiple times');
    text = text.slice(0, idx) + rep + text.slice(idx + matched.length);
  }
  return text;
}

export function createLaneRunner({ laneRoot, mode = 'sandbox' } = {}) {
  const realRoot = realpathSync(resolve(laneRoot));
  const childAllowed = mode !== 'weak' && (!process.permission || process.permission.has('child'));
  const activeChildren = new Set();

  async function resolveSafePath(rawPath, { allowRoot = false } = {}) {
    if (typeof rawPath !== 'string' || rawPath.includes('\0')) throw makeErr('WORKSPACE_INVALID_PATH', 'invalid path');
    const trimmed = rawPath.trim();
    if (!trimmed && !allowRoot) throw makeErr('WORKSPACE_INVALID_PATH', 'path is required');
    if (winPathInvalid(trimmed) || hasGitSegment(trimmed || '.')) {
      throw makeErr('WORKSPACE_PATH_OUTSIDE', 'disallowed or .git path inside lane-runner');
    }
    const candidate = trimmed ? (isAbsolute(trimmed) ? resolve(trimmed) : resolve(realRoot, trimmed)) : realRoot;
    if (!isInside(realRoot, candidate)) throw makeErr('WORKSPACE_PATH_OUTSIDE', `path "${rawPath}" outside LANE_ROOT`);
    const relCandidate = relative(realRoot, candidate);
    if (!allowRoot && relCandidate === '') throw makeErr('WORKSPACE_INVALID_PATH', 'cannot target root directly');
    if (relCandidate) {
      let cur = realRoot;
      for (const seg of relCandidate.split(sep).filter(Boolean)) {
        cur = join(cur, seg);
        let st;
        try {
          st = await lstat(cur);
        } catch (err) {
          if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') break;
          if (err?.code === 'ERR_ACCESS_DENIED') throw makeErr('WORKSPACE_PATH_OUTSIDE', 'access denied inside LANE_ROOT');
          throw err;
        }
        if (st.isSymbolicLink()) {
          throw makeErr('WORKSPACE_PATH_OUTSIDE', `symbolic link "${rawPath}" rejected inside LANE_ROOT`);
        }
      }
    }
    const real = await canonicalNearest(candidate);
    if (winPathInvalid(real) || !isInside(realRoot, real) || hasGitSegment(relative(realRoot, real))) {
      throw makeErr('WORKSPACE_PATH_OUTSIDE', `resolved path "${rawPath}" escapes LANE_ROOT or touches .git`);
    }
    if (!allowRoot && relative(realRoot, real) === '') {
      throw makeErr('WORKSPACE_PATH_OUTSIDE', `resolved path "${rawPath}" targets LANE_ROOT`);
    }
    return real;
  }

  function assertNoHardlink(st, context = 'inside sandbox lane') {
    if (st?.isFile?.() && st.nlink > 1) {
      throw makeErr('WORKSPACE_HARDLINK_DENIED', `refusing multi-hardlink file (nlink=${st.nlink}) ${context}`);
    }
  }

  async function openVerifiedRead(targetPath) {
    let handle;
    try { handle = await open(targetPath, READ_FLAGS); } catch (err) {
      if (err?.code === 'ELOOP') throw makeErr('WORKSPACE_PATH_OUTSIDE', 'symlink rejected');
      if (err?.code === 'ENOENT') throw makeErr('WORKSPACE_NOT_FOUND', `not found: ${relative(realRoot, targetPath)}`);
      throw err;
    }
    try {
      const [hStat, lStat, actual] = await Promise.all([handle.stat({ bigint: true }), lstat(targetPath, { bigint: true }), realpath(targetPath)]);
      if (lStat.isSymbolicLink() || hStat.dev !== lStat.dev || hStat.ino !== lStat.ino || !isInside(realRoot, actual) || hasGitSegment(relative(realRoot, actual))) {
        throw makeErr('WORKSPACE_PATH_OUTSIDE', 'target changed or escaped LANE_ROOT during open');
      }
      assertNoHardlink(hStat);
      return { handle, stat: hStat };
    } catch (err) { await handle.close().catch(() => {}); throw err; }
  }

  async function inspectExistingWriteTarget(safeTarget) {
    let handle;
    try {
      handle = await open(safeTarget, READ_FLAGS);
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      if (err?.code === 'ELOOP') throw makeErr('WORKSPACE_PATH_OUTSIDE', 'cannot write through symlink');
      if (err?.code === 'EACCES') {
        try {
          handle = await open(safeTarget, WRITE_INSPECT_FLAGS);
        } catch (writeErr) {
          if (writeErr?.code === 'ENOENT') return null;
          if (writeErr?.code === 'ELOOP') throw makeErr('WORKSPACE_PATH_OUTSIDE', 'cannot write through symlink');
          if (writeErr?.code === 'EACCES') {
            const lStat = await lstat(safeTarget, { bigint: true }).catch(e => (e.code === 'ENOENT' ? null : Promise.reject(e)));
            if (!lStat) return null;
            if (lStat.isSymbolicLink()) throw makeErr('WORKSPACE_PATH_OUTSIDE', 'cannot write through symlink');
            assertNoHardlink(lStat);
            return lStat;
          }
          throw writeErr;
        }
      } else {
        throw err;
      }
    }
    try {
      const [hStat, lStat, actual] = await Promise.all([
        handle.stat({ bigint: true }),
        lstat(safeTarget, { bigint: true }),
        realpath(safeTarget),
      ]);
      if (lStat.isSymbolicLink() || hStat.dev !== lStat.dev || hStat.ino !== lStat.ino || !isInside(realRoot, actual) || hasGitSegment(relative(realRoot, actual))) {
        throw makeErr('WORKSPACE_PATH_OUTSIDE', 'target changed or escaped LANE_ROOT during write');
      }
      assertNoHardlink(hStat);
      return hStat;
    } finally {
      await handle.close().catch(() => {});
    }
  }

  async function atomicWrite(targetPath, text, { createOnly = false } = {}) {
    const parent = dirname(targetPath);
    await mkdir(parent, { recursive: true });
    const actualParent = await realpath(parent);
    if (!isInside(realRoot, actualParent) || hasGitSegment(relative(realRoot, actualParent))) {
      throw makeErr('WORKSPACE_PATH_OUTSIDE', 'parent directory escaped LANE_ROOT');
    }
    const safeTarget = join(actualParent, basename(targetPath));
    const existing = await inspectExistingWriteTarget(safeTarget);
    if (createOnly && existing) throw makeErr('WORKSPACE_EXISTS', 'file already exists');
    if (createOnly) {
      const fd = await open(safeTarget, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o666);
      try { await fd.writeFile(text, 'utf8'); await fd.sync(); }
      catch (err) { await fd.close().catch(() => {}); await unlink(safeTarget).catch(() => {}); throw err; }
      await fd.close();
      return Buffer.byteLength(text, 'utf8');
    }
    const temp = join(actualParent, `.lane-tmp-${randomUUID()}`);
    const fd = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
    try {
      await fd.writeFile(text, 'utf8');
      if (existing && process.platform !== 'win32') await fd.chmod(Number(existing.mode & 0o777n)).catch(() => {});
      await fd.sync();
      await fd.close();
      await inspectExistingWriteTarget(safeTarget);
      await rename(temp, safeTarget);
    } catch (err) { await fd.close().catch(() => {}); await unlink(temp).catch(() => {}); throw err; }
    return Buffer.byteLength(text, 'utf8');
  }

  function readSelfRlimits() {
    if (process.platform !== 'linux') return null;
    try {
      const raw = readFileSync('/proc/self/limits', 'utf8');
      const pick = label => {
        const m = new RegExp(`^${label}\\s+(\\S+)\\s+(\\S+)`, 'm').exec(raw);
        if (!m) return null;
        const parse = v => {
          if (v === 'unlimited' || !/^\d+$/.test(v)) return null;
          const n = Number(v);
          return Number.isSafeInteger(n) ? n : null;
        };
        return { soft: parse(m[1]), hard: parse(m[2]) };
      };
      return {
        coreBytes: pick('Max core file size'),
        cpuSeconds: pick('Max cpu time'),
        fsizeBytes: pick('Max file size'),
        nofile: pick('Max open files'),
        nproc: pick('Max processes'),
      };
    } catch {
      return null;
    }
  }

  const methods = {
    async ping() {
      const rlimits = readSelfRlimits();
      return {
        pong: true,
        pid: process.pid,
        root: realRoot,
        mode: childAllowed ? 'sandbox' : 'weak',
        childAllowed,
        envKeys: Object.keys(process.env).sort(),
        credentialFree: true,
        ...(rlimits && { rlimits }),
      };
    },
    async list({ path = '.' } = {}) {
      const dirPath = await resolveSafePath(path, { allowRoot: true });
      const st = await lstat(dirPath);
      if (st.isSymbolicLink() || !st.isDirectory()) throw makeErr('WORKSPACE_NOT_DIRECTORY', 'target is not a non-symlink directory');
      const entries = (await readdir(dirPath, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
      return { type: 'directory', entries: entries.filter(e => e.name !== '.git' && !e.isSymbolicLink()).map(e => (e.isDirectory() ? `${e.name}/` : e.name)) };
    },
    async read({ path, offset = 0, limit = 65536 } = {}) {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 262_144) {
        throw makeErr('WORKSPACE_INVALID_ARG', 'invalid offset or limit');
      }
      const { handle, stat: st } = await openVerifiedRead(await resolveSafePath(path));
      try {
        if (!st.isFile()) throw makeErr('WORKSPACE_NOT_FILE', 'target is not a regular file');
        const size = Number(st.size);
        if (offset > size) throw makeErr('WORKSPACE_INVALID_ARG', 'offset exceeds file size');
        const toRead = Math.min(limit, size - offset);
        const buf = Buffer.allocUnsafe(toRead);
        let filled = 0;
        while (filled < toRead) {
          const { bytesRead } = await handle.read(buf, filled, toRead - filled, offset + filled);
          if (!bytesRead) break;
          filled += bytesRead;
        }
        const slice = buf.subarray(0, filled);
        if (slice.includes(0)) throw makeErr('WORKSPACE_BINARY_FILE', 'binary NUL bytes rejected');
        const text = new TextDecoder('utf-8', { fatal: true }).decode(slice, { stream: offset + filled < size });
        const nextOffset = offset + Buffer.byteLength(text);
        return { text, bytesRead: filled, size, nextOffset, complete: nextOffset === size };
      } finally { await handle.close(); }
    },
    async write({ path, text, createOnly = false } = {}) {
      if (typeof text !== 'string') throw makeErr('WORKSPACE_INVALID_ARG', 'text must be a string');
      const targetPath = await resolveSafePath(path);
      return { path: relative(realRoot, targetPath).split(sep).join('/'), bytesWritten: await atomicWrite(targetPath, text, { createOnly }) };
    },
    async edit({ path, edits, oldString, newString } = {}) {
      const list = Array.isArray(edits) ? edits : [{ oldString, newString }];
      if (!list.length) throw makeErr('WORKSPACE_INVALID_EDIT', 'edits must be non-empty');
      const targetPath = await resolveSafePath(path);
      const { handle, stat: st } = await openVerifiedRead(targetPath);
      let original;
      try {
        if (!st.isFile()) throw makeErr('WORKSPACE_NOT_FILE', 'target is not a regular file');
        if (Number(st.size) > MAX_EDIT_BYTES) throw makeErr('WORKSPACE_FILE_TOO_LARGE', 'file exceeds 8 MiB limit');
        const raw = await handle.readFile();
        if (raw.includes(0)) throw makeErr('WORKSPACE_BINARY_FILE', 'binary NUL bytes rejected');
        original = new TextDecoder('utf-8', { fatal: true }).decode(raw);
      } finally { await handle.close(); }
      const next = applyEdits(original, list);
      if (next !== original) await atomicWrite(targetPath, next);
      return { path: relative(realRoot, targetPath).split(sep).join('/'), replacements: list.length, unchanged: next === original };
    },
    async run({ command, args = [], script, cwd = '.', timeoutMs = 30_000, maxOutputBytes = 65_536 } = {}) {
      if (!childAllowed) {
        throw makeErr('WORKSPACE_SANDBOX_RUN_RESTRICTED', 'child_process disabled in weak-node-permission mode; use Podman/Docker/bwrap or host node --permission script');
      }
      const hasScript = typeof script === 'string' && script.length > 0;
      const hasCmd = typeof command === 'string' && command.length > 0;
      if (hasScript === hasCmd || !Array.isArray(args) || args.some(a => typeof a !== 'string')) {
        throw makeErr('WORKSPACE_INVALID_ARG', 'pass either script or command + string args');
      }
      const runCwd = await resolveSafePath(cwd, { allowRoot: true });
      const st = await lstat(runCwd);
      if (st.isSymbolicLink() || !st.isDirectory()) throw makeErr('WORKSPACE_CWD_NOT_FOUND', 'run cwd must be a non-symlink directory');
      const boundedTimeout = Math.max(100, Math.min(600_000, Number.isInteger(timeoutMs) ? timeoutMs : 30_000));
      const boundedOut = Math.max(1024, Math.min(1024 * 1024, Number.isInteger(maxOutputBytes) ? maxOutputBytes : 65_536));
      const minEnv = { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME || realRoot, LANG: process.env.LANG || 'C.UTF-8', NODE_NO_WARNINGS: '1' };
      const [exe, argv] = hasScript ? ['/bin/sh', ['-c', script]] : [command, args];
      const startedAt = Date.now(), outCap = createBoundedOutput(boundedOut), errCap = createBoundedOutput(boundedOut);
      return new Promise((resolveRun, rejectRun) => {
        let timedOut = false, settled = false;
        const child = spawn(exe, argv, { cwd: runCwd, env: minEnv, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
        activeChildren.add(child);
        const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }, boundedTimeout);
        child.stdout.on('data', c => outCap.push(c));
        child.stderr.on('data', c => errCap.push(c));
        child.once('error', err => {
          if (settled) return; settled = true; clearTimeout(timer); activeChildren.delete(child);
          rejectRun(makeErr('WORKSPACE_COMMAND_NOT_FOUND', err.message));
        });
        child.once('close', (exitCode, signal) => {
          if (settled) return; settled = true; clearTimeout(timer); activeChildren.delete(child);
          const out = outCap.finish(), err = errCap.finish();
          resolveRun({ exitCode, signal, timedOut, stdout: out.text, stderr: err.text, stdoutBytes: out.bytes, stderrBytes: err.bytes, truncated: out.truncated || err.truncated, durationMs: Date.now() - startedAt });
        });
      });
    },
    async shutdown() {
      for (const c of activeChildren) { try { process.kill(-c.pid, 'SIGKILL'); } catch { c.kill('SIGKILL'); } }
      return { shuttingDown: true };
    },
  };

  async function handleRequest(req) {
    if (!req || typeof req !== 'object' || typeof req.method !== 'string') {
      return { id: req?.id ?? null, ok: false, error: { code: 'WORKSPACE_RPC_INVALID', message: 'invalid RPC request' } };
    }
    const fn = methods[req.method];
    if (!fn) return { id: req.id ?? null, ok: false, error: { code: 'WORKSPACE_RPC_METHOD_NOT_FOUND', message: `unknown method: ${req.method}` } };
    try { return { id: req.id ?? null, ok: true, result: await fn(req.params ?? {}) }; }
    catch (err) { return { id: req.id ?? null, ok: false, error: { code: err?.code || 'WORKSPACE_RPC_ERROR', message: err?.message || String(err) } }; }
  }
  return { realRoot, childAllowed, handleRequest, shutdown: methods.shutdown };
}

function parseCliArgs(argv) {
  let root = process.env.LANE_ROOT || process.cwd(), mode = 'sandbox';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') root = argv[++i] ?? root;
    else if (argv[i].startsWith('--root=')) root = argv[i].slice(7);
    else if (argv[i] === '--mode') mode = argv[++i] ?? mode;
    else if (argv[i].startsWith('--mode=')) mode = argv[i].slice(7);
  }
  return { root, mode };
}

async function main() {
  scrubAndVerifyEnv(process.env);
  const { root, mode } = parseCliArgs(process.argv.slice(2));
  const runner = createLaneRunner({ laneRoot: root, mode });
  let buffer = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    buffer += chunk;
    if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES) { process.stderr.write('WORKSPACE_RPC_LINE_TOO_LARGE\n'); process.exit(1); }
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let req;
      try { req = JSON.parse(line); } catch {
        process.stdout.write(JSON.stringify({ id: null, ok: false, error: { code: 'WORKSPACE_RPC_PARSE', message: 'invalid JSON' } }) + '\n');
        continue;
      }
      const res = await runner.handleRequest(req);
      process.stdout.write(JSON.stringify(res) + '\n');
      if (req?.method === 'shutdown' && res.ok) process.exit(0);
    }
  }
  await runner.shutdown();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => { process.stderr.write(`${err?.message || String(err)}\n`); process.exit(1); });
}
