import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { devNull } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openWorkspace } from '../src/runtime/index.mjs';
import {
  applyUnifiedDiffSafe,
  buildSandboxSpawnSpec,
  DEFAULT_BWRAP_RLIMITS,
  detectSandboxEngines,
  inspectPatchSafety,
  LaneManager,
  parseProcSelfLimits,
  resolveSandboxRlimits,
  RunnerClient,
  verifyAndApplyBundle,
} from '../src/sandbox/index.mjs';
import { tempArea } from '../test-support/workspace.mjs';

const execFileAsync = promisify(execFile);
const runnerPath = fileURLToPath(new URL('../src/sandbox/lane-runner.mjs', import.meta.url));
const versionOf = st => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;

const git = (cwd, ...args) => execFileSync('git', [
  '-c', 'user.name=Dev User',
  '-c', 'user.email=devuser@example.invalid',
  '-c', 'commit.gpgsign=false',
  '-c', `core.hooksPath=${devNull}`,
  ...args,
], { cwd, encoding: 'utf8', windowsHide: true }).trim();

test('T-hardlink-1: restricted mode rejects multi-hardlink regular files on read/edit/write while preserving dirs and danger-full-access', async t => {
  const { root, after } = tempArea(t);
  const wsDir = join(root, 'ws');
  const outsideFile = join(root, 'outside-secret.txt');
  mkdirSync(join(wsDir, 'sub'), { recursive: true });
  writeFileSync(outsideFile, 'HOST_SECRET_DATA\n', 'utf8');
  writeFileSync(join(wsDir, 'normal.txt'), 'single-link\n', 'utf8');
  writeFileSync(join(wsDir, 'sub', 'item.txt'), 'nested\n', 'utf8');

  const aliasPath = join(wsDir, 'alias.txt');
  linkSync(outsideFile, aliasPath);
  const aliasVersion = versionOf(statSync(aliasPath, { bigint: true }));

  const restricted = await openWorkspace({
    root: wsDir,
    mode: 'workspace-write',
    permissions: ['read', 'write'],
  });
  after(() => restricted.dispose());
  const rRead = args => restricted.handlers.get('workspace_read')(args).then(JSON.parse);
  const rEdit = args => restricted.handlers.get('workspace_edit')(args).then(JSON.parse);
  const rWrite = args => restricted.handlers.get('workspace_write')(args).then(JSON.parse);

  // Regular single-link file & directory (nlink >= 2) both work in restricted mode.
  assert.equal((await rRead({ path: 'normal.txt' })).text, 'single-link\n');
  const dirListing = await rRead({ path: 'sub' });
  assert.equal(dirListing.type, 'directory');
  assert.deepEqual(dirListing.entries, ['item.txt']);

  // Multi-hardlink file is blocked on read, edit, and overwrite write.
  await assert.rejects(rRead({ path: 'alias.txt' }), /WORKSPACE_HARDLINK_DENIED.*nlink=2/);
  await assert.rejects(
    rEdit({ path: 'alias.txt', version: aliasVersion, edits: [{ oldString: 'HOST_SECRET_DATA', newString: 'PWNED' }] }),
    /WORKSPACE_HARDLINK_DENIED/,
  );
  await assert.rejects(
    rWrite({ path: 'alias.txt', version: aliasVersion, text: 'overwritten\n' }),
    /WORKSPACE_HARDLINK_DENIED/,
  );
  // Write without version on an existing multi-hardlink file fails safely with WORKSPACE_EXISTS.
  await assert.rejects(
    rWrite({ path: 'alias.txt', text: 'overwritten\n' }),
    /WORKSPACE_EXISTS/,
  );
  assert.equal(readFileSync(outsideFile, 'utf8'), 'HOST_SECRET_DATA\n');

  // danger-full-access (unrestricted) must not block multi-hardlink files.
  const full = await openWorkspace({
    root: wsDir,
    mode: 'danger-full-access',
    permissions: ['read', 'write'],
  });
  after(() => full.dispose());
  const uRead = args => full.handlers.get('workspace_read')(args).then(JSON.parse);
  const uEdit = args => full.handlers.get('workspace_edit')(args).then(JSON.parse);
  const uWrite = args => full.handlers.get('workspace_write')(args).then(JSON.parse);

  const readUnrestricted = await uRead({ path: 'alias.txt' });
  assert.equal(readUnrestricted.text, 'HOST_SECRET_DATA\n');
  const edited = await uEdit({
    path: 'alias.txt',
    version: readUnrestricted.version,
    edits: [{ oldString: 'HOST_SECRET_DATA', newString: 'UPDATED_DATA' }],
  });
  assert.equal(edited.replacements, 1);
  const replaced = await uWrite({
    path: 'alias.txt',
    version: edited.version,
    text: 'FINAL_DATA\n',
  });
  assert.equal(replaced.created, false);
  assert.equal(readFileSync(aliasPath, 'utf8'), 'FINAL_DATA\n');
});

