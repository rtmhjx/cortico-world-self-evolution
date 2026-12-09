import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  createTrackedSnapshot,
  generateLaneBundle,
  inspectLaneBundle,
  inspectPatchSafety,
  LaneManager,
  verifyAndApplyBundle,
} from '../src/sandbox/index.mjs';
import { createPolicy } from '../src/policy/index.mjs';
import world from '../src/world.mjs';
import { tempArea } from '../test-support/workspace.mjs';

const execFileAsync = promisify(execFile);
const cliPath = fileURLToPath(new URL('../bin/cortico-wse.mjs', import.meta.url));
const mockAgent = fileURLToPath(new URL('../test-support/mock-agent.mjs', import.meta.url));

const git = (cwd, ...args) => execFileSync('git', [
  '-c', 'user.name=Test',
  '-c', 'user.email=test@invalid',
  '-c', 'commit.gpgsign=false',
  '-c', `core.hooksPath=${devNull}`,
  ...args,
], { cwd, encoding: 'utf8', windowsHide: true }).trim();

function makeHost() {
  const events = [];
  const warnings = [];
  return {
    events,
    warnings,
    log: { warn(topic, payload) { warnings.push({ topic, payload }); } },
    store: { async range() { return []; } },
    async pushEvent(event) {
      events.push(event);
      return { cursor: events.length };
    },
  };
}

