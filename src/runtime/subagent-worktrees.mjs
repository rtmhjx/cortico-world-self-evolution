import { execFile } from 'node:child_process';
import { lstat, mkdir, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { devNull } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { LIMITS } from '../config.mjs';
import { normalizeSpawnEnv } from './env.mjs';
import { canonical, isInside, requireDirectory, samePath } from './paths.mjs';
import { executeCommand } from './process.mjs';

const exec = promisify(execFile);
const UUID_RE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const branchFor = id => 'workspace/subagent-' + id;
const splitZ = text => text.split('\0').filter(Boolean);
const statEntry = path => lstat(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
const refuse = () => { throw new Error('WORKSPACE_SUBAGENT_WORKTREE_OWNERSHIP'); };

export function worktreeTools(git, env, jobsDir, gate) {
  const gitEnv = normalizeSpawnEnv(env, undefined, { extra: { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' } });
  const gitArgs = ['--no-optional-locks', '-c', 'core.hooksPath=' + devNull];

  async function run(cwd, args, signal) {
    if (!git) throw new Error('WORKSPACE_SUBAGENT_GIT_REQUIRED');
    const { stdout } = await exec(git, [...gitArgs, ...args], {
      cwd, env: gitEnv, signal, windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: signal ? 0 : 15000,
    });
    return stdout;
  }

  const revParse = (cwd, args, signal) => run(cwd, ['rev-parse', ...args], signal).then(out => out.trimEnd());
  const commonGitDir = (cwd, signal) => revParse(cwd, ['--path-format=absolute', '--git-common-dir'], signal).then(canonical);

  async function changeWorktree(cwd, args, signal, checkGate = gate) {
    const result = await executeCommand([git, ...gitArgs, 'worktree', ...args], {
      cwd, processEnv: gitEnv, beforeSpawn: checkGate ?? undefined, ownProcessTree: true, isolateScope: false,
      timeoutMs: signal ? undefined : 15000, signal,
    });
    signal?.throwIfAborted();
    if (result.code !== 0 || result.reason) throw new Error(result.output.trim() || result.diagnostic || 'Git worktree operation failed');
  }

  async function managedPath(id, create) {
    if (!UUID_RE.test(id)) refuse();
    const parent = join(await realpath(jobsDir), 'worktrees');
    if (create) {
      gate();
      await mkdir(parent, { recursive: true, mode: 0o700 });
    }
    const resolvedParent = create ? await realpath(parent) : await canonical(parent);
    if (!samePath(parent, resolvedParent)) refuse();
    return join(parent, id);
  }

  async function listWorktrees(repo, signal) {
    return (await run(repo, ['worktree', 'list', '--porcelain', '-z'], signal)).split('\0\0').map(splitZ);
  }

  async function findWorktree(repo, expected, signal) {
    for (const fields of await listWorktrees(repo, signal)) {
      const entry = fields[0];
      if (entry?.startsWith('worktree ') && samePath(await canonical(entry.slice(9)), expected)) return fields;
    }
    return undefined;
  }

  async function assertOwnedWorktree(expected, repo, ref, { fields, skipDirtyCheck = false, allowUnbound = false, signal } = {}) {
    const hasBranch = fields?.includes('branch ' + ref);
    const otherBranch = fields?.some(f => f.startsWith('branch ') && f !== 'branch ' + ref);
    if (!fields || otherBranch || (!hasBranch && !allowUnbound) || !samePath(await canonical(expected), expected)) refuse();
    const [top, commonExpected, commonRepo] = await Promise.all([
      revParse(expected, ['--show-toplevel'], signal).then(canonical),
      commonGitDir(expected, signal),
      commonGitDir(repo, signal),
    ]);
    if (!samePath(top, expected) || !samePath(commonExpected, commonRepo)) refuse();
    const gitFile = join(expected, '.git');
    if (!(await statEntry(gitFile))?.isFile()) refuse();
    const admin = await revParse(expected, ['--absolute-git-dir'], signal).then(canonical);
    const backlink = (await readFile(join(admin, 'gitdir'), 'utf8')).trimEnd();
    if (!samePath(await canonical(resolve(admin, backlink)), gitFile)) refuse();
    if (!skipDirtyCheck && await run(expected, ['status', '--porcelain=v1', '-z', '--ignored', '--untracked-files=all'], signal)) {
      throw new Error('WORKSPACE_SUBAGENT_WORKTREE_DIRTY');
    }
    if (!samePath(await canonical(expected), expected)) refuse();
  }

  async function unlockInitializing(repo, id, signal) {
    const lockFile = join(await commonGitDir(repo, signal), 'worktrees', id, 'locked');
    const content = await readFile(lockFile, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (content !== null && content.trim() === 'initializing') {
      await rm(lockFile, { force: true });
    }
  }

  async function removeIncompleteDir(repo, expected, worktreePrepared, signal, id) {
    const gitEntry = await statEntry(join(expected, '.git'));
    if (gitEntry) {
      if (!gitEntry.isFile() || worktreePrepared !== false) refuse();
      const pointer = (await readFile(join(expected, '.git'), 'utf8')).trim();
      const match = /^gitdir:\s*(.+)$/i.exec(pointer);
      if (!match) refuse();
      const adminRoot = await canonical(join(await commonGitDir(repo, signal), 'worktrees'));
      if (!isInside(adminRoot, await canonical(resolve(expected, match[1])))) refuse();
    } else if (worktreePrepared !== false && (await readdir(expected)).length > 0) {
      refuse();
    }
    if (worktreePrepared === false && id) await unlockInitializing(repo, id, signal);
    await run(repo, ['worktree', 'prune'], signal);
    await rm(expected, { recursive: true, force: true });
  }

  async function retainOrDeleteBranch(repo, ref, base) {
    const tip = await run(repo, ['rev-parse', '--verify', '--quiet', ref])
      .then(out => out.trim(), e => { if (e.code === 1) return null; throw e; });
    if (!tip || tip !== base) return Boolean(tip);
    const merged = await run(repo, ['merge-base', '--is-ancestor', base, 'HEAD']).then(() => true, () => false);
    if (!merged || (await listWorktrees(repo)).some(tree => tree.includes('branch ' + ref))) return true;
    // Git compares and deletes in one ref transaction. A concurrent commit keeps its branch.
    const removed = await run(repo, ['update-ref', '--no-deref', '-d', ref, base]).then(() => true, () => false);
    return !removed;
  }

  async function rollbackPrepared(repo, worktree, refBranch, base, id) {
    const ref = 'refs/heads/' + refBranch;
    const st = await statEntry(worktree);
    if (st && (st.isSymbolicLink() || !st.isDirectory() || !samePath(await canonical(worktree), worktree))) return false;
    try {
      if (st) {
        const fields = await findWorktree(repo, worktree);
        if (fields) {
          if (!(await statEntry(join(worktree, '.git')))) {
            await removeIncompleteDir(repo, worktree, false, undefined, id);
          } else {
            await assertOwnedWorktree(worktree, repo, ref, { fields, skipDirtyCheck: true, allowUnbound: true });
            await changeWorktree(repo, ['remove', '--force', '--force', '--', worktree], undefined, null);
          }
        } else {
          await removeIncompleteDir(repo, worktree, false, undefined, id);
        }
      } else {
        if (id) await unlockInitializing(repo, id).catch(() => {});
        await run(repo, ['worktree', 'prune']).catch(() => {});
      }
      await retainOrDeleteBranch(repo, ref, base);
      return !(await statEntry(worktree));
    } catch {
      return false;
    }
  }

  async function prepare(id, cwd, isolate, signal, update) {
    // Without Git we cannot tell whether cwd belongs to a checkout. Sharing
    // that directory requires the caller to explicitly opt out of isolation.
    if (!git && isolate !== false) throw new Error('WORKSPACE_SUBAGENT_GIT_REQUIRED: Git is not on PATH');
    let repo;
    if (git) {
      try { repo = await realpath(await revParse(cwd, ['--show-toplevel'], signal)); }
      catch (error) { if (!/not a git repository|must be run in a work tree/i.test(error.stderr)) throw error; }
    }
    if (!repo) {
      if (isolate === true) throw new Error('WORKSPACE_SUBAGENT_GIT_REQUIRED');
      return;
    }
    if (!isInside(repo, cwd)) refuse();
    const branch = (await run(repo, ['branch', '--show-current'], signal)).trimEnd() || null;
    const base = await run(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'], signal)
      .then(out => out.trim(), e => { if (e.code === 1) return null; throw e; });
    if (isolate === false) { update({ repo, base, branch }); return; }
    if (!base) throw new Error('WORKSPACE_SUBAGENT_GIT_HEAD_REQUIRED');

    const worktree = await managedPath(id, true);
    if (await statEntry(worktree)) refuse();
    gate();
    const relCwd = relative(repo, cwd);
    const agentCwd = join(worktree, relCwd);
    const refBranch = branchFor(id);
    // Persist the intended owner before Git mutates either the directory or ref.
    update({ repo, base, branch: refBranch, worktree, cwd: agentCwd, worktreePrepared: false });

    try {
      await changeWorktree(repo, ['add', '-b', refBranch, '--', worktree, base], signal);
      try { await requireDirectory(agentCwd); }
      catch (error) {
        if (error?.message?.startsWith('WORKSPACE_CWD_NOT_FOUND')) {
          throw new Error(
            `WORKSPACE_SUBAGENT_CWD_NOT_IN_HEAD: ${relCwd || '.'} does not exist in HEAD; commit it first or set isolateWorktree: false.`,
            { cause: error },
          );
        }
        throw error;
      }
      // The directory in HEAD may be a link even when it was a directory in the caller's checkout.
      const actualCwd = await realpath(agentCwd);
      if (!samePath(worktree, await realpath(worktree)) || !isInside(worktree, actualCwd)) refuse();
      update({ worktreePrepared: true, ...(!samePath(actualCwd, agentCwd) && { cwd: actualCwd }) });
    } catch (error) {
      if (await rollbackPrepared(repo, worktree, refBranch, base, id)) {
        update({ worktree: null, branch: null, cwd, worktreePrepared: false, cleaned: true });
      }
      throw error;
    }
  }

  async function changes({ worktree, repo, base }) {
    if (!base) return {};
    const cwd = worktree ?? repo;
    if (worktree && !samePath(worktree, await canonical(worktree))) refuse();
    const realJobs = await canonical(jobsDir);
    const paths = [];
    if (isInside(cwd, realJobs) && !samePath(cwd, realJobs)) {
      paths.push(':(top,exclude,literal)' + relative(cwd, realJobs).split(sep).join('/'));
    }
    const diff = ['diff', '--no-ext-diff', '--no-textconv'];
    const [tracked, untracked, statOut, head, headBranch] = await Promise.all([
      run(cwd, [...diff, '--name-only', '--no-renames', '-z', base, '--']),
      run(cwd, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...paths]),
      run(cwd, [...diff, '--shortstat', base, '--']),
      revParse(cwd, ['--verify', 'HEAD']),
      run(cwd, ['branch', '--show-current']),
    ]);
    const files = [...new Set([...splitZ(tracked), ...splitZ(untracked)])].sort();
    return {
      changedFiles: files.slice(0, LIMITS.changedFilesMax),
      changedFileCount: files.length,
      diffShortstat: statOut.trim(),
      head: head.trim(),
      headBranch: headBranch.trimEnd() || null,
    };
  }

  async function cleanup(id, { worktree, repo, base, branch, worktreePrepared }, signal) {
    const expected = await managedPath(id, false);
    if (!samePath(expected, worktree) || branch !== branchFor(id)) refuse();
    const realRepo = await canonical(repo);
    const ref = 'refs/heads/' + branch;
    const fields = await findWorktree(realRepo, expected, signal);
    const dirStat = await statEntry(expected);
    if (dirStat && (dirStat.isSymbolicLink() || !dirStat.isDirectory() || !samePath(await canonical(expected), expected))) {
      refuse();
    }
    if (fields && dirStat) {
      const missingGitFile = worktreePrepared === false && !(await statEntry(join(expected, '.git')));
      if (missingGitFile) {
        gate();
        await removeIncompleteDir(realRepo, expected, worktreePrepared, signal, id);
      } else {
        await assertOwnedWorktree(expected, realRepo, ref, {
          fields, skipDirtyCheck: worktreePrepared === false, allowUnbound: worktreePrepared === false, signal,
        });
        await changeWorktree(realRepo, ['remove', ...(worktreePrepared === false ? ['--force', '--force'] : []), '--', expected], signal);
      }
    } else if (fields) {
      gate();
      if (worktreePrepared === false) await unlockInitializing(realRepo, id, signal);
      await run(realRepo, ['worktree', 'prune'], signal);
    } else if (dirStat) {
      gate();
      await removeIncompleteDir(realRepo, expected, worktreePrepared, signal, id);
    }
    return { cleaned: true, branchRetained: await retainOrDeleteBranch(realRepo, ref, base).catch(() => true) };
  }

  return { prepare, changes, cleanup };
}