test('T-hardlink-2: lane-runner rejects multi-hardlink regular files on read/edit/write while preserving directory list', async t => {
  const { root } = tempArea(t);
  const workDir = join(root, 'work');
  const homeDir = join(root, 'home');
  const outsideFile = join(root, 'outside.txt');
  mkdirSync(join(workDir, 'sub'), { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(outsideFile, 'lane-outside\n', 'utf8');
  writeFileSync(join(workDir, 'ok.txt'), 'ok\n', 'utf8');
  writeFileSync(join(workDir, 'sub', 'nested.txt'), 'nested\n', 'utf8');
  linkSync(outsideFile, join(workDir, 'hardlink.txt'));

  const spec = buildSandboxSpawnSpec('weak-node-permission', {
    laneDir: workDir,
    homeDir,
    runnerPath,
  });
  const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ['pipe', 'pipe', 'pipe'] });
  const client = new RunnerClient(child);
  t.after(() => client.kill());

  assert.deepEqual((await client.list('sub')).entries, ['nested.txt']);
  assert.equal((await client.read({ path: 'ok.txt' })).text, 'ok\n');

  await assert.rejects(client.read({ path: 'hardlink.txt' }), /WORKSPACE_HARDLINK_DENIED/);
  await assert.rejects(
    client.edit({ path: 'hardlink.txt', edits: [{ oldString: 'lane-outside', newString: 'pwn' }] }),
    /WORKSPACE_HARDLINK_DENIED/,
  );
  await assert.rejects(
    client.write({ path: 'hardlink.txt', text: 'pwn\n' }),
    /WORKSPACE_HARDLINK_DENIED/,
  );
  assert.equal(readFileSync(outsideFile, 'utf8'), 'lane-outside\n');

  await client.shutdown();
});

test('T-hardlink-3: Apply Gate rejects multi-hardlink targets on both plain-dir and git-apply paths', async t => {
  const { root } = tempArea(t);
  const srcDir = join(root, 'src');
  const plainTarget = join(root, 'plain-target');
  const gitTarget = join(root, 'git-target');
  const protectedOutside = join(root, 'protected-outside.txt');
  const lanesDir = join(root, 'lanes');

  for (const dir of [srcDir, plainTarget, gitTarget]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(srcDir, 'config.txt'), 'v1\n', 'utf8');
  writeFileSync(protectedOutside, 'PROTECTED_V1\n', 'utf8');

  // Produce a legitimate lane bundle modifying config.txt -> v2.
  const manager = new LaneManager({ lanesDir, allowWeakFallback: true, preferredEngine: 'weak' });
  const laneRes = await manager.runLane({
    sourceRoot: srcDir,
    operations: async client => {
      await client.edit({ path: 'config.txt', edits: [{ oldString: 'v1', newString: 'v2' }] });
    },
  });
  const laneDir = manager.laneDir(laneRes.laneId);

  // Plant multi-hardlink target file inside plainTarget and gitTarget.
  linkSync(protectedOutside, join(plainTarget, 'config.txt'));
  writeFileSync(join(gitTarget, 'init.txt'), 'base\n', 'utf8');
  git(gitTarget, 'init', '-q', '-b', 'main');
  git(gitTarget, 'add', 'init.txt');
  git(gitTarget, 'commit', '-qm', 'init');
  linkSync(protectedOutside, join(gitTarget, 'config.txt'));

  await assert.rejects(
    verifyAndApplyBundle({
      laneDir,
      targetDir: plainTarget,
      approvedBundleHash: laneRes.bundleHash,
      humanApproved: true,
    }),
    /WORKSPACE_HARDLINK_DENIED/,
  );

  await assert.rejects(
    verifyAndApplyBundle({
      laneDir,
      targetDir: gitTarget,
      approvedBundleHash: laneRes.bundleHash,
      humanApproved: true,
    }),
    /WORKSPACE_HARDLINK_DENIED/,
  );

  // Direct applyUnifiedDiffSafe must also reject multi-hardlink target.
  const patchText = readFileSync(join(laneDir, 'bundle', 'patch.diff'), 'utf8');
  await assert.rejects(
    applyUnifiedDiffSafe(plainTarget, patchText),
    /WORKSPACE_HARDLINK_DENIED/,
  );
  assert.equal(readFileSync(protectedOutside, 'utf8'), 'PROTECTED_V1\n');
});

