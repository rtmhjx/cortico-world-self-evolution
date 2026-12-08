import { execFile, spawn } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { timingSafeEqual } from 'node:crypto';
import { devNull } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { normalizeSpawnEnv } from '../runtime/env.mjs';
import { canonical, isGuardedPath, isInside, realpathNearestSync, windowsPathProblem } from '../runtime/paths.mjs';
import { findExecutable } from '../runtime/subagent-adapters.mjs';
import { inspectLaneBundle } from './bundle.mjs';

const execFileAsync = promisify(execFile);

function hashesEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export function unquoteGitPath(raw) {
  let s = raw.trim();
  if (!(s.startsWith('"') && s.endsWith('"'))) return s;
  s = s.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '\\') {
      bytes.push(...Buffer.from(s[i], 'utf8'));
      continue;
    }
    const next = s[++i];
    if (next === undefined) break;
    if (next >= '0' && next <= '7') {
      const oct = s.slice(i, i + 3).match(/^[0-7]{1,3}/)[0];
      bytes.push(parseInt(oct, 8));
      i += oct.length - 1;
    } else if (next === 'n') bytes.push(10);
    else if (next === 'r') bytes.push(13);
    else if (next === 't') bytes.push(9);
    else if (next === 'b') bytes.push(8);
    else if (next === 'f') bytes.push(12);
    else if (next === 'a') bytes.push(7);
    else if (next === 'v') bytes.push(11);
    else bytes.push(...Buffer.from(next, 'utf8'));
  }
  return Buffer.from(bytes).toString('utf8');
}

function extractHeaderPath(raw) {
  let s = String(raw ?? '').trimStart();
  if (s.startsWith('"')) {
    let i = 1;
    while (i < s.length) {
      if (s[i] === '\\') { i += 2; continue; }
      if (s[i] === '"') { i++; break; }
      i++;
    }
    const quoted = s.slice(0, i);
    const trailing = s.slice(i);
    if (trailing && !/^(?:\t|\s*$)/.test(trailing)) {
      throw new Error(`WORKSPACE_LANE_UNSAFE_PATCH: unexpected trailing data after quoted diff path: ${raw}`);
    }
    return quoted;
  }
  const tabIdx = s.indexOf('\t');
  if (tabIdx !== -1) s = s.slice(0, tabIdx);
  return s.trim();
}

function stripDiffPrefix(rawPath) {
  const unquoted = unquoteGitPath(rawPath);
  if (unquoted === '/dev/null') return null;
  if (unquoted.startsWith('a/') || unquoted.startsWith('b/')) return unquoted.slice(2);
  return unquoted;
}

function splitDiffGitPaths(rest) {
  const tokens = [];
  let i = 0;
  while (i < rest.length) {
    while (i < rest.length && rest[i] === ' ') i++;
    if (i >= rest.length) break;
    if (rest[i] === '"') {
      let end = i + 1;
      while (end < rest.length) {
        if (rest[end] === '\\') end += 2;
        else if (rest[end] === '"') { end++; break; }
        else end++;
      }
      tokens.push(rest.slice(i, end));
      i = end;
    } else {
      const nextSpace = rest.indexOf(' ', i);
      if (nextSpace === -1) {
        tokens.push(rest.slice(i));
        i = rest.length;
      } else {
        tokens.push(rest.slice(i, nextSpace));
        i = nextSpace + 1;
      }
    }
  }
  if (tokens.length === 2) return tokens.map(stripDiffPrefix).filter(Boolean);
  if (tokens.length > 2 && rest.startsWith('a/')) {
    const half = Math.floor(rest.length / 2);
    if (rest.length % 2 === 1 && rest[half] === ' ' && rest.slice(half + 1) === 'b/' + rest.slice(2, half)) {
      return [rest.slice(2, half), rest.slice(half + 3)];
    }
    const splits = [];
    let pos = rest.indexOf(' b/', 2);
    while (pos !== -1) {
      splits.push(pos);
      pos = rest.indexOf(' b/', pos + 3);
    }
    if (splits.length === 1) {
      const splitAt = splits[0];
      return [rest.slice(2, splitAt), rest.slice(splitAt + 3)].filter(Boolean);
    }
  }
  throw new Error('WORKSPACE_LANE_UNSAFE_PATCH: malformed or ambiguous diff --git header');
}