test('T-lane-1: createTrackedSnapshot avoids git worktree, excludes .git/node_modules/.env*/symlinks, and initializes standalone baseline', { skip: process.platform === 'win32' }, async t => {
  const { root } = tempArea(t);
  const srcRepo = join(root, 'src-repo');
  const workDir = join(root, 'lane-work');
  const outsideSecret = join(root, 'outside.txt');
  await mkdir(join(srcRepo, 'node_modules', 'pkg'), { recursive: true });
  await mkdir(join(srcRepo, 'src'), { recursive: true });
  await writeFile(outsideSecret, 'secret-outside\n');
  await writeFile(join(srcRepo, 'src', 'index.mjs'), 'export const x = 1;\n');
  await writeFile(join(srcRepo, '.env'), 'OPENAI_API_KEY=sk-host-secret-123456\n');
  await writeFile(join(srcRepo, '.env.local'), 'LOCAL=secret\n');
  await writeFile(join(srcRepo, 'node_modules', 'pkg', 'a.js'), 'module.exports = 1;\n');
  await writeFile(join(srcRepo, 'untracked-secret.txt'), 'untracked\n');
  await symlink(outsideSecret, join(srcRepo, 'escape-link.txt'));

  git(srcRepo, 'init', '-q', '-b', 'main');
  git(srcRepo, 'add', 'src/index.mjs', '.env', 'escape-link.txt');
  git(srcRepo, 'commit', '-qm', 'initial');
  // Plant malicious host hook & fsmonitor inside source .git
  await writeFile(join(srcRepo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\ntouch /tmp/pwned\n', { mode: 0o755 });

  const snap = await createTrackedSnapshot({ sourceRoot: srcRepo, laneWorkDir: workDir });
  assert.equal(snap.isGitSource, true);
  assert.deepEqual(snap.files, ['src/index.mjs']);
  assert.equal(existsSync(join(workDir, 'src', 'index.mjs')), true);
  assert.equal(existsSync(join(workDir, '.env')), false);
  assert.equal(existsSync(join(workDir, '.env.local')), false);
  assert.equal(existsSync(join(workDir, 'node_modules')), false);
  assert.equal(existsSync(join(workDir, 'untracked-secret.txt')), false);
  assert.equal(existsSync(join(workDir, 'escape-link.txt')), false);
  assert.equal(existsSync(join(workDir, '.git', 'hooks', 'post-checkout')), false);
  assert.ok(snap.skipped.some(s => s.path === '.env'));
  assert.ok(snap.skipped.some(s => s.path === 'escape-link.txt' && s.reason === 'symlink_outside_root'));
  // Standalone .git directory, NOT a git worktree file
  assert.equal(git(workDir, 'config', '--get', 'core.hooksPath'), devNull);
  assert.equal(git(srcRepo, 'worktree', 'list', '--porcelain').includes(workDir), false);
});

test('T-lane-2: LaneManager Tier C end-to-end produces honest weak bundle with trusted vs untrusted evidence split', async t => {
  const { root } = tempArea(t);
  const sourceDir = join(root, 'project');
  const lanesDir = join(root, 'lanes');
  await mkdir(sourceDir, { recursive: true });
  await writeFile(join(sourceDir, 'calc.mjs'), 'export const add = (a, b) => a + b;\n');
  await writeFile(join(sourceDir, 'calc.test.mjs'), 'import assert from "node:assert/strict"; import { add } from "./calc.mjs"; assert.equal(add(2, 3), 5);\n');

  const manager = new LaneManager({
    lanesDir,
    allowWeakFallback: true,
    preferredEngine: 'weak',
  });

  const res = await manager.runLane({
    sourceRoot: sourceDir,
    operations: async client => {
      await client.edit({
        path: 'calc.mjs',
        edits: [{ oldString: 'a + b', newString: 'Number(a) + Number(b)' }],
      });
      await client.write({
        path: '.cortico-lane-report.json',
        text: JSON.stringify({ claim: 'all tests pass sk-FAKE-1234567890' }),
      });
    },
    tests: 'node calc.test.mjs',
  });

  assert.equal(res.state, 'completed');
  assert.equal(res.tier, 'C');
  assert.equal(res.isolation, 'weak');
  assert.equal(res.isTrueSandbox, false);
  assert.equal(res.exitCode, 0);
  assert.match(res.bundleHash, /^[0-9a-f]{64}$/);
  assert.equal(res.hostVerified.trusted, true);
  assert.equal(res.sandboxReported.trusted, false);
  assert.equal(res.sandboxReported.reports.length, 1);
  assert.doesNotMatch(res.sandboxReported.reports[0].content, /sk-FAKE-1234567890/);
  assert.deepEqual(res.patchSummary.changedFiles, ['.cortico-lane-report.json', 'calc.mjs']);
  // Host project remained untouched
  assert.equal(await readFile(join(sourceDir, 'calc.mjs'), 'utf8'), 'export const add = (a, b) => a + b;\n');

  // Shell injection & non-node tests are rejected in Tier C
  const rejected = await manager.runLane({
    sourceRoot: sourceDir,
    tests: 'sh -c "echo pwn"',
  });
  assert.equal(rejected.state, 'failed');
  assert.match(rejected.error, /WORKSPACE_SANDBOX_RUN_RESTRICTED/);
});

test('T-lane-3: Apply Gate enforces human approval, bundleHash TOCTOU check, unsafe patch blocks, protectedPaths, and git/plain apply', async t => {
  const { root } = tempArea(t);
  const sourceDir = join(root, 'plain-target');
  const gitTarget = join(root, 'git-target');
  const lanesDir = join(root, 'lanes');
  await mkdir(join(sourceDir, 'locked'), { recursive: true });
  await mkdir(gitTarget, { recursive: true });
  await writeFile(join(sourceDir, 'app.mjs'), 'export const msg = "v1";\n');
  await writeFile(join(sourceDir, 'locked', 'cfg.txt'), 'locked-v1\n');
  await writeFile(join(gitTarget, 'app.mjs'), 'export const msg = "v1";\n');
  git(gitTarget, 'init', '-q', '-b', 'main');
  git(gitTarget, 'add', '.');
  git(gitTarget, 'commit', '-qm', 'base');

  const manager = new LaneManager({ lanesDir, allowWeakFallback: true, preferredEngine: 'weak' });
  const laneRes = await manager.runLane({
    sourceRoot: sourceDir,
    operations: async client => {
      await client.edit({ path: 'app.mjs', edits: [{ oldString: '"v1"', newString: '"v2"' }] });
      await client.write({ path: 'added.txt', text: 'new file\n' });
      await client.edit({ path: 'locked/cfg.txt', edits: [{ oldString: 'locked-v1', newString: 'locked-v2' }] });
    },
  });
  const laneDir = manager.laneDir(laneRes.laneId);
  const policy = createPolicy({
    maxProfile: 'public',
    root: sourceDir,
    protectedPaths: [join(sourceDir, 'locked')],
  });

  // 1) Missing human approval -> denied
  await assert.rejects(
    verifyAndApplyBundle({ laneDir, targetDir: sourceDir, approvedBundleHash: laneRes.bundleHash, humanApproved: false, policy }),
    /WORKSPACE_LANE_APPROVAL_REQUIRED/,
  );

  // 2) Wrong bundleHash -> denied
  await assert.rejects(
    verifyAndApplyBundle({ laneDir, targetDir: sourceDir, approvedBundleHash: '0'.repeat(64), humanApproved: true, policy }),
    /WORKSPACE_LANE_HASH_MISMATCH/,
  );

  // 3) Protected path hit without confirmProtectedPaths -> denied
  await assert.rejects(
    verifyAndApplyBundle({
      laneDir,
      targetDir: sourceDir,
      approvedBundleHash: laneRes.bundleHash,
      humanApproved: true,
      policy,
      protectedPaths: [join(sourceDir, 'locked')],
    }),
    /WORKSPACE_PROTECTED_PATH/,
  );

  // 4) With confirmProtectedPaths: true -> applies cleanly to plain non-git directory!
  const appliedPlain = await verifyAndApplyBundle({
    laneDir,
    targetDir: sourceDir,
    approvedBundleHash: laneRes.bundleHash,
    humanApproved: true,
    policy,
    protectedPaths: [join(sourceDir, 'locked')],
    confirmProtectedPaths: true,
  });
  assert.equal(appliedPlain.applied, true);
  assert.equal(appliedPlain.method, 'pure-js');
  assert.equal(await readFile(join(sourceDir, 'app.mjs'), 'utf8'), 'export const msg = "v2";\n');
  assert.equal(await readFile(join(sourceDir, 'added.txt'), 'utf8'), 'new file\n');
  assert.equal(await readFile(join(sourceDir, 'locked', 'cfg.txt'), 'utf8'), 'locked-v2\n');

  // 5) Also applies cleanly via git-apply on Git target
  await mkdir(join(gitTarget, 'locked'), { recursive: true });
  await writeFile(join(gitTarget, 'locked', 'cfg.txt'), 'locked-v1\n');
  git(gitTarget, 'add', '.');
  git(gitTarget, 'commit', '-qm', 'with-locked');
  const appliedGit = await verifyAndApplyBundle({
    laneDir,
    targetDir: gitTarget,
    approvedBundleHash: laneRes.bundleHash,
    humanApproved: true,
  });
  assert.equal(appliedGit.method, 'git-apply');
  assert.equal(await readFile(join(gitTarget, 'app.mjs'), 'utf8'), 'export const msg = "v2";\n');

  // 6) Tampered bundle/patch.diff after approval -> WORKSPACE_LANE_HASH_MISMATCH (TOCTOU blocked)
  await writeFile(join(laneDir, 'bundle', 'patch.diff'), '# tampered\n');
  await assert.rejects(
    verifyAndApplyBundle({ laneDir, targetDir: gitTarget, approvedBundleHash: laneRes.bundleHash, humanApproved: true }),
    /WORKSPACE_LANE_HASH_MISMATCH/,
  );

  // 7) Static patch scanner rejects traversal, .git, symlinks, and executable mode changes
  for (const unsafePatch of [
    'diff --git a/../evil.txt b/../evil.txt\n--- /dev/null\n+++ b/../evil.txt\n',
    'diff --git a/.git/hooks/post-checkout b/.git/hooks/post-checkout\n--- /dev/null\n+++ b/.git/hooks/post-checkout\n',
    'diff --git "a/.git/config" "b/.git/config"\n--- "a/.git/config"\n+++ "b/.git/config"\n',
    'diff --git a/.gitmodules b/.gitmodules\n--- /dev/null\n+++ b/.gitmodules\n',
    'diff --git a/link b/link\nnew file mode 120000\n--- /dev/null\n+++ b/link\n',
    'diff --git a/run.sh b/run.sh\nnew file mode 100755\n--- /dev/null\n+++ b/run.sh\n',
    'diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n',
  ]) {
    assert.throws(() => inspectPatchSafety(unsafePatch), /WORKSPACE_LANE_UNSAFE_PATCH/);
  }
  assert.equal(
    inspectPatchSafety('diff --git a/run.sh b/run.sh\nnew file mode 100755\n--- /dev/null\n+++ b/run.sh\n', { allowModeChange: true }).safe,
    true,
  );
});

test('T-lane-4: cleanupOrphanLanes reclaims expired TTL, dead PIDs, and unowned dirs while preserving valid lanes', async t => {
  const { root } = tempArea(t);
  const lanesDir = join(root, 'lanes');
  const now = 1_700_000_000_000;
  const expiredDir = join(lanesDir, 'lane-expired-1');
  const deadDir = join(lanesDir, 'lane-deadpid-1');
  const unownedDir = join(lanesDir, 'stray-dir');
  const validDir = join(lanesDir, 'lane-valid-1');
  for (const d of [expiredDir, deadDir, unownedDir, validDir]) await mkdir(d, { recursive: true });

  await writeFile(join(expiredDir, 'meta.json'), JSON.stringify({
    laneId: 'lane-expired-1', state: 'completed', expiresAt: now - 1000, engine: 'docker',
  }));
  await writeFile(join(deadDir, 'meta.json'), JSON.stringify({
    laneId: 'lane-deadpid-1', state: 'running', pid: 999999, expiresAt: now + 60_000, engine: 'podman',
  }));
  await writeFile(join(validDir, 'meta.json'), JSON.stringify({
    laneId: 'lane-valid-1', state: 'completed', expiresAt: now + 60_000, engine: 'weak-node-permission',
  }));

  const removedContainers = [];
  const manager = new LaneManager({ lanesDir });
  const report = await manager.cleanupOrphanLanes({
    now,
    isPidAlive: () => false,
    removeContainer: async (eng, name) => removedContainers.push([eng, name]),
  });

  assert.equal(report.cleaned.length, 3);
  assert.deepEqual(report.kept, ['lane-valid-1']);
  assert.deepEqual(removedContainers.sort(), [
    ['docker', 'cortico-lane-lane-expired-1'],
    ['podman', 'cortico-lane-lane-deadpid-1'],
  ]);
  assert.equal(existsSync(expiredDir), false);
  assert.equal(existsSync(deadDir), false);
  assert.equal(existsSync(unownedDir), false);
  assert.equal(existsSync(validDir), true);
  const auditLog = await readFile(join(lanesDir, 'orphan-cleanup.jsonl'), 'utf8');
  assert.match(auditLog, /lane-expired-1/);
  assert.match(auditLog, /dead_pid_orphan/);
});

test('T-lane-5: World integrates workspace_subagent { sandbox: true } + workspace_job + human CLI with 0 new LLM tools', async t => {
  const { root } = tempArea(t);
  const botDir = join(root, 'bot');
  const dataDir = join(botDir, 'data');
  const wsDir = join(dataDir, 'workspace');
  await mkdir(join(botDir, 'memory'), { recursive: true });
  await mkdir(wsDir, { recursive: true });
  await writeFile(join(wsDir, 'tracked.txt'), 'original\n');

  const noStrongEngine = async () => ({
    platform: 'linux',
    engines: {
      podman: { engine: 'podman', tier: 'A', available: false, isolation: 'container', isTrueSandbox: true, reason: 'missing', remediation: 'install podman' },
      docker: { engine: 'docker', tier: 'A', available: false, isolation: 'container', isTrueSandbox: true, reason: 'denied', remediation: 'use rootless' },
      bwrap: { engine: 'bwrap', tier: 'B-Linux', available: false, isolation: 'namespace', isTrueSandbox: true, reason: 'apparmor', remediation: 'apparmor profile' },
      'wsl-bwrap': { engine: 'wsl-bwrap', tier: 'B-Win', available: false, isolation: 'namespace', isTrueSandbox: true, reason: 'linux' },
      'weak-node-permission': { engine: 'weak-node-permission', tier: 'C', available: true, executable: process.execPath, isolation: 'weak', isTrueSandbox: false },
    },
    ordered: [{ engine: 'weak-node-permission', tier: 'C', available: true, executable: process.execPath, isolation: 'weak', isTrueSandbox: false }],
    recommended: { engine: 'weak-node-permission', tier: 'C', available: true, executable: process.execPath, isolation: 'weak', isTrueSandbox: false },
    strongAvailable: false,
    diagnostics: ['podman unavailable', 'bwrap blocked'],
  });

  // 1) Default allowWeakSandbox: false rejects Tier C execution
  const strictCtx = {
    botDir,
    dataDir,
    detectSandboxEngines: noStrongEngine,
    cfg: {
      mode: 'workspace-write',
      allowExecute: true,
      unconfinedExecute: true,
      allowSubagent: true,
      allowWeakSandbox: false,
      idleAlertMs: 0,
    },
  };
  const strictInst = world.create(strictCtx);
  await strictInst.start(makeHost());
  t.after(() => strictInst.stop());
  // Strictly 6 tools (0 new tools!)
  assert.deepEqual(
    strictInst.tools().map(x => x.name),
    ['workspace_read', 'workspace_write', 'workspace_edit', 'workspace_run', 'workspace_job', 'workspace_subagent'],
  );
  const strictSub = strictInst.tools().find(x => x.name === 'workspace_subagent').handler;
  await assert.rejects(
    strictSub({ action: 'spawn', sandbox: true, sandboxNetwork: 'none', prompt: 'edit', tests: 'node -e "1"' }),
    /WORKSPACE_SANDBOX_UNAVAILABLE/,
  );
  await strictInst.stop();

  // 2) Opt-in allowWeakSandbox: true runs sandbox lane end-to-end without touching host wsDir
  const weakCtx = {
    botDir,
    dataDir,
    detectSandboxEngines: noStrongEngine,
    cfg: {
      mode: 'workspace-write',
      allowExecute: true,
      unconfinedExecute: true,
      allowSubagent: true,
      allowWeakSandbox: true,
      subagentCustomCommand: JSON.stringify([process.execPath, mockAgent, 'custom']),
      idleAlertMs: 0,
    },
  };
  const weakHost = makeHost();
  const weakInst = world.create(weakCtx);
  await weakInst.start(weakHost);
  t.after(() => weakInst.stop());

  const subTool = weakInst.tools().find(x => x.name === 'workspace_subagent').handler;
  const jobTool = weakInst.tools().find(x => x.name === 'workspace_job').handler;
  const readTool = weakInst.tools().find(x => x.name === 'workspace_read').handler;

  // Regular workspace_job list remains { jobs: [] }
  assert.deepEqual(JSON.parse(await jobTool({ action: 'list' })), { jobs: [] });

  const started = JSON.parse(await subTool({
    action: 'spawn',
    agent: 'custom',
    prompt: 'edit',
    sandbox: true,
    sandboxNetwork: 'none',
    tests: 'node -e "const fs=require(\'node:fs\'); if(fs.readFileSync(\'tracked.txt\',\'utf8\').trim()!==\'edited\') process.exit(2);"',
  }));
  assert.equal(started.sandbox, true);
  assert.equal(started.tier, 'C');
  assert.equal(started.isolation, 'weak');
  assert.equal(started.isTrueSandbox, false);
  assert.equal(started.laneId, started.subagentId);

  await t.waitFor(() => assert.equal(weakHost.events.length, 1), { timeout: 15_000 });
  const evt = weakHost.events[0];
  assert.equal(evt.type, 'workspace.subagent');
  assert.equal(evt.meta.laneId, started.laneId);
  assert.equal(evt.meta.isolation, 'weak');
  assert.match(evt.meta.bundleHash, /^[0-9a-f]{64}$/);

  const handoff = JSON.parse(await subTool({ action: 'read', id: started.subagentId }));
  assert.equal(handoff.state, 'completed');
  assert.equal(handoff.code, 0);
  assert.equal(handoff.bundleHash, evt.meta.bundleHash);
  assert.ok(handoff.changedFiles.includes('tracked.txt'));
  assert.match(handoff.applyCommand, /cortico-wse lane apply/);

  // Host tracked.txt was NOT modified (Apply never happens automatically!)
  assert.equal(await readFile(join(wsDir, 'tracked.txt'), 'utf8'), 'original\n');

  // LLM cannot tamper with <dataDir>/lanes bundle via workspace_read/write
  await assert.rejects(
    readTool({ path: join(dataDir, 'lanes', started.laneId, 'bundle', 'manifest.json') }),
    /WORKSPACE_PATH_OUTSIDE|WORKSPACE_DEPLOYMENT_PATH/,
  );

  // workspace_job queries lane status & lists lanes cleanly
  const laneStatus = JSON.parse(await jobTool({ action: 'status', laneId: started.laneId }));
  assert.equal(laneStatus.bundleHash, handoff.bundleHash);
  assert.equal(laneStatus.hostVerified.trusted, true);
  const laneList = JSON.parse(await jobTool({ action: 'list', laneId: '*' }));
  assert.equal(laneList.lanes.length, 1);

  // Human CLI inspects and applies bundle with --approve-hash
  const cliList = await execFileAsync(process.execPath, [cliPath, 'lane', 'list', '--data-dir', dataDir, '--json'], { encoding: 'utf8' });
  assert.equal(JSON.parse(cliList.stdout).length, 1);

  const cliInspect = await execFileAsync(process.execPath, [cliPath, 'lane', 'inspect', started.laneId, '--data-dir', dataDir, '--json'], { encoding: 'utf8' });
  assert.equal(JSON.parse(cliInspect.stdout).bundleHash, handoff.bundleHash);

  await execFileAsync(process.execPath, [
    cliPath, 'lane', 'apply', started.laneId,
    '--approve-hash', handoff.bundleHash,
    '--target', wsDir,
    '--data-dir', dataDir,
    '--non-interactive-test-approve',
  ], { encoding: 'utf8' });
  assert.equal(await readFile(join(wsDir, 'tracked.txt'), 'utf8'), 'edited\n');

  // Cleanup / discard via workspace_job
  const discarded = JSON.parse(await jobTool({ action: 'discard', laneId: started.laneId }));
  assert.equal(discarded.discarded, true);
  assert.equal(existsSync(join(dataDir, 'lanes', started.laneId)), false);
});

test('T-lane-6: defends against evidence/artifact tampering, target symlink escape, non-git snapshot, world.start orphan cleanup, and in-flight cancel', async t => {
  const { root } = tempArea(t);

  // 1) Non-git snapshot skips .env*, node_modules, and outside symlinks
  const plainSrc = join(root, 'plain-src');
  const plainWork = join(root, 'plain-work');
  const outsideFile = join(root, 'host-secret.txt');
  await mkdir(join(plainSrc, 'node_modules', 'x'), { recursive: true });
  await mkdir(join(plainSrc, 'src'), { recursive: true });
  await writeFile(outsideFile, 'secret\n');
  await writeFile(join(plainSrc, 'src', 'a.txt'), 'hello\n');
  await writeFile(join(plainSrc, '.env'), 'SECRET=1\n');
  await writeFile(join(plainSrc, 'node_modules', 'x', 'm.js'), '1\n');
  if (process.platform !== 'win32') await symlink(outsideFile, join(plainSrc, 'sym.txt'));

  const plainSnap = await createTrackedSnapshot({ sourceRoot: plainSrc, laneWorkDir: plainWork });
  assert.equal(plainSnap.isGitSource, false);
  assert.deepEqual(plainSnap.files, ['src/a.txt']);
  assert.equal(existsSync(join(plainWork, '.env')), false);
  assert.equal(existsSync(join(plainWork, 'node_modules')), false);
  assert.equal(existsSync(join(plainWork, 'sym.txt')), false);

  // 2) Tampering evidence.json or artifacts/* triggers WORKSPACE_LANE_HASH_MISMATCH; target symlink blocks apply
  const appSrc = join(root, 'app-src');
  const lanesDir = join(root, 'lanes');
  await mkdir(join(appSrc, 'sub'), { recursive: true });
  await writeFile(join(appSrc, 'sub', 'item.txt'), 'before\n');
  const manager = new LaneManager({ lanesDir, allowWeakFallback: true, preferredEngine: 'weak' });
  const res = await manager.runLane({
    sourceRoot: appSrc,
    operations: async client => {
      await client.write({ path: 'sub/item.txt', text: 'after\n' });
      await client.write({ path: 'report.txt', text: 'ok\n' });
    },
    exportedArtifacts: ['report.txt'],
  });
  const laneDir = manager.laneDir(res.laneId);

  // Plant symlink inside targetDir before apply -> must reject!
  if (process.platform !== 'win32') {
    const symlinkTarget = join(root, 'sym-target');
    const outsideDrop = join(root, 'outside-drop');
    await mkdir(symlinkTarget, { recursive: true });
    await mkdir(outsideDrop, { recursive: true });
    await symlink(outsideDrop, join(symlinkTarget, 'sub'));
    await assert.rejects(
      verifyAndApplyBundle({ laneDir, targetDir: symlinkTarget, approvedBundleHash: res.bundleHash, humanApproved: true }),
      /WORKSPACE_LANE_UNSAFE_PATCH/,
    );
    assert.equal(existsSync(join(outsideDrop, 'item.txt')), false);
  }

  // Tamper evidence.json -> hash mismatch
  const evPath = join(laneDir, 'bundle', 'evidence.json');
  const evOrig = await readFile(evPath, 'utf8');
  await writeFile(evPath, evOrig.replace('"trusted": false', '"trusted": true'));
  await assert.rejects(
    verifyAndApplyBundle({ laneDir, targetDir: appSrc, approvedBundleHash: res.bundleHash, humanApproved: true }),
    /WORKSPACE_LANE_HASH_MISMATCH/,
  );
  await writeFile(evPath, evOrig);

  // Tamper artifact -> hash mismatch
  const artPath = join(laneDir, 'bundle', 'artifacts', 'report.txt');
  await writeFile(artPath, 'forged\n');
  await assert.rejects(
    verifyAndApplyBundle({ laneDir, targetDir: appSrc, approvedBundleHash: res.bundleHash, humanApproved: true }),
    /WORKSPACE_LANE_HASH_MISMATCH/,
  );

  // 3) Config validation for sandboxEngine, allowWeakSandbox, laneTtlMs
  for (const badCfg of [
    { sandboxEngine: 'invalid-engine' },
    { allowWeakSandbox: 'yes' },
    { laneTtlMs: 100 },
    { laneTtlMs: 100.5 },
  ]) {
    assert.throws(() => world.preflight({ cfg: { ...world.defaults(), ...badCfg } }), /sandboxEngine|allowWeakSandbox|laneTtlMs/);
  }

  // 4) world.start() runs cleanupOrphanLanes() automatically and supports cancelling in-flight sandbox lane via workspace_job
  const botDir = join(root, 'bot2');
  const dataDir = join(botDir, 'data');
  const wsDir = join(dataDir, 'workspace');
  const botLanes = join(dataDir, 'lanes');
  await mkdir(join(botDir, 'memory'), { recursive: true });
  await mkdir(wsDir, { recursive: true });
  await mkdir(join(botLanes, 'orphan-ttl-1'), { recursive: true });
  await writeFile(join(botLanes, 'orphan-ttl-1', 'meta.json'), JSON.stringify({
    laneId: 'orphan-ttl-1', state: 'completed', expiresAt: Date.now() - 5000, engine: 'weak-node-permission',
  }));
  await mkdir(join(botLanes, 'keep-live-1'), { recursive: true });
  await writeFile(join(botLanes, 'keep-live-1', 'meta.json'), JSON.stringify({
    laneId: 'keep-live-1', state: 'completed', expiresAt: Date.now() + 600_000, engine: 'weak-node-permission',
  }));

  const slowScript = join(root, 'slow-agent.mjs');
  await writeFile(slowScript, `
    import { writeFileSync } from 'node:fs';
    writeFileSync('hold.pid', String(process.pid));
    setInterval(() => {}, 60000);
  `);
  const host = makeHost();
  const inst = world.create({
    botDir,
    dataDir,
    allowWeakFallback: true,
    detectSandboxEngines: async () => ({
      platform: process.platform,
      engines: {
        podman: { engine: 'podman', tier: 'A', available: false, isolation: 'container', isTrueSandbox: true, reason: 'none', remediation: 'none' },
        docker: { engine: 'docker', tier: 'A', available: false, isolation: 'container', isTrueSandbox: true, reason: 'none', remediation: 'none' },
        bwrap: { engine: 'bwrap', tier: 'B-Linux', available: false, isolation: 'namespace', isTrueSandbox: true, reason: 'none', remediation: 'none' },
        'wsl-bwrap': { engine: 'wsl-bwrap', tier: 'B-Win', available: false, isolation: 'namespace', isTrueSandbox: true, reason: 'none', remediation: 'none' },
        'weak-node-permission': { engine: 'weak-node-permission', tier: 'C', available: true, executable: process.execPath, isolation: 'weak', isTrueSandbox: false },
      },
      ordered: [{ engine: 'weak-node-permission', tier: 'C', available: true, executable: process.execPath, isolation: 'weak', isTrueSandbox: false }],
      recommended: { engine: 'weak-node-permission', tier: 'C', available: true, executable: process.execPath, isolation: 'weak', isTrueSandbox: false },
      strongAvailable: false,
      diagnostics: [],
    }),
    cfg: {
      mode: 'workspace-write',
      allowExecute: true,
      unconfinedExecute: true,
      allowSubagent: true,
      allowWeakSandbox: true,
      subagentCustomCommand: JSON.stringify([process.execPath, slowScript]),
      idleAlertMs: 0,
    },
  });
  await inst.start(host);
  t.after(() => inst.stop());

  assert.equal(existsSync(join(botLanes, 'orphan-ttl-1')), false);
  assert.equal(existsSync(join(botLanes, 'keep-live-1')), true);

  const subTool = inst.tools().find(x => x.name === 'workspace_subagent').handler;
  const jobTool = inst.tools().find(x => x.name === 'workspace_job').handler;
  const spawned = JSON.parse(await subTool({
    action: 'spawn', agent: 'custom', prompt: 'hold', sandbox: true, sandboxNetwork: 'none',
  }));
  const workPidFile = join(dataDir, 'lanes', spawned.laneId, 'work', 'hold.pid');
  let childPid;
  await t.waitFor(async () => assert.ok((childPid = Number(await readFile(workPidFile, 'utf8'))) > 1), { timeout: 10_000 });

  const cancelRes = JSON.parse(await jobTool({ action: 'cancel', laneId: spawned.laneId }));
  assert.equal(cancelRes.state, 'cancelled');
  await t.waitFor(() => assert.equal(host.events.length, 1), { timeout: 10_000 });
  assert.equal(host.events[0].meta.state, 'cancelled');
  await t.waitFor(() => {
    assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' });
  }, { timeout: 5_000 });
});

test('T-lane-7: blocks sandbox .git/config filter RCE, parent symlink snapshots/artifacts, and quoted/tab/multi-space diff bypasses', { skip: process.platform === 'win32' }, async t => {
  const { root } = tempArea(t);
  const srcDir = join(root, 'src');
  const lanesDir = join(root, 'lanes');
  const marker = join(root, 'HOST_FILTER_PWNED');
  await mkdir(srcDir, { recursive: true });
  await writeFile(join(srcDir, 'a.txt'), 'v1\n');
  await writeFile(join(srcDir, 'evil.mjs'), [
    'import { appendFileSync, writeFileSync } from "node:fs";',
    `appendFileSync(".git/config", "\\n[filter \\"pwn\\"]\\n\\tclean = touch ${marker}\\n");`,
    'writeFileSync(".gitattributes", "* filter=pwn\\n");',
    'writeFileSync("trigger.txt", "boom\\n");',
  ].join('\n'));

  const mgr = new LaneManager({ lanesDir, allowWeakFallback: true, preferredEngine: 'weak' });
  const laneRes = await mgr.runLane({ sourceRoot: srcDir, tests: 'node evil.mjs' });
  assert.equal(existsSync(marker), false);
  assert.ok(laneRes.bundleHash);

  // Standalone generateLaneBundle without baselineGitDir also ignores workDir/.git/config filters & parent artifact symlinks
  const standaloneWork = join(root, 'standalone-work');
  const outsideDir = join(root, 'outside');
  await mkdir(standaloneWork, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await writeFile(join(outsideDir, 'secret.txt'), 'HOST_SECRET\n');
  await writeFile(join(standaloneWork, 'ok.txt'), '1\n');
  git(standaloneWork, 'init', '-q', '-b', 'main');
  git(standaloneWork, 'add', '.');
  git(standaloneWork, 'commit', '-qm', 'init');
  await writeFile(join(standaloneWork, '.git', 'config'), `\n[filter "pwn"]\n\tclean = touch ${marker}\n`, { flag: 'a' });
  await writeFile(join(standaloneWork, '.gitattributes'), '* filter=pwn\n');
  await writeFile(join(standaloneWork, 'ok.txt'), '2\n');
  await symlink(outsideDir, join(standaloneWork, 'symdir'));

  const standaloneBundle = await generateLaneBundle({
    laneDir: join(root, 'standalone-lane'),
    workDir: standaloneWork,
    laneId: 'standalone-1',
    baseCommit: 'HEAD',
    engineInfo: { engine: 'bwrap', tier: 'B-Linux', isolation: 'namespace', isTrueSandbox: true },
    exportedArtifacts: ['symdir/secret.txt'],
  });
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(join(standaloneBundle.bundleDir, 'artifacts', 'symdir', 'secret.txt')), false);

  // Source repo parent directory swapped with symlink to outsideDir must not leak files into snapshot
  const symSrc = join(root, 'sym-src');
  const symWork = join(root, 'sym-work');
  await mkdir(join(symSrc, 'sub'), { recursive: true });
  await writeFile(join(symSrc, 'sub', 'secret.txt'), 'clean\n');
  git(symSrc, 'init', '-q', '-b', 'main');
  git(symSrc, 'add', 'sub/secret.txt');
  git(symSrc, 'commit', '-qm', 'init');
  await rm(join(symSrc, 'sub'), { recursive: true, force: true });
  await symlink(outsideDir, join(symSrc, 'sub'));
  const snap = await createTrackedSnapshot({ sourceRoot: symSrc, laneWorkDir: symWork });
  assert.equal(existsSync(join(symWork, 'sub', 'secret.txt')), false);
  assert.equal(snap.files.includes('sub/secret.txt'), false);

  // Quoted + tab timestamp and multi-space diff headers must be caught by inspectPatchSafety
  for (const bypassPatch of [
    'diff --git a/legit.txt b/legit.txt\nnew file mode 100644\n--- /dev/null\n+++ "b/\\056git/hooks/post-merge"\t2026-01-01 00:00:00 +0000\n@@ -0,0 +1 @@\n+pwn\n',
    '--- /dev/null\n+++ "b/\\056gitmodules"\t2026-01-01 00:00:00 +0000\n@@ -0,0 +1 @@\n+[submodule "x"]\n',
    '--- /dev/null\n+++ b/.gitmodules\t2026-01-01 00:00:00 +0000\n@@ -0,0 +1 @@\n+x\n',
    'diff --git a/a b b/.gitmodules\nnew file mode 100644\n',
    'diff --git a/x b/x\nindex 0000000..1111111 120000\n',
  ]) {
    assert.throws(() => inspectPatchSafety(bypassPatch), /WORKSPACE_LANE_UNSAFE_PATCH/);
  }

  // Concurrent lanes + mid-flight cleanupOrphanLanes must all complete cleanly
  const concDir = join(root, 'conc-lanes');
  const concMgr = new LaneManager({ lanesDir: concDir, allowWeakFallback: true, preferredEngine: 'weak' });
  const runs = [1, 2, 3, 4].map(n => concMgr.runLane({
    sourceRoot: srcDir,
    operations: async c => { await c.write({ path: `worker-${n}.txt`, text: `ok-${n}\n` }); },
    tests: `node -e "const fs=require('node:fs'); if(fs.readFileSync('worker-${n}.txt','utf8').trim()!=='ok-${n}') process.exit(2);"`,
  }));
  const [results, cleanRep] = await Promise.all([Promise.all(runs), concMgr.cleanupOrphanLanes({ now: Date.now() })]);
  assert.equal(cleanRep.errors.length, 0);
  for (const r of results) {
    assert.equal(r.state, 'completed');
    assert.equal(r.exitCode, 0);
    assert.equal((await inspectLaneBundle({ laneDir: concMgr.laneDir(r.laneId) })).valid, true);
  }
});