test('T-rlimit-1: buildSandboxSpawnSpec validates rlimits, applies defaults, clamps to host hard limits, and falls back to POSIX sh ulimit', () => {
  assert.deepEqual(DEFAULT_BWRAP_RLIMITS, {
    coreBytes: 0,
    cpuSeconds: 300,
    fsizeBytes: 128 * 1024 * 1024,
    nofile: 1024,
    nproc: 128,
  });

  // Valid defaults + clamping to host hard limits.
  const clamped = buildSandboxSpawnSpec('bwrap', {
    laneDir: '/tmp/lane/work',
    runnerPath: '/repo/src/sandbox/lane-runner.mjs',
    platform: 'linux',
    prlimitPath: '/usr/bin/prlimit',
    hostHardLimits: { nofile: 512, nproc: 64 },
  });
  assert.equal(clamped.rlimitApplied, true);
  assert.equal(clamped.rlimitMethod, 'prlimit');
  assert.deepEqual(clamped.rlimits, {
    coreBytes: 0,
    cpuSeconds: 300,
    fsizeBytes: 128 * 1024 * 1024,
    nofile: 512,
    nproc: 64,
  });
  assert.ok(!clamped.args.some(a => a.startsWith('--as=')));

  // Alpine / prlimit-missing fallback uses static POSIX /bin/sh ulimit wrapper.
  const shFallback = buildSandboxSpawnSpec('bwrap', {
    laneDir: '/tmp/lane/work',
    runnerPath: '/repo/src/sandbox/lane-runner.mjs',
    platform: 'linux',
    prlimitPath: null,
    rlimits: { cpuSeconds: 90, fsizeBytes: 2_097_152, nofile: 256, nproc: 48 },
    hostHardLimits: {},
  });
  assert.equal(shFallback.rlimitApplied, true);
  assert.equal(shFallback.rlimitMethod, 'posix-sh-ulimit');
  assert.deepEqual(shFallback.rlimits, {
    coreBytes: 0,
    cpuSeconds: 90,
    fsizeBytes: 2_097_152,
    nofile: 256,
    nproc: 48,
  });
  const dashDashIdx = shFallback.args.indexOf('--');
  assert.notEqual(dashDashIdx, -1);
  assert.equal(shFallback.args[dashDashIdx + 1], '/bin/sh');
  assert.equal(shFallback.args[dashDashIdx + 2], '-c');
  assert.equal(shFallback.args[dashDashIdx + 4], 'cortico-rlimit');
  assert.deepEqual(shFallback.args.slice(dashDashIdx + 5, dashDashIdx + 10), ['90', '2097152', '4096', '256', '48']);

  // Parse /proc/self/limits format accurately.
  const parsed = parseProcSelfLimits([
    'Limit                     Soft Limit           Hard Limit           Units',
    'Max cpu time              unlimited            3600                 seconds',
    'Max file size             unlimited            unlimited            bytes',
    'Max open files            1024                 4096                 files',
    'Max processes             64                   128                  processes',
  ].join('\n'));
  assert.deepEqual(parsed, { cpuSeconds: 3600, nofile: 4096, nproc: 128 });

  // Reject invalid / injection-shaped rlimit parameters.
  for (const badSpec of [
    { rlimits: null },
    { rlimits: [] },
    { coreBytes: 1024 },
    { rlimits: { coreBytes: -1 } },
    { cpuSeconds: 0 },
    { cpuSeconds: -5 },
    { cpuSeconds: 1.5 },
    { cpuSeconds: '100; id' },
    { cpuSeconds: 999_999 },
    { fsizeBytes: 511 },
    { fsizeBytes: Number.NaN },
    { nofile: 8 },
    { nofile: Infinity },
    { nproc: 0 },
    { nproc: 100_000 },
    { prlimitPath: 'relative/prlimit' },
    { prlimitPath: '/usr/bin/prlimit --evil' },
  ]) {
    assert.throws(
      () => buildSandboxSpawnSpec('bwrap', { laneDir: '/tmp/lane/work', ...badSpec }),
      /WORKSPACE_SANDBOX_UNSAFE_LIMIT/,
    );
  }
  assert.throws(() => resolveSandboxRlimits({ rlimits: { nproc: '64' } }), /WORKSPACE_SANDBOX_UNSAFE_LIMIT/);
});

