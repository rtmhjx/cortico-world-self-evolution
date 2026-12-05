import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { LIMITS } from '../config.mjs';
import { applyEdits, editList } from './edits.mjs';
import { renameWithRetry } from './rename.mjs';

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

async function listDirectory(targetPath) {
  const entries = await readdir(targetPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const names = [];
  for (const d of entries.slice(0, LIMITS.dirEntriesMax)) {
    const dir = d.isDirectory() || (d.isSymbolicLink() && await stat(join(targetPath, d.name)).then(s => s.isDirectory(), () => false));
    names.push(dir ? d.name + '/' : d.name);
  }
  return { type: 'directory', entries: names, truncated: entries.length > names.length };
}

async function readPage(target, path, offset, limit, version, signal) {
  const targetPath = await target(path);
  signal.throwIfAborted();
  const before = await fileStat(targetPath);
  if (!before) throw new Error(`WORKSPACE_NOT_FOUND: ${path}`);
  if (before.isDirectory()) return listDirectory(targetPath);
  if (!before.isFile()) throw new Error('WORKSPACE_NOT_FILE');
  const current = versionOf(before);
  if (version !== undefined && version !== current) throw conflict();
  const size = Number(before.size);
  if (offset > size) throw new RangeError('Read offset exceeds file size');
  const buf = Buffer.allocUnsafe(Math.min(limit, size - offset));
  const handle = await open(targetPath, 'r');
  try {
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

export async function createExclusive(targetPath, text, signal) {
  signal?.throwIfAborted();
  await mkdir(dirname(targetPath), { recursive: true });
  try { await writeNew(targetPath, text, signal); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('WORKSPACE_EXISTS: file already exists; read it first, then edit or write with version.');
    throw error;
  }
}

async function replace(targetPath, text, before, signal) {
  const temp = join(dirname(targetPath), `.cortico-ws-${randomUUID()}.tmp`);
  await writeNew(temp, text, signal, Number(before.mode & 0o7777n));
  try {
    await assertVersion(targetPath, versionOf(before));
    await renameWithRetry(temp, targetPath, { signal });
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

export function fileTools(target) {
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
      if (before) await replace(targetPath, text, before, signal);
      else await createExclusive(targetPath, text, signal);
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
      return readPage(target, path, offset, limit, version, signal);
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
        const original = decodeUtf8(await readFile(targetPath, { signal }));
        const text = applyEdits(original, edits);
        return { text, replacements: edits.length, ...(text === original && { unchanged: true }) };
      });
    },
  };
}
