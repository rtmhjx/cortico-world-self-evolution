import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { applyEdits, editList } from './edits.mjs';
import { renameWithRetry } from './rename.mjs';

const conflict = () => new Error('WORKSPACE_REVISION_CONFLICT: Read this file again at offset 0 without version to get its current version.');
const versionOf = st => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;

async function fileStat(path) {
  try { return await stat(path, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function atVersion(path, version) {
  const st = await fileStat(path);
  if (!st?.isFile() || versionOf(st) !== version) throw conflict();
  return st;
}

function validateVersion(version) {
  if (typeof version !== 'string' || !version) throw new TypeError('version must be a non-empty string');
}

function decode(bytes, partial = false) {
  if (bytes.includes(0)) throw new Error('WORKSPACE_BINARY_FILE');
  try {
    // A streaming decode leaves only an unfinished final code point for the next page.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, { stream: partial });
  } catch (cause) {
    throw new Error('WORKSPACE_INVALID_UTF8: invalid UTF-8 byte sequence or mid-character offset', { cause });
  }
}

async function directory(path) {
  const entries = await readdir(path, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const names = [];
  for (const d of entries.slice(0, 1000)) {
    const dir = d.isDirectory() || (d.isSymbolicLink() && await stat(join(path, d.name)).then(s => s.isDirectory(), () => false));
    names.push(dir ? d.name + '/' : d.name);
  }
  return { type: 'directory', entries: names, truncated: entries.length > names.length };
}

async function readPage(target, path, offset, limit, version, signal) {
  const key = await target(path);
  signal.throwIfAborted();
  const before = await fileStat(key);
  if (!before) throw new Error(`WORKSPACE_NOT_FOUND: ${path}`);
  if (before.isDirectory()) return directory(key);
  if (!before.isFile()) throw new Error('WORKSPACE_NOT_FILE');
  const current = versionOf(before);
  if (version !== undefined && version !== current) throw conflict();
  const size = Number(before.size);
  if (offset > size) throw new RangeError('Read offset exceeds file size');
  const buf = Buffer.allocUnsafe(Math.min(limit, size - offset));
  const handle = await open(key, 'r');
  try {
    for (let n = 0; n < buf.length;) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buf, n, buf.length - n, offset + n);
      if (!bytesRead) throw conflict();
      n += bytesRead;
    }
  } finally { await handle.close(); }
  await atVersion(key, current);
  signal.throwIfAborted();
  const text = decode(buf, offset + buf.length < size);
  const nextOffset = offset + Buffer.byteLength(text);
  return { text: offset === 0 ? text.replace(/^\uFEFF/, '') : text, version: current, nextOffset, complete: nextOffset === size };
}

const writers = new Map();
async function withPathLock(path, write) {
  const key = process.platform === 'win32' ? path.toLowerCase() : path;
  const next = (writers.get(key) ?? Promise.resolve()).then(write);
  const settled = next.catch(() => {});
  writers.set(key, settled);
  try { return await next; }
  finally { if (writers.get(key) === settled) writers.delete(key); }
}

// Only the owner of a successfully created file may remove it on failure.
async function writeNew(path, text, signal, mode) {
  const handle = await open(path, 'wx', mode === undefined ? 0o666 : 0o600);
  try {
    try {
      await handle.writeFile(text, { signal });
      if (mode !== undefined && process.platform !== 'win32') await handle.chmod(mode);
      await handle.sync();
    } finally { await handle.close(); }
  } catch (error) {
    await unlink(path).catch(() => {});
    throw error;
  }
}

export async function createExclusive(path, text, signal) {
  signal?.throwIfAborted();
  await mkdir(dirname(path), { recursive: true });
  try { await writeNew(path, text, signal); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('WORKSPACE_EXISTS: file already exists; read it first, then edit or write with version.');
    throw error;
  }
}

async function replace(path, text, before, signal) {
  const temp = join(dirname(path), `.cortico-ws-${randomUUID()}.tmp`);
  await writeNew(temp, text, signal, Number(before.mode & 0o7777n));
  try {
    await atVersion(path, versionOf(before));
    await renameWithRetry(temp, path, { signal });
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

export function fileTools(target) {
  async function change(path, version, signal, prepare) {
    const key = await target(path, true);
    return withPathLock(key, async () => {
      signal.throwIfAborted();
      const before = version === undefined ? null : await atVersion(key, version);
      const { text, ...receipt } = await prepare(key);
      if (receipt.unchanged) {
        await atVersion(key, version);
        return { version, ...receipt };
      }
      if (before) await replace(key, text, before, signal);
      else await createExclusive(key, text, signal);
      return { version: versionOf(await stat(key, { bigint: true })), ...receipt };
    });
  }
  return {
    async workspace_read({ path, offset = 0, limit = 65536, version }, signal) {
      if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError('offset must be a non-negative safe integer in bytes');
      if (!Number.isSafeInteger(limit) || limit < 4 || limit > 262144) throw new TypeError('limit must be an integer from 4 to 262144 bytes');
      if (version !== undefined) validateVersion(version);
      return readPage(target, path, offset, limit, version, signal);
    },
    workspace_write({ path, text, version }, signal) {
      if (typeof text !== 'string') throw new TypeError('text must be a UTF-8 string');
      if (version !== undefined) validateVersion(version);
      return change(path, version, signal, () => ({ text, created: version === undefined }));
    },
    workspace_edit({ path, version, ...args }, signal) {
      if (typeof version !== 'string' || !version) throw new TypeError('version is required');
      const edits = editList(args);
      return change(path, version, signal, async key => {
        const original = decode(await readFile(key, { signal }));
        const text = applyEdits(original, edits);
        return { text, replacements: edits.length, ...(text === original && { unchanged: true }) };
      });
    },
  };
}