test('T-rlimit-2: POSIX sh ulimit fallback enforces core=0, nofile, cpu, and kernel FSIZE limit without prlimit', { skip: process.platform !== 'linux' }, async t => {
  const { root } = tempArea(t);
  const targetFile = join(root, 'oversize.bin');
  const spec = buildSandboxSpawnSpec('bwrap', {
    laneDir: root,
    platform: 'linux',
    prlimitPath: null,
    command: process.execPath,
    args: [
      '-e',
      `const fs = require("node:fs"); try { fs.writeFileSync(${JSON.stringify(targetFile)}, Buffer.alloc(2 * 1024 * 1024, 0x41)); process.exit(2); } catch (e) { process.stdout.write(e.code); }`,
    ],
    // Outside a user namespace Linux counts host UID threads against nproc, so keep nproc high for host Node test.
    rlimits: { cpuSeconds: 60, fsizeBytes: 524_288, nofile: 256, nproc: 65_536 },
  });
  const dashDashIdx = spec.args.indexOf('--');
  const wrapperArgv = spec.args.slice(dashDashIdx + 1);
  // Strip PATH to ensure posix-sh-ulimit branch works even when prlimit is unreachable.
  const res = await execFileAsync(wrapperArgv[0], wrapperArgv.slice(1), {
    cwd: root,
    env: { PATH: '/nonexistent' },
    encoding: 'utf8',
    timeout: 5000,
    killSignal: 'SIGKILL',
  });
  assert.equal(res.stdout, 'EFBIG');
});

test('T-rlimit-3: real bwrap sandbox lane starts Node 24 lane-runner cleanly over JSON-RPC and enforces kernel rlimits', { skip: process.platform !== 'linux' }, async t => {
  const probe = await detectSandboxEngines();
  if (!probe.engines.bwrap?.available) {
    t.skip(`bwrap unavailable on this host: ${probe.engines.bwrap?.reason || 'unknown'}`);
    return;
  }

  const { root } = tempArea(t);
  const srcDir = join(root, 'src');
  const lanesDir = join(root, 'lanes');
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(join(srcDir, 'app.mjs'), 'export const value = 1;\n', 'utf8');

  const manager = new LaneManager({
    lanesDir,
    preferredEngine: 'bwrap',
    rlimits: { cpuSeconds: 60, fsizeBytes: 1_048_576, nofile: 512, nproc: 64 },
  });

  let pingResult = null;
  let ulimitOutput = '';
  let fsizeError = '';
  const laneRes = await manager.runLane({
    sourceRoot: srcDir,
    operations: async client => {
      pingResult = await client.ping();
      await client.edit({
        path: 'app.mjs',
        edits: [{ oldString: 'value = 1', newString: 'value = 2' }],
      });
      const ulimitRun = await client.run({
        script: 'printf "c=%s\\nn=%s\\nf=%s\\nt=%s\\n" "$(ulimit -c)" "$(ulimit -n)" "$(ulimit -f)" "$(ulimit -t)"',
      });
      assert.equal(ulimitRun.exitCode, 0);
      ulimitOutput = ulimitRun.stdout.trim();

      const bigWrite = await client.run({
        command: process.execPath,
        args: [
          '-e',
          'const fs=require("node:fs"); try { fs.writeFileSync("huge.bin", Buffer.alloc(2 * 1024 * 1024, 0x41)); process.exit(2); } catch (e) { process.stdout.write(e.code); }',
        ],
      });
      assert.equal(bigWrite.exitCode, 0);
      fsizeError = bigWrite.stdout.trim();
    },
    tests: 'node -e "const fs=require(\'node:fs\'); if(!fs.readFileSync(\'app.mjs\',\'utf8\').includes(\'value = 2\')) process.exit(2);"',
  });

  assert.equal(laneRes.state, 'completed');
  assert.equal(laneRes.engine, 'bwrap');
  assert.equal(laneRes.tier, 'B-Linux');
  assert.equal(laneRes.rlimitApplied, true);
  assert.equal(laneRes.exitCode, 0);
  assert.ok(pingResult?.pong);
  assert.equal(pingResult?.rlimits?.coreBytes?.hard, 0);
  assert.equal(pingResult?.rlimits?.fsizeBytes?.hard, 1_048_576);
  assert.equal(pingResult?.rlimits?.nofile?.hard, 512);
  assert.equal(pingResult?.rlimits?.nproc?.hard, 64);
  assert.match(ulimitOutput, /c=0/);
  assert.match(ulimitOutput, /n=512/);
  assert.match(ulimitOutput, /f=(?:2048|1024)/);
  assert.match(ulimitOutput, /t=60/);
  assert.equal(fsizeError, 'EFBIG');
  assert.equal(laneRes.hostVerified.rlimitApplied, true);
});

