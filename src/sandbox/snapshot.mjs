import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, readdir, realpath, rm, stat, symlink } from 'node:fs/promises';
import { devNull } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { normalizeSpawnEnv } from '../runtime/env.mjs';
import { canonical, isInside } from '../runtime/paths.mjs';
import { findExecutable } from '../runtime/subagent-adapters.mjs';

const execFileAsync = promisify(execFile);

function makeGitEnv(processEnv = process.env) {
  return normalizeSpawnEnv(processEnv, undefined, {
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
}

async function hasSymlinkParent(rootDir, relPath) {
  const parts = String(relPath).split('/').filter(Boolean);
  let cur = rootDir;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]);
    const pst = await lstat(cur).catch(() => null);
    if (!pst) return 'missing_in_working_tree';
    if (pst.isSymbolicLink()) {
      const target = await canonical(cur).catch(() => null);
      return !target || !isInside(rootDir, target) ? 'symlink_outside_root' : 'parent_symlink';
    }
    if (!pst.isDirectory()) return 'not_directory';
  }
  return null;
}

async function runGit(gitExe, cwd, args, gitEnv, signal) {
  const { stdout = '' } = await execFileAsync(
    gitExe,
    ['--no-optional-locks', '-c', `core.hooksPath=${devNull}`, '-c', 'core.fsmonitor=false', ...args],
    { cwd, env: gitEnv, signal, windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: signal ? 0 : 20_000 },
  );
  return String(stdout);
}

export function isExcludedSnapshotPath(relPath) {
  const parts = String(relPath).split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return 'empty_path';
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === '.git') return 'git_metadata';
    if (lower === 'node_modules') return 'node_modules';
    if (part === '..') return 'path_traversal';
  }
  const base = parts[parts.length - 1];
  if (/^\.env(?:\.|$)/i.test(base)) return 'env_secret_file';
  return null;
}

async function collectPlainFiles(rootDir, currentDir = rootDir, files = [], skipped = []) {
  const entries = await readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(currentDir, entry.name);
    const rel = relative(rootDir, full).split(sep).join('/');
    const excluded = isExcludedSnapshotPath(rel);
    if (excluded) {
      skipped.push({ path: rel, reason: excluded });
      continue;
    }
    if (entry.isDirectory()) {
      await collectPlainFiles(rootDir, full, files, skipped);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      files.push(rel);
    }
  }
  return { files, skipped };
}