export function validatePatchRelPath(relPath, platform = process.platform) {
  if (typeof relPath !== 'string' || !relPath) return 'empty patch path';
  if (relPath.includes('\0')) return 'NUL byte in patch path';
  if (relPath.startsWith('/') || relPath.startsWith('\\') || relPath.startsWith('~') || /^[A-Za-z]:/.test(relPath)) {
    return `absolute or home-relative path not allowed: ${relPath}`;
  }
  const segments = relPath.split(/[\\/]+/);
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
    return `path traversal segment in patch path: ${relPath}`;
  }
  if (segments.some(seg => seg.toLowerCase() === '.git' || seg.toLowerCase() === '.gitmodules')) {
    return `touching .git or .gitmodules is forbidden: ${relPath}`;
  }
  if (platform === 'win32') {
    const winProb = windowsPathProblem(relPath);
    if (winProb) return `unsafe win32 patch path (${winProb}): ${relPath}`;
  }
  return null;
}

export function inspectPatchSafety(patchText, { allowModeChange = false, platform = process.platform } = {}) {
  const paths = new Set();
  const modeChanges = [];
  const lines = String(patchText ?? '').split(/\r?\n/);
  let oldRemaining = 0;
  let newRemaining = 0;
  let inBinaryPatch = false;

  for (const line of lines) {
    if (inBinaryPatch) {
      if (line.startsWith('diff --git ')) {
        inBinaryPatch = false;
      } else {
        continue;
      }
    }

    if (oldRemaining > 0 || newRemaining > 0) {
      if (line.startsWith('\\ No newline at end of file')) continue;
      if (line.startsWith(' ')) {
        oldRemaining--;
        newRemaining--;
        if (oldRemaining < 0 || newRemaining < 0) {
          throw new Error('WORKSPACE_LANE_UNSAFE_PATCH: malformed unified diff hunk line count');
        }
        continue;
      }
      if (line.startsWith('-')) {
        oldRemaining--;
        if (oldRemaining < 0) {
          throw new Error('WORKSPACE_LANE_UNSAFE_PATCH: malformed unified diff hunk deletion count');
        }
        continue;
      }
      if (line.startsWith('+')) {
        newRemaining--;
        if (newRemaining < 0) {
          throw new Error('WORKSPACE_LANE_UNSAFE_PATCH: malformed unified diff hunk addition count');
        }
        continue;
      }
      throw new Error('WORKSPACE_LANE_UNSAFE_PATCH: truncated or malformed unified diff hunk');
    }

    if (line === 'GIT binary patch') {
      inBinaryPatch = true;
    } else if (line.startsWith('@@ ')) {
      const h = parseHunkHeader(line);
      oldRemaining = h.oldCount;
      newRemaining = h.newCount;
    } else if (line.startsWith('diff --git ')) {
      const rest = line.slice('diff --git '.length);
      const pair = splitDiffGitPaths(rest);
      if (!pair.length) throw new Error('WORKSPACE_LANE_UNSAFE_PATCH: malformed diff --git header');
      for (const p of pair) paths.add(p);
    } else if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      const p = stripDiffPrefix(extractHeaderPath(line.slice(4)));
      if (p !== null) paths.add(p);
    } else if (line.startsWith('rename from ')) {
      paths.add(unquoteGitPath(line.slice('rename from '.length)));
    } else if (line.startsWith('rename to ')) {
      paths.add(unquoteGitPath(line.slice('rename to '.length)));
    } else if (line.startsWith('copy from ')) {
      paths.add(unquoteGitPath(line.slice('copy from '.length)));
    } else if (line.startsWith('copy to ')) {
      paths.add(unquoteGitPath(line.slice('copy to '.length)));
    } else {
      const idxMatch = /^index\s+[0-9a-f]+\.\.[0-9a-f]+\s+(\d+)/i.exec(line);
      if (idxMatch) {
        const mode = idxMatch[1];
        if (mode === '120000' || mode === '160000') {
          throw new Error(`WORKSPACE_LANE_UNSAFE_PATCH: symbolic link / submodule mode ${mode} is forbidden`);
        }
        if (!allowModeChange && mode !== '100644') {
          throw new Error(`WORKSPACE_LANE_UNSAFE_PATCH: executable/non-regular file mode ${mode} is forbidden unless allowModeChange=true`);
        }
        continue;
      }
      const modeMatch = /^(?:new file mode|deleted file mode|old mode|new mode)\s+(\d+)/.exec(line);
      if (modeMatch) {
        const mode = modeMatch[1];
        if (mode === '120000' || mode === '160000') {
          throw new Error(`WORKSPACE_LANE_UNSAFE_PATCH: symbolic link / submodule mode ${mode} is forbidden`);
        }
        if (!allowModeChange) {
          if (line.startsWith('new file mode ') && mode !== '100644') {
            throw new Error(`WORKSPACE_LANE_UNSAFE_PATCH: executable/non-regular file mode ${mode} is forbidden unless allowModeChange=true`);
          }
          if (line.startsWith('old mode ') || line.startsWith('new mode ')) {
            modeChanges.push(line);
          }
        }
      }
    }
  }

  if (oldRemaining > 0 || newRemaining > 0) {
    throw new Error('WORKSPACE_LANE_UNSAFE_PATCH: unexpected EOF inside unified diff hunk');
  }

  if (modeChanges.length && !allowModeChange) {
    throw new Error(`WORKSPACE_LANE_UNSAFE_PATCH: file mode change (${modeChanges[0]}) is forbidden unless allowModeChange=true`);
  }

  const targetPaths = [...paths].sort();
  for (const relPath of targetPaths) {
    const problem = validatePatchRelPath(relPath, platform);
    if (problem) throw new Error(`WORKSPACE_LANE_UNSAFE_PATCH: ${problem}`);
  }
  return { safe: true, targetPaths };
}