test('T-hardlink-4: ApplyGate blocks new-file hardlink collision, symlink parents, literal-backslash POSIX symlinks, rename/copy hardlinks, and hunk header spoofing', { skip: process.platform === 'win32' }, async t => {
  const { root } = tempArea(t);
  const srcDir = join(root, 'src');
  const plainTarget = join(root, 'plain-target');
  const gitTarget = join(root, 'git-target');
  const outsideSecret = join(root, 'outside-secret.txt');
  const outsideDir = join(root, 'outside-dir');
  const lanesDir = join(root, 'lanes');

  for (const dir of [srcDir, plainTarget, gitTarget, outsideDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(outsideSecret, 'SECRET_KEEP\n', 'utf8');
  writeFileSync(join(srcDir, 'rename-src.txt'), 'line1\nline2\nline3\nline4\nline5\n', 'utf8');
  writeFileSync(join(srcDir, 'notes.md'), '# H\n-- ../.env\n', 'utf8');
  writeFileSync(join(gitTarget, 'init.txt'), 'init\n', 'utf8');
  git(gitTarget, 'init', '-q', '-b', 'main');
  git(gitTarget, 'add', 'init.txt');
  git(gitTarget, 'commit', '-qm', 'init');

  // 1. Lane creates a new file (collision test) + edits notes.md deleting `-- ../.env` + renames file
  const manager = new LaneManager({ lanesDir, allowWeakFallback: true, preferredEngine: 'weak' });
  const laneNew = await manager.runLane({
    sourceRoot: srcDir,
    operations: async client => {
      await client.write({ path: 'sub/created.txt', text: 'created\n' });
      await client.edit({
        path: 'notes.md',
        edits: [{ oldString: '-- ../.env', newString: '++ ../.env' }],
      });
    },
  });
  const laneNewDir = manager.laneDir(laneNew.laneId);

  // Hunk containing `--- ../.env` and `+++ ../.env` inside @@ block must pass inspectPatchSafety
  const patchText = readFileSync(join(laneNewDir, 'bundle', 'patch.diff'), 'utf8');
  assert.equal(inspectPatchSafety(patchText).safe, true);

  // Truncated hunk trying to hide header after fake hunk must fail
  assert.throws(
    () => inspectPatchSafety('diff --git a/a.txt b/a.txt\n@@ -1,2 +1,2 @@\n+x\ndiff --git a/.git/config b/.git/config\n'),
    /WORKSPACE_LANE_UNSAFE_PATCH/,
  );

  // New-file collision against existing hardlink target fails on both plain-dir and git-apply paths
  mkdirSync(join(plainTarget, 'sub'), { recursive: true });
  writeFileSync(join(plainTarget, 'notes.md'), '# H\n-- ../.env\n', 'utf8');
  linkSync(outsideSecret, join(plainTarget, 'sub', 'created.txt'));
  await assert.rejects(
    verifyAndApplyBundle({ laneDir: laneNewDir, targetDir: plainTarget, approvedBundleHash: laneNew.bundleHash, humanApproved: true }),
    /WORKSPACE_HARDLINK_DENIED/,
  );

  mkdirSync(join(gitTarget, 'sub'), { recursive: true });
  writeFileSync(join(gitTarget, 'notes.md'), '# H\n-- ../.env\n', 'utf8');
  linkSync(outsideSecret, join(gitTarget, 'sub', 'created.txt'));
  await assert.rejects(
    verifyAndApplyBundle({ laneDir: laneNewDir, targetDir: gitTarget, approvedBundleHash: laneNew.bundleHash, humanApproved: true }),
    /WORKSPACE_HARDLINK_DENIED/,
  );
  assert.equal(readFileSync(outsideSecret, 'utf8'), 'SECRET_KEEP\n');

  // Symlink parent directory fails safely
  const symPlainTarget = join(root, 'sym-plain');
  mkdirSync(symPlainTarget, { recursive: true });
  writeFileSync(join(symPlainTarget, 'notes.md'), '# H\n-- ../.env\n', 'utf8');
  symlinkSync(outsideDir, join(symPlainTarget, 'sub'));
  await assert.rejects(
    verifyAndApplyBundle({ laneDir: laneNewDir, targetDir: symPlainTarget, approvedBundleHash: laneNew.bundleHash, humanApproved: true }),
    /WORKSPACE_LANE_UNSAFE_PATCH.*symbolic link/,
  );

  // Lane rename emitted with --no-renames applies cleanly to plain non-git directory
  const renamePlainTarget = join(root, 'rename-plain');
  mkdirSync(renamePlainTarget, { recursive: true });
  writeFileSync(join(renamePlainTarget, 'rename-src.txt'), 'line1\nline2\nline3\nline4\nline5\n', 'utf8');
  const laneRename = await manager.runLane({
    sourceRoot: srcDir,
    operations: async client => {
      await client.write({ path: 'rename-dst.txt', text: 'line1\nline2\nline3\nline4\nline5\n' });
    },
    tests: 'node -e "require(\'node:fs\').unlinkSync(\'rename-src.txt\')"',
  });
  const renameApplied = await verifyAndApplyBundle({
    laneDir: manager.laneDir(laneRename.laneId),
    targetDir: renamePlainTarget,
    approvedBundleHash: laneRename.bundleHash,
    humanApproved: true,
  });
  assert.equal(renameApplied.applied, true);
  assert.equal(existsSync(join(renamePlainTarget, 'rename-src.txt')), false);
  assert.equal(readFileSync(join(renamePlainTarget, 'rename-dst.txt'), 'utf8'), 'line1\nline2\nline3\nline4\nline5\n');

  // Direct applyUnifiedDiffSafe on raw `rename from`/`rename to` and `copy from`/`copy to` diffs enforces hardlinks
  const rawRenamePatch = [
    'diff --git a/src.txt b/dst.txt',
    'similarity index 100%',
    'rename from src.txt',
    'rename to dst.txt',
    '',
  ].join('\n');
  const rawTarget = join(root, 'raw-rename-target');
  mkdirSync(rawTarget, { recursive: true });
  linkSync(outsideSecret, join(rawTarget, 'src.txt'));
  await assert.rejects(applyUnifiedDiffSafe(rawTarget, rawRenamePatch), /WORKSPACE_HARDLINK_DENIED/);

  // Direct applyUnifiedDiffSafe checks POSIX literal-backslash symlink without bypassing assertNoSymlinkChain
  const bsTarget = join(root, 'bs-target');
  mkdirSync(bsTarget, { recursive: true });
  writeFileSync(join(bsTarget, 'real.txt'), 'keep\n', 'utf8');
  symlinkSync(join(bsTarget, 'real.txt'), join(bsTarget, 'foo\\bar.txt'));
  const bsPatch = [
    'diff --git a/foo\\bar.txt b/foo\\bar.txt',
    '--- a/foo\\bar.txt',
    '+++ b/foo\\bar.txt',
    '@@ -1 +1 @@',
    '-keep',
    '+pwn',
    '',
  ].join('\n');
  await assert.rejects(applyUnifiedDiffSafe(bsTarget, bsPatch), /WORKSPACE_LANE_UNSAFE_PATCH.*symbolic link/);
  assert.equal(readFileSync(join(bsTarget, 'real.txt'), 'utf8'), 'keep\n');
});

test('T-rlimit-4: buildSandboxSpawnSpec blocks unsafe prlimitPath/nodePath mounts and parseProcSelfLimits avoids prefix collisions', () => {
  for (const badPrlimit of ['/etc/prlimit', '/root/bin/prlimit', '/home/devuser/.ssh/prlimit', '/var/run/docker.sock']) {
    assert.throws(
      () => buildSandboxSpawnSpec('bwrap', {
        laneDir: '/tmp/lane/work',
        platform: 'linux',
        prlimitPath: badPrlimit,
      }),
      /WORKSPACE_SANDBOX_UNSAFE_LIMIT/,
    );
  }
  assert.throws(
    () => buildSandboxSpawnSpec('bwrap', {
      laneDir: '/tmp/lane/work',
      platform: 'linux',
      prlimitPath: null,
      nodePath: '/home/devuser/.ssh/node',
    }),
    /WORKSPACE_SANDBOX_UNSAFE_MOUNT/,
  );

  const parsed = parseProcSelfLimits([
    'Max cpu time2             1                    2                    seconds',
    'Max cpu time              unlimited            120                  seconds',
    'Max file size             unlimited            18446744073709551615 bytes',
  ].join('\n'));
  assert.deepEqual(parsed, { cpuSeconds: 120 });
});