export async function createTrackedSnapshot({
  sourceRoot,
  laneWorkDir,
  baselineGitDir,
  processEnv = process.env,
  signal,
} = {}) {
  if (!sourceRoot || !laneWorkDir) throw new TypeError('sourceRoot and laneWorkDir are required');
  const realSource = await realpath(sourceRoot);
  if (!(await stat(realSource)).isDirectory()) {
    throw new Error(`WORKSPACE_CWD_NOT_FOUND: ${sourceRoot}`);
  }
  const gitEnv = makeGitEnv(processEnv);
  const gitExe = await findExecutable('git', gitEnv, false, signal);
  if (!gitExe) {
    throw new Error('WORKSPACE_SANDBOX_GIT_REQUIRED: git binary is required to initialize lane baseline');
  }

  let isGitSource = false;
  let sourceCommit = null;
  let candidateFiles = [];
  const skipped = [];

  try {
    const inside = (await runGit(gitExe, realSource, ['rev-parse', '--is-inside-work-tree'], gitEnv, signal)).trim();
    isGitSource = inside === 'true';
  } catch {
    isGitSource = false;
  }

  if (isGitSource) {
    sourceCommit = await runGit(gitExe, realSource, ['rev-parse', '--verify', '--quiet', 'HEAD'], gitEnv, signal)
      .then(out => out.trim() || null, () => null);
    const zList = await runGit(gitExe, realSource, ['ls-files', '-z', '--', '.'], gitEnv, signal);
    candidateFiles = zList.split('\0').filter(Boolean).map(p => p.split(sep).join('/'));
  } else {
    const walked = await collectPlainFiles(realSource);
    candidateFiles = walked.files;
    skipped.push(...walked.skipped);
  }

  await mkdir(laneWorkDir, { recursive: true, mode: 0o700 });
  const realWork = await realpath(laneWorkDir);
  const copiedFiles = [];

  for (const rel of candidateFiles) {
    signal?.throwIfAborted();
    const excluded = isExcludedSnapshotPath(rel);
    if (excluded) {
      skipped.push({ path: rel, reason: excluded });
      continue;
    }
    const srcPath = resolve(realSource, rel);
    if (!isInside(realSource, srcPath)) {
      skipped.push({ path: rel, reason: 'path_escape' });
      continue;
    }
    const parentProb = await hasSymlinkParent(realSource, rel);
    if (parentProb) {
      skipped.push({ path: rel, reason: parentProb });
      continue;
    }
    const st = await lstat(srcPath).catch(() => null);
    if (!st) {
      skipped.push({ path: rel, reason: 'missing_in_working_tree' });
      continue;
    }
    const realParent = await realpath(dirname(srcPath)).catch(() => null);
    if (!realParent || !isInside(realSource, realParent)) {
      skipped.push({ path: rel, reason: 'symlink_outside_root' });
      continue;
    }
    const dstPath = resolve(realWork, rel);
    if (!isInside(realWork, dstPath)) {
      skipped.push({ path: rel, reason: 'dest_escape' });
      continue;
    }

    if (st.isSymbolicLink()) {
      const targetReal = await canonical(srcPath).catch(() => null);
      if (!targetReal || !isInside(realSource, targetReal)) {
        skipped.push({ path: rel, reason: 'symlink_outside_root' });
        continue;
      }
      const targetRel = relative(realSource, targetReal);
      if (isExcludedSnapshotPath(targetRel)) {
        skipped.push({ path: rel, reason: 'symlink_to_excluded' });
        continue;
      }
      await mkdir(dirname(dstPath), { recursive: true });
      const relLink = relative(dirname(dstPath), resolve(realWork, targetRel));
      if (isAbsolute(relLink) || !isInside(realWork, resolve(dirname(dstPath), relLink))) {
        skipped.push({ path: rel, reason: 'symlink_escape' });
        continue;
      }
      await symlink(relLink, dstPath);
      copiedFiles.push(rel);
      continue;
    }

    if (!st.isFile()) {
      skipped.push({ path: rel, reason: 'not_regular_file' });
      continue;
    }

    await mkdir(dirname(dstPath), { recursive: true });
    await copyFile(srcPath, dstPath, constants.COPYFILE_EXCL).catch(async err => {
      if (err?.code !== 'EEXIST') throw err;
    });
    if (process.platform !== 'win32') {
      // Strip suid/sgid/sticky bits when copying into lane snapshot.
      const safeMode = (st.mode & 0o777) || 0o644;
      await chmod(dstPath, safeMode).catch(() => {});
    }
    copiedFiles.push(rel);
  }

  // Initialize standalone baseline repo inside laneWorkDir (never git worktree).
  await runGit(gitExe, realWork, ['-c', 'init.defaultBranch=main', 'init', '-q'], gitEnv, signal);
  await runGit(gitExe, realWork, ['config', 'core.hooksPath', devNull], gitEnv, signal);
  await runGit(gitExe, realWork, ['config', 'core.fsmonitor', 'false'], gitEnv, signal);
  await runGit(gitExe, realWork, ['config', 'core.autocrlf', 'false'], gitEnv, signal);
  await runGit(gitExe, realWork, ['config', 'user.name', 'Cortico Lane'], gitEnv, signal);
  await runGit(gitExe, realWork, ['config', 'user.email', 'lane@cortico.local'], gitEnv, signal);
  await runGit(gitExe, realWork, ['config', 'commit.gpgsign', 'false'], gitEnv, signal);
  await runGit(gitExe, realWork, ['add', '-A'], gitEnv, signal);
  await runGit(gitExe, realWork, ['commit', '--allow-empty', '-qm', 'lane baseline'], gitEnv, signal);
  const baseCommit = (await runGit(gitExe, realWork, ['rev-parse', 'HEAD'], gitEnv, signal)).trim();

  if (baselineGitDir) {
    await rm(baselineGitDir, { recursive: true, force: true });
    await runGit(gitExe, realWork, ['clone', '--bare', '-q', join(realWork, '.git'), baselineGitDir], gitEnv, signal);
    await runGit(gitExe, baselineGitDir, ['config', 'core.hooksPath', devNull], gitEnv, signal);
    await runGit(gitExe, baselineGitDir, ['config', 'core.fsmonitor', 'false'], gitEnv, signal);
    await runGit(gitExe, baselineGitDir, ['config', 'core.autocrlf', 'false'], gitEnv, signal);
    await runGit(gitExe, baselineGitDir, ['config', 'diff.external', 'false'], gitEnv, signal);
  }

  return {
    laneWorkDir: realWork,
    sourceRoot: realSource,
    isGitSource,
    sourceCommit,
    baseCommit,
    ...(baselineGitDir ? { baselineGitDir } : {}),
    files: copiedFiles,
    fileCount: copiedFiles.length,
    skipped,
  };
}