function parseHunkHeader(line) {
  const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
  if (!m) throw new Error(`WORKSPACE_LANE_UNSAFE_PATCH: invalid unified diff hunk header: ${line}`);
  return {
    oldStart: Number(m[1]),
    oldCount: m[2] === undefined ? 1 : Number(m[2]),
    newStart: Number(m[3]),
    newCount: m[4] === undefined ? 1 : Number(m[4]),
  };
}

export function parseUnifiedDiff(patchText) {
  const lines = String(patchText ?? '').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const patches = [];
  let current = null;
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith('diff --git ')) {
      if (current) patches.push(current);
      const [aPath, bPath] = splitDiffGitPaths(line.slice('diff --git '.length));
      current = {
        oldPath: aPath,
        newPath: bPath || aPath,
        isNew: false,
        isDelete: false,
        isRename: false,
        isCopy: false,
        hunks: [],
        binary: false,
      };
      i++;
      continue;
    }
    if (!current) { i++; continue; }
    if (line === 'GIT binary patch') {
      current.binary = true;
      i++;
      continue;
    }
    if (line.startsWith('rename from ')) {
      current.isRename = true;
      current.oldPath = unquoteGitPath(line.slice('rename from '.length));
      i++;
      continue;
    }
    if (line.startsWith('rename to ')) {
      current.isRename = true;
      current.newPath = unquoteGitPath(line.slice('rename to '.length));
      i++;
      continue;
    }
    if (line.startsWith('copy from ')) {
      current.isCopy = true;
      current.oldPath = unquoteGitPath(line.slice('copy from '.length));
      i++;
      continue;
    }
    if (line.startsWith('copy to ')) {
      current.isCopy = true;
      current.newPath = unquoteGitPath(line.slice('copy to '.length));
      i++;
      continue;
    }
    if (line.startsWith('--- ')) {
      const p = stripDiffPrefix(extractHeaderPath(line.slice(4)));
      if (p === null) current.isNew = true;
      else current.oldPath = p;
      i++;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = stripDiffPrefix(extractHeaderPath(line.slice(4)));
      if (p === null) current.isDelete = true;
      else current.newPath = p;
      i++;
      continue;
    }
    if (line.startsWith('@@ ')) {
      const header = parseHunkHeader(line);
      let oldRem = header.oldCount;
      let newRem = header.newCount;
      const hunkLines = [];
      i++;
      while (i < lines.length && (oldRem > 0 || newRem > 0 || lines[i].startsWith('\\'))) {
        const hl = lines[i];
        const cleanHl = hl.endsWith('\r') ? hl.slice(0, -1) : hl;
        if (cleanHl === '\\ No newline at end of file') {
          if (hunkLines.length) hunkLines[hunkLines.length - 1].noNewline = true;
        } else if (hl.startsWith(' ')) {
          oldRem--;
          newRem--;
          hunkLines.push({ op: ' ', text: hl.slice(1), noNewline: false });
        } else if (hl.startsWith('-')) {
          oldRem--;
          hunkLines.push({ op: '-', text: hl.slice(1), noNewline: false });
        } else if (hl.startsWith('+')) {
          newRem--;
          hunkLines.push({ op: '+', text: hl.slice(1), noNewline: false });
        } else {
          break;
        }
        i++;
      }
      current.hunks.push({ ...header, lines: hunkLines });
      continue;
    }
    i++;
  }
  if (current) patches.push(current);
  return patches;
}

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;
const READ_INSPECT_FLAGS = constants.O_RDONLY | NOFOLLOW | NONBLOCK;
const WRITE_INSPECT_FLAGS = constants.O_WRONLY | NOFOLLOW | NONBLOCK;

