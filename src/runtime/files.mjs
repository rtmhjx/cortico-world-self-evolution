import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { LIMITS } from '../config.mjs';
import { applyEdits, editList } from './edits.mjs';
import { samePath } from './paths.mjs';
import { renameWithRetry } from './rename.mjs';

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const READ_FLAGS = constants.O_RDONLY | NOFOLLOW;

const conflict = () => new Error('WORKSPACE_REVISION_CONFLICT: Read this file again at offset 0 without version to get its current version.');
const versionOf = st => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;

async function fileStat(targetPath) {
  try { return await stat(targetPath, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function assertVersion(targetPath, version) {
  const st = await fileStat(targetPath);
  if (!st?.isFile() || versionOf(st) !== version) throw conflict();
  return st;
}

function validateVersion(version) {
  if (typeof version !== 'string' || !version) throw new TypeError('version must be a non-empty string');
}

function decodeUtf8(bytes, partial = false) {
  if (bytes.includes(0)) throw new Error('WORKSPACE_BINARY_FILE');
  try {
    // A streaming decode leaves only an unfinished final code point for the next page.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, { stream: partial });
  } catch (cause) {
    throw new Error('WORKSPACE_INVALID_UTF8: invalid UTF-8 byte sequence or mid-character offset', { cause });
  }
}

async function verifyOpenedTarget(targetPath, handle, write, verifyPath) {
  const [handleStat, linkStat, actualPath] = await Promise.all([
    handle.stat({ bigint: true }),
    lstat(targetPath, { bigint: true }),
    realpath(targetPath),
  ]);
  if (linkStat.isSymbolicLink()) {
    throw new Error('WORKSPACE_PATH_OUTSIDE: target changed to symbolic link');
  }
  if (handleStat.dev !== linkStat.dev || handleStat.ino !== linkStat.ino) {
    throw conflict();
  }
  if (!samePath(actualPath, targetPath)) {
    throw new Error('WORKSPACE_PATH_OUTSIDE: path resolution changed during open');
  }
  if (verifyPath) await verifyPath(actualPath, write);
  return handleStat;
}

async function verifyDirectoryTarget(targetPath, write, verifyPath) {
  const [linkStat, actualPath] = await Promise.all([lstat(targetPath), realpath(targetPath)]);
  if (linkStat.isSymbolicLink()) {
    throw new Error('WORKSPACE_PATH_OUTSIDE: directory target changed to symbolic link');
  }
  if (!samePath(actualPath, targetPath)) {
    throw new Error('WORKSPACE_PATH_OUTSIDE: directory path resolution changed');
  }
  if (verifyPath) await verifyPath(actualPath, write);
}

async function openReadNoFollow(targetPath) {
  try {
    return await open(targetPath, READ_FLAGS);
  } catch (error) {
    if (error?.code === 'ELOOP') {
      throw new Error('WORKSPACE_PATH_OUTSIDE: target changed to symbolic link', { cause: error });
    }
    throw error;
  }
}

async function listDirectory(targetPath, verifyPath) {
  await verifyDirectoryTarget(targetPath, false, verifyPath);
  const entries = await readdir(targetPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const names = [];
  for (const d of entries.slice(0, LIMITS.dirEntriesMax)) {
    const dir = d.isDirectory() || (d.isSymbolicLink() && await stat(join(targetPath, d.name)).then(s => s.isDirectory(), () => false));
    names.push(dir ? d.name + '/' : d.name);
  }
  return { type: 'directory', entries: names, truncated: entries.length > names.length };
}

async function readPage(target, verifyPath, path, offset, limit, version, signal) {
  const targetPath = await target(path);
  signal.throwIfAborted();
  const before = await fileStat(targetPath);
  if (!before) throw new Error(`WORKSPACE_NOT_FOUND: ${path}`);
  if (before.isDirectory()) {
    if (version !== undefined) throw new TypeError('version is not supported when reading a directory');
    return listDirectory(targetPath, verifyPath);
  }
  if (!before.isFile()) throw new Error('WORKSPACE_NOT_FILE');
  const current = versionOf(before);
  if (version !== undefined && version !== current) throw conflict();
  const size = Number(before.size);
  if (offset > size) throw new RangeError('Read offset exceeds file size');
  const buf = Buffer.allocUnsafe(Math.min(limit, size - offset));
  const handle = await openReadNoFollow(targetPath);
  try {
    const openedStat = await verifyOpenedTarget(targetPath, handle, false, verifyPath);
    if (!openedStat.isFile() || versionOf(openedStat) !== current) throw conflict();
    for (let n = 0; n < buf.length;) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buf, n, buf.length - n, offset + n);
      if (!bytesRead) throw conflict();
      n += bytesRead;
    }
  } finally { await handle.close(); }
  await assertVersion(targetPath, current);
  signal.throwIfAborted();
  const text = decodeUtf8(buf, offset + buf.length < size);
  const nextOffset = offset + Buffer.byteLength(text);
  return { text: offset === 0 ? text.replace(/^\uFEFF/, '') : text, version: current, nextOffset, complete: nextOffset === size };
}

const writers = new Map();
async function withPathLock(targetPath, write) {
  const lockKey = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
  const next = (writers.get(lockKey) ?? Promise.resolve()).then(write);
  const settled = next.catch(() => {});
  writers.set(lockKey, settled);
  try { return await next; }
  finally { if (writers.get(lockKey) === settled) writers.delete(lockKey); }
}

// New files use 0o666 so process umask controls visibility; replacement temp files
// start private (0o600) until the original mode is restored before atomic rename.
// Only the owner of a successfully created file may remove it on failure.
async function writeNew(targetPath, text, signal, mode) {
  const handle = await open(targetPath, 'wx', mode === undefined ? 0o666 : 0o600);
  try {
    try {
      await handle.writeFile(text, { signal });
      if (mode !== undefined && process.platform !== 'win32') await handle.chmod(mode);
      await handle.sync();
    } finally { await handle.close(); }
  } catch (error) {
    await unlink(targetPath).catch(() => {});
    throw error;
  }
}

export async function createExclusive(targetPath, text, signal, verifyPath) {
  signal?.throwIfAborted();
  const parentDir = dirname(targetPath);
  await mkdir(parentDir, { recursive: true });
  const actualParent = await realpath(parentDir);
  if (!samePath(actualParent, parentDir)) {
    throw new Error('WORKSPACE_PATH_OUTSIDE: parent directory changed to symbolic link');
  }
  if (verifyPath) await verifyPath(join(actualParent, basename(targetPath)), true);
  try { await writeNew(targetPath, text, signal); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('WORKSPACE_EXISTS: file already exists; read it first, then edit or write with version.');
    throw error;
  }
}

async function replace(targetPath, text, before, signal, verifyPath) {
  await verifyDirectoryTarget(dirname(targetPath), true, null);
  const targetLink = await lstat(targetPath);
  if (targetLink.isSymbolicLink()) {
    throw new Error('WORKSPACE_PATH_OUTSIDE: target changed to symbolic link');
  }
  const temp = join(dirname(targetPath), `.cortico-ws-${randomUUID()}.tmp`);
  await writeNew(temp, text, signal, Number(before.mode & 0o7777n));
  try {
    await verifyDirectoryTarget(dirname(targetPath), true, null);
    if (verifyPath) await verifyPath(await realpath(targetPath), true);
    const recheckLink = await lstat(targetPath);
    if (recheckLink.isSymbolicLink()) {
      throw new Error('WORKSPACE_PATH_OUTSIDE: target changed to symbolic link');
    }
    await assertVersion(targetPath, versionOf(before));
    await renameWithRetry(temp, targetPath, { signal });
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

export function fileTools(target, verifyPath) {
  async function mutateFile(path, version, signal, prepare) {
    const targetPath = await target(path, true);
    return withPathLock(targetPath, async () => {
      signal.throwIfAborted();
      const before = version === undefined ? null : await assertVersion(targetPath, version);
      const { text, ...receipt } = await prepare(targetPath);
      if (receipt.unchanged) {
        await assertVersion(targetPath, version);
        return { version, ...receipt };
      }
      if (before) await replace(targetPath, text, before, signal, verifyPath);
      else await createExclusive(targetPath, text, signal, verifyPath);
      return { version: versionOf(await stat(targetPath, { bigint: true })), ...receipt };
    });
  }
  return {
    async workspace_read({ path, offset = 0, limit = LIMITS.readBytes.default, version }, signal) {
      if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError('offset must be a non-negative safe integer in bytes');
      if (!Number.isSafeInteger(limit) || limit < LIMITS.readBytes.min || limit > LIMITS.readBytes.max) {
        throw new TypeError(`limit must be an integer from ${LIMITS.readBytes.min} to ${LIMITS.readBytes.max} bytes`);
      }
      if (version !== undefined) validateVersion(version);
      return readPage(target, verifyPath, path, offset, limit, version, signal);
    },
    workspace_write({ path, text, version }, signal) {
      if (typeof text !== 'string') throw new TypeError('text must be a UTF-8 string');
      if (version !== undefined) validateVersion(version);
      return mutateFile(path, version, signal, () => ({ text, created: version === undefined }));
    },
    workspace_edit({ path, version, ...args }, signal) {
      if (typeof version !== 'string' || !version) throw new TypeError('version is required');
      const edits = editList(args);
      return mutateFile(path, version, signal, async targetPath => {
        const handle = await openReadNoFollow(targetPath);
        let original;
        try {
          const openedStat = await verifyOpenedTarget(targetPath, handle, true, verifyPath);
          const size = Number(openedStat.size);
          if (size > LIMITS.editFileBytesMax) {
            throw new Error(
              `WORKSPACE_FILE_TOO_LARGE: ${size} bytes exceeds the ${LIMITS.editFileBytesMax}-byte edit limit; ` +
              'read it in pages or use workspace_run for bulk rewrites.',
            );
          }
          original = decodeUtf8(await handle.readFile({ signal }));
        } finally { await handle.close(); }
        const text = applyEdits(original, edits);
        return { text, replacements: edits.length, ...(text === original && { unchanged: true }) };
      });
    },
  };
}
