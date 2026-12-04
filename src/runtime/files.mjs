import { randomUUID } from 'node:crypto';
import { renameSync } from 'node:fs';
import { mkdir, open, readdir, realpath, rename, stat, unlink } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const RETRY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const syncWaitBuffer = new Int32Array(new SharedArrayBuffer(4));

export async function renameWithRetry(from, to, { renameFn = rename, platform = process.platform } = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return await renameFn(from, to); }
    catch (error) {
      if (platform !== 'win32' || !RETRY.has(error?.code) || attempt >= 7) throw error;
      await sleep(20 * 2 ** attempt);
    }
  }
}

export function renameSyncWithRetry(from, to, { renameFn = renameSync, platform = process.platform } = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return renameFn(from, to); }
    catch (error) {
      if (platform !== 'win32' || !RETRY.has(error?.code) || attempt >= 5) throw error;
      Atomics.wait(syncWaitBuffer, 0, 0, 10 * 2 ** attempt);
    }
  }
}

export async function resolveCanonicalPath(rawPath) {
  const resolved = resolve(rawPath);
  try {
    return await realpath(resolved);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    const suffix = [];
    let current = resolved;
    for (;;) {
      const parent = dirname(current);
      if (parent === current) return resolved;
      suffix.unshift(basename(current));
      current = parent;
      try {
        const realParent = await realpath(current);
        return join(realParent, ...suffix);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
    }
  }
}

export function isInside(rootPath, targetPath) {
  const rel = relative(rootPath, targetPath);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

export async function resolveProtectedRoots(configuredPaths = [], env = process.env) {
  const envRoots = env.TINA_ALLOW_PROTECTED_WRITES === '1'
    ? []
    : (env.TINA_PROTECTED_WRITE_PATHS?.split(delimiter).map(p => p.trim()).filter(Boolean) ?? []);
  const combined = [...configuredPaths, ...envRoots];
  const canonical = [];
  for (const raw of combined) {
    try {
      canonical.push(await resolveCanonicalPath(raw));
    } catch {
      canonical.push(resolve(raw));
    }
  }
  return canonical;
}

export function isProtectedPath(targetPath, protectedRoots) {
  return protectedRoots.some(root => isInside(root, targetPath));
}

const writeLocks = new Map();
export async function withPathLock(targetKey, fn, platform = process.platform) {
  const key = platform === 'win32' ? targetKey.toLowerCase() : targetKey;
  const prev = writeLocks.get(key) ?? Promise.resolve();
  let release;
  const next = new Promise(r => { release = r; });
  const tail = prev.then(() => next);
  writeLocks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (writeLocks.get(key) === tail) writeLocks.delete(key);
  }
}

export async function statTarget(targetKey, signal) {
  signal?.throwIfAborted();
  try {
    const st = await stat(targetKey, { bigint: true });
    return {
      type: st.isFile() ? 'file' : st.isDirectory() ? 'directory' : 'other',
      size: Number(st.size),
      version: `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`,
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

export async function readByteRange(targetKey, offset, length, signal) {
  signal?.throwIfAborted();
  if (length <= 0) return Buffer.alloc(0);
  const fh = await open(targetKey, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await fh.read(buf, 0, length, offset);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export function decodePage(bytes) {
  for (let trim = 0; trim <= 3 && trim <= bytes.length; trim++) {
    try {
      const length = bytes.length - trim;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
      if (!bytes.length || length) return { text, length };
    } catch { /* An incomplete trailing code point may span the next page. */ }
  }
  throw new Error('WORKSPACE_INVALID_UTF8: invalid UTF-8 byte sequence or mid-character offset');
}

export async function listDirectory(dirPath, signal) {
  signal?.throwIfAborted();
  const dirents = await readdir(dirPath, { withFileTypes: true });
  dirents.sort((a, b) => a.name.localeCompare(b.name));
  const total = dirents.length;
  const slice = dirents.slice(0, 1000);
  const entries = [];
  for (const d of slice) {
    let isDir = d.isDirectory();
    if (!isDir && d.isSymbolicLink()) {
      isDir = await stat(join(dirPath, d.name)).then(st => st.isDirectory(), () => false);
    }
    entries.push(isDir ? `${d.name}/` : d.name);
  }
  return { type: 'directory', entries, truncated: total > 1000 };
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) >= 0) {
    count++;
    pos += 1;
  }
  return count;
}

export function applyEdits(original, edits) {
  const matches = edits.map((edit, index) => {
    if (typeof edit?.oldString !== 'string' || !edit.oldString || typeof edit.newString !== 'string') {
      throw new TypeError(`edits[${index}] requires non-empty oldString and string newString`);
    }
    let needle = edit.oldString;
    let replacement = edit.newString;
    let start = original.indexOf(needle);
    if (start < 0 && original.includes('\r\n') && !needle.includes('\r')) {
      const crlfNeedle = needle.replace(/\n/g, '\r\n');
      const crlfStart = original.indexOf(crlfNeedle);
      if (crlfStart >= 0) {
        needle = crlfNeedle;
        replacement = replacement.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
        start = crlfStart;
      }
    }
    if (start < 0) {
      throw new Error(
        `WORKSPACE_EDIT_NOT_FOUND: edits[${index}].oldString does not occur in this version. ` +
        `Copy it exactly from workspace_read (indentation, tabs, punctuation).`,
      );
    }
    if (original.indexOf(needle, start + 1) >= 0) {
      const count = countOccurrences(original, needle);
      throw new Error(
        `WORKSPACE_EDIT_AMBIGUOUS: edits[${index}].oldString occurs ${count} times; add surrounding lines so it is unique.`,
      );
    }
    return { index, start, end: start + needle.length, text: replacement };
  }).sort((a, b) => a.start - b.start);

  const parts = [];
  let cursor = 0;
  for (const match of matches) {
    if (match.start < cursor) {
      throw new Error(`WORKSPACE_EDIT_OVERLAP: edits[${match.index}] overlaps another edit; merge them into one.`);
    }
    parts.push(original.slice(cursor, match.start), match.text);
    cursor = match.end;
  }
  parts.push(original.slice(cursor));
  return parts.join('');
}

export async function atomicReplace(target, text, signal) {
  signal?.throwIfAborted();
  const before = await stat(target);
  const temp = join(dirname(target), `.cortico-ws-${randomUUID()}.tmp`);
  const fh = await open(temp, 'wx', 0o600);
  try {
    let closed = false;
    try {
      await fh.writeFile(text, { encoding: 'utf8', signal });
      if (process.platform !== 'win32') await fh.chmod(Number(before.mode) & 0o7777);
      await fh.sync();
      closed = true;
      await fh.close();
    } finally {
      if (!closed) await fh.close().catch(() => {});
    }
    signal?.throwIfAborted();
    await renameWithRetry(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

export async function createExclusive(target, text, signal) {
  signal?.throwIfAborted();
  await mkdir(dirname(target), { recursive: true });
  let fh;
  try {
    fh = await open(target, 'wx');
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw new Error('WORKSPACE_EXISTS: file already exists; read it first, then edit or write with version.');
    }
    throw error;
  }
  let closed = false;
  try {
    await fh.writeFile(text, { encoding: 'utf8', signal });
    await fh.sync();
    closed = true;
    await fh.close();
  } catch (error) {
    if (!closed) await fh.close().catch(() => {});
    await unlink(target).catch(() => {});
    throw error;
  }
}
