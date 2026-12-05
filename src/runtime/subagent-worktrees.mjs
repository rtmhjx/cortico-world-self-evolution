import { execFile } from 'node:child_process';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { devNull } from 'node:os';
import { join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { isInside } from './paths.mjs';

const exec = promisify(execFile);
const samePath = (a, b) => relative(a, b) === '';
const branchFor = id => 'workspace/subagent-' + id;
const splitZ = text => text.split('\0').filter(Boolean);
const exists = path => lstat(path).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; });

export function worktreeTools(git, env, jobsDir) {
  const gitEnv = { ...env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' };
  async function run(cwd, args, signal) {
    if (!git) throw new Error('WORKSPACE_SUBAGENT_GIT_REQUIRED');
    const { stdout } = await exec(git, ['--no-optional-locks', '-c', 'core.hooksPath=' + devNull, ...args], {
      cwd, env: gitEnv, signal, windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: signal ? 0 : 15000,
    });
    return stdout;
  }
  async function managedPath(id, create) {
    const parent = join(await realpath(jobsDir), 'worktrees');
    if (create) await mkdir(parent, { recursive: true, mode: 0o700 });
    if (!samePath(parent, await realpath(parent))) throw new Error('WORKSPACE_SUBAGENT_WORKTREE_OWNERSHIP');
    return join(parent, id);
  }
  async function prepare(id, cwd, isolate, signal, update) {
    // Without Git we cannot tell whether cwd belongs to a checkout. Sharing
    // that directory requires the caller to explicitly opt out of isolation.
    if (!git && isolate !== false) throw new Error('WORKSPACE_SUBAGENT_GIT_REQUIRED: Git is not on PATH');
    let repo;
    if (git) {
      try { repo = await realpath((await run(cwd, ['rev-parse', '--show-toplevel'], signal)).trimEnd()); }
      catch (error) { if (!/not a git repository|must be run in a work tree/i.test(error.stderr)) throw error; }
    }
    if (!repo) {
      if (isolate === true) throw new Error('WORKSPACE_SUBAGENT_GIT_REQUIRED');
      return;
    }
    const branch = (await run(repo, ['branch', '--show-current'], signal)).trimEnd() || null;
    const base = await run(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'], signal)
      .then(out => out.trim(), e => { if (e.code === 1) return null; throw e; });
    if (isolate === false) { update({ repo, base, branch }); return; }
    if (!base) throw new Error('WORKSPACE_SUBAGENT_GIT_HEAD_REQUIRED');
    const worktree = await managedPath(id, true);
    if (await exists(worktree)) throw new Error('WORKSPACE_SUBAGENT_WORKTREE_OWNERSHIP');
    // Persist the intended owner before Git mutates either the directory or ref.
    update({ repo, base, branch: branchFor(id), worktree, cwd: join(worktree, relative(repo, cwd)) });
    await run(repo, ['worktree', 'add', '-b', branchFor(id), '--', worktree, base], signal);
  }
  async function changes({ worktree, repo, base }) {
    if (!base) return {};
    const cwd = worktree ?? repo;
    const paths = [];
    if (isInside(cwd, jobsDir) && !samePath(cwd, jobsDir)) {
      paths.push(':(top,exclude,literal)' + relative(cwd, jobsDir).split(sep).join('/'));
    }
    const diff = ['diff', '--no-ext-diff', '--no-textconv'];
    const [tracked, untracked, stat, head, headBranch] = await Promise.all([
      run(cwd, [...diff, '--name-only', '--no-renames', '-z', base, '--']),
      run(cwd, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...paths]),
      run(cwd, [...diff, '--shortstat', base, '--']),
      run(cwd, ['rev-parse', '--verify', 'HEAD']),
      run(cwd, ['branch', '--show-current']),
    ]);
    const files = [...new Set([...splitZ(tracked), ...splitZ(untracked)])].sort();
    return { changedFiles: files.slice(0, 100), changedFileCount: files.length, diffShortstat: stat.trim(),
      head: head.trim(), headBranch: headBranch.trimEnd() || null };
  }
  async function cleanup(id, { worktree, repo, base, branch }) {
    const expected = await managedPath(id, false);
    const refuse = () => { throw new Error('WORKSPACE_SUBAGENT_WORKTREE_OWNERSHIP'); };
    if (!samePath(expected, worktree) || branch !== branchFor(id)) refuse();
    const trees = (await run(repo, ['worktree', 'list', '--porcelain', '-z'])).split('\0\0');
    const fields = trees.map(splitZ).find(([path]) => path?.startsWith('worktree ') && samePath(path.slice(9), expected));
    if (fields || await exists(expected)) {
      if (!fields?.includes('branch refs/heads/' + branch) || !samePath(await realpath(expected), expected)) refuse();
      const common = async cwd => realpath((await run(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trimEnd());
      const top = (await run(expected, ['rev-parse', '--show-toplevel'])).trimEnd();
      if (!samePath(top, expected) || !samePath(await common(expected), await common(repo))) refuse();
      if (await run(expected, ['status', '--porcelain=v1', '-z', '--ignored', '--untracked-files=all'])) {
        throw new Error('WORKSPACE_SUBAGENT_WORKTREE_DIRTY');
      }
      await run(repo, ['worktree', 'remove', '--', expected]);
    }
    const tip = await run(repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch])
      .then(out => out.trim(), e => { if (e.code === 1) return null; throw e; });
    // Keep any commits the agent made. Git also checks other worktrees and merge state.
    const removed = tip === base && await run(repo, ['branch', '-d', '--', branch]).then(() => true, () => false);
    return { cleaned: true, branchRetained: Boolean(tip && !removed) };
  }
  return { prepare, changes, cleanup };
}