function assertTargetStatNoHardlink(st, relPath) {
  if (st?.isFile?.() && st.nlink > 1) {
    throw new Error(
      `WORKSPACE_HARDLINK_DENIED: refusing multi-hardlink apply target (nlink=${st.nlink}) (${relPath})`,
    );
  }
}

async function openTargetChecked(filePath, relPath, { fallbackWriteOnly = true } = {}) {
  let handle;
  try {
    handle = await open(filePath, READ_INSPECT_FLAGS);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    if (err?.code === 'ELOOP') {
      throw new Error(`WORKSPACE_LANE_UNSAFE_PATCH: destination contains symbolic link (${relPath})`, { cause: err });
    }
    if (fallbackWriteOnly && err?.code === 'EACCES') {
      try {
        handle = await open(filePath, WRITE_INSPECT_FLAGS);
      } catch (writeErr) {
        if (writeErr?.code === 'ENOENT') return null;
        if (writeErr?.code === 'ELOOP') {
          throw new Error(`WORKSPACE_LANE_UNSAFE_PATCH: destination contains symbolic link (${relPath})`, { cause: writeErr });
        }
        if (writeErr?.code === 'EACCES') {
          const linkStat = await lstat(filePath, { bigint: true }).catch(e => (e.code === 'ENOENT' ? null : Promise.reject(e)));
          if (!linkStat) return null;
          if (linkStat.isSymbolicLink()) {
            throw new Error(`WORKSPACE_LANE_UNSAFE_PATCH: destination contains symbolic link (${relPath})`);
          }
          assertTargetStatNoHardlink(linkStat, relPath);
          return { handle: null, stat: linkStat };
        }
        throw writeErr;
      }
    } else {
      throw err;
    }
  }
  try {
    const [hStat, lStat] = await Promise.all([
      handle.stat({ bigint: true }),
      lstat(filePath, { bigint: true }),
    ]);
    if (lStat.isSymbolicLink() || hStat.dev !== lStat.dev || hStat.ino !== lStat.ino) {
      throw new Error(`WORKSPACE_LANE_UNSAFE_PATCH: destination changed or is a symbolic link (${relPath})`);
    }
    assertTargetStatNoHardlink(hStat, relPath);
    return { handle, stat: hStat };
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
}

async function assertTargetNoHardlink(filePath, relPath) {
  const opened = await openTargetChecked(filePath, relPath);
  if (!opened) return null;
  if (opened.handle) await opened.handle.close().catch(() => {});
  return opened.stat;
}

async function assertNoSymlinkChain(rootDir, relPath, platform = process.platform) {
  const realRoot = await realpath(rootDir);
  const parts = (platform === 'win32' ? relPath.split(/[\\/]+/) : relPath.split('/')).filter(Boolean);
  let cur = realRoot;
  for (const part of parts) {
    cur = join(cur, part);
    const st = await lstat(cur).catch(err => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw new Error(`WORKSPACE_LANE_UNSAFE_PATCH: destination contains symbolic link (${relPath})`);
    }
  }
  const resolved = await canonical(resolve(realRoot, relPath));
  if (!isInside(realRoot, resolved)) {
    throw new Error(`WORKSPACE_PATH_OUTSIDE: target escapes target directory (${relPath})`);
  }
  return resolved;
}

export async function applyUnifiedDiffSafe(targetDir, patchText, { platform = process.platform } = {}) {
  const realTarget = await realpath(targetDir);
  const patches = parseUnifiedDiff(patchText);
  if (String(patchText ?? '').trim() && patches.length === 0) {
    throw new Error('WORKSPACE_LANE_UNSAFE_PATCH: non-empty patch contains no valid diff --git headers');
  }
  const planned = [];

  for (const filePatch of patches) {
    if (filePatch.binary) {
      throw new Error(`WORKSPACE_LANE_UNSAFE_PATCH: binary patch requires git repository target (${filePatch.newPath})`);
    }
    for (const candidateRel of [filePatch.oldPath, filePatch.newPath].filter(Boolean)) {
      const prob = validatePatchRelPath(candidateRel, platform);
      if (prob) throw new Error(`WORKSPACE_LANE_UNSAFE_PATCH: ${prob}`);
    }
    const isTransfer = Boolean((filePatch.isRename || filePatch.isCopy) && filePatch.oldPath && filePatch.newPath && filePatch.oldPath !== filePatch.newPath);
    const relPath = filePatch.isDelete ? filePatch.oldPath : filePatch.newPath;
    const destPath = await assertNoSymlinkChain(realTarget, relPath, platform);
    const srcRelPath = isTransfer ? filePatch.oldPath : relPath;
    const srcPath = isTransfer ? await assertNoSymlinkChain(realTarget, srcRelPath, platform) : destPath;

    let origText = '';
    if (isTransfer) {
      const openedSrc = await openTargetChecked(srcPath, srcRelPath, { fallbackWriteOnly: false });
      if (!openedSrc) {
        const missingErr = new Error(`ENOENT: no such file or directory, open '${srcPath}'`);
        missingErr.code = 'ENOENT';
        throw missingErr;
      }
      try {
        if (!openedSrc.stat.isFile()) {
          throw new Error(`WORKSPACE_LANE_UNSAFE_PATCH: source is not a regular file (${srcRelPath})`);
        }
        origText = await openedSrc.handle.readFile('utf8');
      } finally {
        await openedSrc.handle.close().catch(() => {});
      }
      await assertTargetNoHardlink(destPath, relPath);
      const existingDst = await lstat(destPath).catch(e => (e?.code === 'ENOENT' ? null : Promise.reject(e)));
      if (existingDst) {
        throw new Error(`WORKSPACE_EXISTS: destination already exists in target (${relPath})`);
      }
    } else if (!filePatch.isNew) {
      const opened = await openTargetChecked(destPath, relPath, { fallbackWriteOnly: false });
      if (!opened) {
        const missingErr = new Error(`ENOENT: no such file or directory, open '${destPath}'`);
        missingErr.code = 'ENOENT';
        throw missingErr;
      }
      try {
        if (!opened.stat.isFile()) {
          throw new Error(`WORKSPACE_LANE_UNSAFE_PATCH: target is not a regular file (${relPath})`);
        }
        origText = await opened.handle.readFile('utf8');
      } finally {
        await opened.handle.close().catch(() => {});
      }
    } else {
      await assertTargetNoHardlink(destPath, relPath);
      const existingDst = await lstat(destPath).catch(e => (e?.code === 'ENOENT' ? null : Promise.reject(e)));
      if (existingDst) {
        throw new Error(`WORKSPACE_EXISTS: new file already exists in target (${relPath})`);
      }
    }

    const hadTrailingNewline = origText.endsWith('\n');
    const origLines = origText === '' ? [] : origText.split('\n');
    if (hadTrailingNewline) origLines.pop();

    const outLines = [];
    let cursor = 0;
    let outputTrailingNewline = filePatch.isNew ? true : hadTrailingNewline;

    for (const hunk of filePatch.hunks) {
      const targetIdx = hunk.oldStart === 0 ? 0 : hunk.oldStart - 1;
      if (targetIdx < cursor || targetIdx > origLines.length) {
        throw new Error(`WORKSPACE_LANE_PATCH_CONFLICT: hunk offset mismatch in ${relPath}`);
      }
      while (cursor < targetIdx) outLines.push(origLines[cursor++]);

      for (const item of hunk.lines) {
        if (item.op === ' ') {
          if (origLines[cursor] !== item.text) {
            throw new Error(`WORKSPACE_LANE_PATCH_CONFLICT: context mismatch in ${relPath}`);
          }
          outLines.push(origLines[cursor++]);
        } else if (item.op === '-') {
          if (origLines[cursor] !== item.text) {
            throw new Error(`WORKSPACE_LANE_PATCH_CONFLICT: delete mismatch in ${relPath}`);
          }
          cursor++;
        } else if (item.op === '+') {
          outLines.push(item.text);
          if (item.noNewline) outputTrailingNewline = false;
          else outputTrailingNewline = true;
        }
      }
    }
    while (cursor < origLines.length) outLines.push(origLines[cursor++]);

    const nextText = filePatch.isDelete
      ? null
      : (outLines.length === 0 ? '' : outLines.join('\n') + (outputTrailingNewline ? '\n' : ''));
    planned.push({
      relPath,
      destPath,
      isDelete: filePatch.isDelete,
      isRename: Boolean(isTransfer && filePatch.isRename),
      srcRelPath: isTransfer ? srcRelPath : null,
      srcPath: isTransfer ? srcPath : null,
      nextText,
    });
  }

  const changed = [];
  for (const op of planned) {
    const dest = await assertNoSymlinkChain(realTarget, op.relPath, platform);
    await assertTargetNoHardlink(dest, op.relPath);
    if (op.isDelete) {
      await unlink(op.destPath);
      changed.push(op.relPath);
    } else {
      await mkdir(dirname(op.destPath), { recursive: true });
      const tmp = join(dirname(op.destPath), `.cortico-apply-${randomUUID()}.tmp`);
      await writeFile(tmp, op.nextText, { encoding: 'utf8', mode: 0o644, flag: 'wx' });
      try {
        const rechecked = await assertNoSymlinkChain(realTarget, op.relPath, platform);
        await assertTargetNoHardlink(rechecked, op.relPath);
        if (op.srcPath) {
          const srcChecked = await assertNoSymlinkChain(realTarget, op.srcRelPath, platform);
          await assertTargetNoHardlink(srcChecked, op.srcRelPath);
        }
        await rename(tmp, op.destPath);
      } catch (err) {
        await unlink(tmp).catch(() => {});
        throw err;
      }
      if (op.isRename && op.srcPath) {
        const srcChecked = await assertNoSymlinkChain(realTarget, op.srcRelPath, platform);
        await assertTargetNoHardlink(srcChecked, op.srcRelPath);
        await unlink(op.srcPath);
        changed.push(op.srcRelPath);
      }
      changed.push(op.relPath);
    }
  }
  return { method: 'pure-js', filesChanged: [...new Set(changed)].sort() };
}

function runGitApplyStdin(gitExe, cwd, args, patchText, gitEnv, timeoutMs = 30_000) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(
      gitExe,
      ['--no-optional-locks', '-c', `core.hooksPath=${devNull}`, '-c', 'core.fsmonitor=false', ...args],
      { cwd, env: gitEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    let stdout = '', stderr = '', settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      rejectRun(new Error(`WORKSPACE_LANE_PATCH_CONFLICT: git apply timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.once('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectRun(err);
    });
    child.once('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolveRun({ stdout, stderr });
      else rejectRun(new Error(`WORKSPACE_LANE_PATCH_CONFLICT: git apply failed (code ${code}): ${stderr.trim() || stdout.trim()}`));
    });
    child.stdin.end(patchText, 'utf8');
  });
}

export async function verifyAndApplyBundle({
  laneDir,
  bundleDir,
  targetDir,
  approvedBundleHash,
  humanApproved = false,
  policy,
  allowModeChange = false,
  confirmProtectedPaths = false,
  protectedPaths = [],
  guardedPaths = [],
  guardedExemptPaths = [],
  processEnv = process.env,
  platform = process.platform,
} = {}) {
  if (humanApproved !== true || typeof approvedBundleHash !== 'string' || !approvedBundleHash.trim()) {
    throw new Error('WORKSPACE_LANE_APPROVAL_REQUIRED: humanApproved=true and approvedBundleHash are required');
  }
  if (!targetDir) throw new TypeError('targetDir is required');

  const inspected = await inspectLaneBundle({ laneDir, bundleDir });
  if (!inspected.valid || !hashesEqual(inspected.recomputedBundleHash, approvedBundleHash.trim())) {
    throw new Error(
      `WORKSPACE_LANE_HASH_MISMATCH: bundle hash mismatch (${inspected.mismatchReason || 'approvedBundleHash does not match current bundle'})`,
    );
  }

  const safety = inspectPatchSafety(inspected.patchText, { allowModeChange, platform });
  const manifestPaths = new Set((inspected.manifest.files ?? []).map(f => f.path));
  for (const p of manifestPaths) {
    const prob = validatePatchRelPath(p, platform);
    if (prob) throw new Error(`WORKSPACE_LANE_UNSAFE_PATCH: ${prob}`);
  }
  const allTargets = [...new Set([...safety.targetPaths, ...manifestPaths])].sort();

  const realTarget = await realpath(targetDir);
  const guardedRoots = guardedPaths.filter(Boolean).map(p => realpathNearestSync(resolve(p)));
  const guardedExempts = guardedExemptPaths.filter(Boolean).map(p => realpathNearestSync(resolve(p)));
  const protectedRoots = protectedPaths.filter(Boolean).map(p => realpathNearestSync(resolve(p)));

  const lanePolicy = policy?.forLane?.({
    id: inspected.manifest.laneId,
    root: realTarget,
    network: inspected.manifest.network ?? 'none',
  });

  for (const relPath of allTargets) {
    if (lanePolicy) {
      const dec = lanePolicy.check('apply', relPath, {
        humanApproved: true,
        bundleHash: inspected.recomputedBundleHash,
        approvedBundleHash: approvedBundleHash.trim(),
      });
      if (!dec.allowed) {
        throw new Error(dec.reason ? `${dec.code}: ${dec.reason}` : dec.code);
      }
    }
    const resolvedDest = await assertNoSymlinkChain(realTarget, relPath, platform);
    await assertTargetNoHardlink(resolvedDest, relPath);
    if (isGuardedPath(resolvedDest, guardedRoots, guardedExempts)) {
      throw new Error(`WORKSPACE_DEPLOYMENT_PATH: lane apply target hits guarded deployment path (${relPath})`);
    }
    if (!confirmProtectedPaths && protectedRoots.some(dir => isInside(dir, resolvedDest))) {
      throw new Error(`WORKSPACE_PROTECTED_PATH: lane apply hits protected path (${relPath}); pass --confirm-protected to apply`);
    }
  }

  if (!inspected.patchText.trim()) {
    return {
      applied: true,
      empty: true,
      method: 'noop',
      laneId: inspected.manifest.laneId,
      bundleHash: inspected.recomputedBundleHash,
      filesChanged: [],
      engine: inspected.manifest.engine,
      isolation: inspected.manifest.isolation,
    };
  }
  if (allTargets.length === 0) {
    throw new Error('WORKSPACE_LANE_UNSAFE_PATCH: non-empty patch contains no valid target paths');
  }

  // Re-verify bundle hash and destination hardlinks right before writing to narrow TOCTOU window.
  const preApplyCheck = await inspectLaneBundle({ laneDir, bundleDir });
  if (!preApplyCheck.valid || !hashesEqual(preApplyCheck.recomputedBundleHash, approvedBundleHash.trim())) {
    throw new Error('WORKSPACE_LANE_HASH_MISMATCH: bundle modified before apply');
  }
  for (const relPath of allTargets) {
    const resolvedDest = await assertNoSymlinkChain(realTarget, relPath, platform);
    await assertTargetNoHardlink(resolvedDest, relPath);
  }

  const gitEnv = normalizeSpawnEnv(processEnv, undefined, {
    stripGit: true,
    extra: {
      LC_ALL: 'C',
      LANG: 'C.UTF-8',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_SYSTEM: devNull,
    },
  });
  const gitExe = existsSync(join(realTarget, '.git')) ? await findExecutable('git', gitEnv, false) : null;

  let applyResult;
  if (gitExe) {
    await runGitApplyStdin(gitExe, realTarget, ['apply', '--check', '--whitespace=nowarn', '-'], inspected.patchText, gitEnv);
    await runGitApplyStdin(gitExe, realTarget, ['apply', '--whitespace=nowarn', '-'], inspected.patchText, gitEnv);
    applyResult = { method: 'git-apply', filesChanged: allTargets };
  } else {
    applyResult = await applyUnifiedDiffSafe(realTarget, inspected.patchText, { platform });
  }

  return {
    applied: true,
    empty: false,
    ...applyResult,
    laneId: inspected.manifest.laneId,
    bundleHash: inspected.recomputedBundleHash,
    engine: inspected.manifest.engine,
    isolation: inspected.manifest.isolation,
  };
}
