import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { devNull } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { isInside } from './paths.mjs';
import { executeCommand } from './process.mjs';

const exec = promisify(execFile);
const samePath = (a, b) => relative(a, b) === '';
const branchFor = id => 'workspace/subagent-' + id;
const splitZ = text => text.split('\0').filter(Boolean);
const exists = path => lstat(path).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; });
const refuse = () => { throw new Error('WORKSPACE_SUBAGENT_WORKTREE_OWNERSHIP'); };

export function worktreeTools(git, env, jobsDir, gate) {
  const gitEnv = { ...env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' };
  const gitArgs = ['--no-optional-locks', '-c', 'core.hooksPath=' + devNull];
  async function run(cwd, args, signal) {
    if (!git) throw new Error('WORKSPACE_SUBAGENT_GIT_REQUIRED');
    const { stdout } = await exec(git, [...gitArgs, ...args], {
      cwd, env: gitEnv, signal, windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: signal ? 0 : 15000,
    });
    return stdout;
  }
  async function changeWorktree(cwd, args, signal) {
    const result = await executeCommand([git, ...gitArgs, 'worktree', ...args], { cwd, processEnv: gitEnv,
      beforeSpawn: gate, ownProcessTree: true, isolateScope: false, timeoutMs: signal ? undefined : 15000, signal });
    signal?.throwIfAborted();
    if (result.code !== 0 || result.reason) throw new Error(result.output.trim() || result.diagnostic || 'Git worktree operation failed');
  }
  async function managedPath(id, create) {
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(id)) refuse();
    const parent = join(await realpath(jobsDir), 'worktrees');
    if (create) {
      gate();
      await mkdir(parent, { recursive: true, mode: 0o700 });
    }
    if (!samePath(parent, await realpath(parent))) refuse();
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
    if (!isInside(repo, cwd)) refuse();
    const branch = (await run(repo, ['branch', '--show-current'], signal)).trimEnd() || null;
    const base = await run(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'], signal)
      .then(out => out.trim(), e => { if (e.code === 1) return null; throw e; });
    if (isolate === false) { update({ repo, base, branch }); return; }
    if (!base) throw new Error('WORKSPACE_SUBAGENT_GIT_HEAD_REQUIRED');
    const worktree = await managedPath(id, true);
    if (await exists(worktree)) refuse();
    gate();
    const agentCwd = join(worktree, relative(repo, cwd));
    // Persist the intended owner before Git mutates either the directory or ref.
    update({ repo, base, branch: branchFor(id), worktree, cwd: agentCwd });
    await changeWorktree(repo, ['add', '-b', branchFor(id), '--', worktree, base], signal);
    // The directory in HEAD may be a link even when it was a directory in the caller's checkout.
    const actualCwd = await realpath(agentCwd);
    if (!samePath(worktree, await realpath(worktree)) || !isInside(worktree, actualCwd)) refuse();
    if (!samePath(actualCwd, agentCwd)) update({ cwd: actualCwd });
  }
  async function changes({ worktree, repo, base }) {
    if (!base) return {};
    const cwd = worktree ?? repo;
    if (worktree && !samePath(worktree, await realpath(worktree))) refuse();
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
    if (!samePath(expected, worktree) || branch !== branchFor(id)) refuse();
    const list = async () => (await run(repo, ['worktree', 'list', '--porcelain', '-z'])).split('\0\0').map(splitZ);
    const ref = 'refs/heads/' + branch;
    const fields = (await list()).find(([path]) => path?.startsWith('worktree ') && samePath(path.slice(9), expected));
    if (fields || await exists(expected)) {
      if (!fields?.includes('branch ' + ref) || !samePath(await realpath(expected), expected)) refuse();
      const common = async cwd => realpath((await run(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trimEnd());
      const top = (await run(expected, ['rev-parse', '--show-toplevel'])).trimEnd();
      if (!samePath(top, expected) || !samePath(await common(expected), await common(repo))) refuse();
      const gitFile = join(expected, '.git');
      if (!(await lstat(gitFile)).isFile()) refuse();
      const admin = (await run(expected, ['rev-parse', '--absolute-git-dir'])).trimEnd();
      const backlink = (await readFile(join(admin, 'gitdir'), 'utf8')).trimEnd();
      if (!samePath(resolve(admin, backlink), gitFile)) refuse();
      if (await run(expected, ['status', '--porcelain=v1', '-z', '--ignored', '--untracked-files=all'])) {
        throw new Error('WORKSPACE_SUBAGENT_WORKTREE_DIRTY');
      }
      if (!samePath(await realpath(expected), expected)) refuse();
      await changeWorktree(repo, ['remove', '--', expected]);
    }
    const tip = await run(repo, ['rev-parse', '--verify', '--quiet', ref])
      .then(out => out.trim(), e => { if (e.code === 1) return null; throw e; });
    if (!fields || !tip || tip !== base) {
      return { cleaned: true, branchRetained: Boolean(tip) };
    }
    const merged = await run(repo, ['merge-base', '--is-ancestor', base, 'HEAD']).then(() => true, () => false);
    if (!merged || (await list()).some(tree => tree.includes('branch ' + ref))) return { cleaned: true, branchRetained: true };
    gate();
    // Git compares and deletes in one ref transaction. A concurrent commit keeps its branch.
    const removed = await run(repo, ['update-ref', '--no-deref', '-d', ref, base]).then(() => true, () => false);
    return { cleaned: true, branchRetained: !removed };
  }
  return { prepare, changes, cleanup };
}
