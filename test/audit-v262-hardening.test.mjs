import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { settings } from '../src/config.mjs';
import { createMcpStdioServer } from '../src/mcp/stdio-server.mjs';
import { createPolicy } from '../src/policy/index.mjs';
import { MAX_PROFILE_FILE_BYTES, resolveProfile } from '../src/policy/profile.mjs';
import { normalizeSpawnEnv, PUBLIC_DEFAULT_ENV_DENYLIST } from '../src/runtime/env.mjs';
import { JobStore } from '../src/runtime/job-store.mjs';
import { inspectLaneBundle } from '../src/sandbox/bundle.mjs';
import { buildSandboxSpawnSpec, detectSandboxEngines } from '../src/sandbox/engines.mjs';
import { LaneManager, matchesProcessIdentity, readProcessIdentity, RunnerClient } from '../src/sandbox/lanes.mjs';
import world from '../src/world.mjs';
import { tempArea } from '../test-support/workspace.mjs';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const cliPath = join(repoRoot, 'bin', 'cortico-wse.mjs');

test('N-01 & N-02: CLI lane apply requires interactive TTY by default and enforces botDir/protectedPaths guardrails', async t => {
  const { root } = tempArea(t);
  const botDir = join(root, 'bot');
  const dataDir = join(botDir, 'data');
  const lanesDir = join(dataDir, 'lanes');
  const targetDir = join(botDir, 'workspace');
  const protectedDir = join(targetDir, 'locked');
  await mkdir(join(botDir, 'memory'), { recursive: true });
  await mkdir(protectedDir, { recursive: true });
  await writeFile(join(botDir, 'config.json'), '{}\n');
  await writeFile(join(protectedDir, 'keep.txt'), 'v1\n');

  const manager = new LaneManager({ lanesDir, preferredEngine: 'weak', allowWeakFallback: true });
  const lane = await manager.runLane({
    sourceRoot: targetDir,
    operations: async client => {
      await client.write({ path: 'locked/keep.txt', text: 'v2\n' });
    },
  });

  // N-01: Non-TTY scripted apply is refused without --non-interactive-test-approve
  await assert.rejects(
    execFileAsync(process.execPath, [
      cliPath, 'lane', 'apply', lane.laneId,
      '--approve-hash', lane.bundleHash,
      '--target', targetDir,
      '--data-dir', dataDir,
    ]),
    /WORKSPACE_LANE_INTERACTIVE_APPROVAL_REQUIRED/,
  );

  // N-02: --protected-paths is actually enforced and requires --confirm-protected
  await assert.rejects(
    execFileAsync(process.execPath, [
      cliPath, 'lane', 'apply', lane.laneId,
      '--approve-hash', lane.bundleHash,
      '--target', targetDir,
      '--data-dir', dataDir,
      '--protected-paths', protectedDir,
      '--non-interactive-test-approve',
    ]),
    /WORKSPACE_PROTECTED_PATH/,
  );
  assert.equal(await readFile(join(protectedDir, 'keep.txt'), 'utf8'), 'v1\n');

  await execFileAsync(process.execPath, [
    cliPath, 'lane', 'apply', lane.laneId,
    '--approve-hash', lane.bundleHash,
    '--target', targetDir,
    '--data-dir', dataDir,
    '--protected-paths', protectedDir,
    '--confirm-protected',
    '--non-interactive-test-approve',
  ]);
  assert.equal(await readFile(join(protectedDir, 'keep.txt'), 'utf8'), 'v2\n');
});

test('N-03: MCP auto-infers botDir guardrail when --root looks like a deployment directory', async t => {
  const { root } = tempArea(t);
  const depRoot = join(root, 'bot');
  const dataDir = join(root, 'mcp-data');
  await mkdir(join(depRoot, 'memory'), { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(depRoot, 'config.json'), '{"secret":true}\n');
  await writeFile(join(depRoot, 'memory', 'persona.json'), '{"name":"tina"}\n');
  await writeFile(join(depRoot, 'notes.txt'), 'ok\n');

  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  const server = await createMcpStdioServer({ root: depRoot, dataDir, input, output, stderr });
  t.after(() => server.close({ abortFirst: true }));

  const responses = [];
  output.setEncoding('utf8');
  output.on('data', chunk => {
    for (const line of chunk.split('\n').filter(Boolean)) responses.push(JSON.parse(line));
  });

  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workspace_read', arguments: { path: 'memory/persona.json' } } }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'workspace_read', arguments: { path: 'config.json' } } }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'workspace_read', arguments: { path: 'notes.txt' } } }) + '\n');

  await t.waitFor(() => assert.equal(responses.length, 3), { timeout: 5000 });
  assert.equal(responses.find(r => r.id === 1).result.isError, true);
  assert.match(responses.find(r => r.id === 1).result.content[0].text, /WORKSPACE_DEPLOYMENT_PATH/);
  assert.equal(responses.find(r => r.id === 2).result.isError, true);
  assert.match(responses.find(r => r.id === 2).result.content[0].text, /WORKSPACE_DEPLOYMENT_PATH/);
  assert.equal(responses.find(r => r.id === 3).result.isError, false);
});

test('N-04, N-05 & N-07: pullPolicy validation, wsl-bwrap path conversion + node probe, and extraRoBinds symlink rejection', async t => {
  const { root } = tempArea(t);
  const spec = buildSandboxSpawnSpec('podman', { laneDir: join(root, 'lane'), pullPolicy: 'never' });
  assert.ok(spec.args.includes('--pull=never'));
  assert.throws(
    () => buildSandboxSpawnSpec('podman', { laneDir: join(root, 'lane'), pullPolicy: 'always' }),
    /WORKSPACE_SANDBOX_UNSAFE_MOUNT/,
  );

  // N-05: wsl-bwrap converts Windows command & args to /mnt/<drive> and probes node inside WSL
  const wslSpec = buildSandboxSpawnSpec('wsl-bwrap', {
    laneDir: 'D:\\lanes\\w1\\work',
    command: 'C:\\Program Files\\nodejs\\node.exe',
    args: ['C:\\scripts\\agent.mjs', '--flag'],
  });
  const shIdx = wslSpec.args.indexOf('node');
  assert.ok(shIdx > 0, 'wsl-bwrap should normalize node.exe to WSL node');
  assert.ok(wslSpec.args.includes('/mnt/c/scripts/agent.mjs'));

  const probe = await detectSandboxEngines({
    platform: 'win32',
    findExec: async name => (name === 'wsl.exe' ? 'C:\\Windows\\System32\\wsl.exe' : null),
    execProbe: async (_cmd, args) => {
      assert.ok(args.some(a => String(a).includes('command -v node')));
      return { code: 1, stdout: '', stderr: 'node not found' };
    },
  });
  assert.equal(probe.engines['wsl-bwrap'].available, false);

  // N-07: symlink extraRoBinds rejected
  if (process.platform !== 'win32') {
    const target = join(root, 'real.txt');
    const link = join(root, 'link.txt');
    writeFileSync(target, 'data');
    symlinkSync(target, link);
    assert.throws(
      () => buildSandboxSpawnSpec('podman', { laneDir: join(root, 'lane'), extraRoBinds: [link] }),
      /WORKSPACE_SANDBOX_UNSAFE_MOUNT/,
    );
  }
});

test('N-09, N-10 & N-11: PID identity verification, RunnerClient stdin error handling, and cross-restart cancel/discard', async t => {
  const { root } = tempArea(t);
  const lanesDir = join(root, 'lanes');

  // N-09: Linux process identity matches self and rejects mismatched startTime
  if (process.platform === 'linux') {
    const selfId = readProcessIdentity(process.pid);
    assert.ok(selfId?.startTime);
    assert.equal(matchesProcessIdentity(process.pid, selfId), true);
    assert.equal(matchesProcessIdentity(process.pid, { startTime: '0', cmdHash: selfId.cmdHash }), false);
  }

  // N-10: RunnerClient attaches stdin error listener and rejects cleanly on closed stdin
  const fakeChild = new EventEmitter();
  fakeChild.pid = 12345;
  fakeChild.stdin = new PassThrough();
  fakeChild.stdout = new PassThrough();
  fakeChild.stderr = new PassThrough();
  fakeChild.kill = () => true;
  const client = new RunnerClient(fakeChild);
  fakeChild.stdin.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' }));
  await assert.rejects(client.ping(), /WORKSPACE_SANDBOX_RUNNER_CLOSED/);

  // N-11: Cross-restart cancelLane terminates verified meta.pid
  const laneId = 'lane-restart-1';
  const laneDir = join(lanesDir, laneId);
  await mkdir(laneDir, { recursive: true });
  await writeFile(join(laneDir, 'meta.json'), JSON.stringify({
    laneId,
    state: 'running',
    pid: 424242,
    pidIdentity: { startTime: '9999', cmdHash: 'abcd' },
    engine: 'bwrap',
    expiresAt: Date.now() + 60_000,
  }));
  const killed = [];
  const manager = new LaneManager({ lanesDir });
  const res = await manager.cancelLane(laneId, {
    isPidAlive: pid => pid === 424242 && killed.length === 0,
    readIdentity: () => ({ startTime: '9999', cmdHash: 'abcd' }),
    killProcess: async pid => { killed.push(pid); },
  });
  assert.equal(res.cancellationRequested, true);
  assert.deepEqual(killed, [424242]);
});

test('N-12, N-13, N-14, N-15, N-16 & N-18: skill promote status, file size caps, public envDenylist, protectedPaths, pinned cap, danger warn', async t => {
  const { root } = tempArea(t);
  const botDir = join(root, 'bot');
  const dataDir = join(botDir, 'data');
  const wsDir = join(dataDir, 'workspace');
  const protectedDir = join(wsDir, 'locked');
  await mkdir(protectedDir, { recursive: true });

  // N-12: checkSkillPromote requires status === 'approved' even when hashes match
  const policy = createPolicy({
    maxProfile: 'public',
    root: wsDir,
    botDir,
    skillsDir: join(wsDir, 'skills'),
    permissions: ['read', 'write'],
    allowSkills: true,
    requireSkillApproval: true,
    protectedPaths: [protectedDir],
    processEnv: { TINA_ALLOW_PROTECTED_WRITES: '1' },
  });
  const promoteRes = policy.check('skill_promote', join(wsDir, 'skills', 'demo', 'SKILL.md'), {
    approvalStatus: 'pending_review',
    sha256: 'a'.repeat(64),
    approvedSha256: 'a'.repeat(64),
  });
  assert.equal(promoteRes.allowed, false);
  assert.equal(promoteRes.code, 'WORKSPACE_SKILL_NOT_APPROVED');

  // N-15: TINA_ALLOW_PROTECTED_WRITES=1 cannot bypass protectedPaths in public profile
  assert.equal(policy.check('write', join(protectedDir, 'a.txt')).code, 'WORKSPACE_PROTECTED_PATH');

  // N-13: Oversized profile file is rejected before reading
  const bigProfile = join(root, 'big-profile.json');
  writeFileSync(bigProfile, ' '.repeat(MAX_PROFILE_FILE_BYTES + 10));
  assert.throws(
    () => resolveProfile({ processEnv: { CORTICO_WSE_PROFILE_FILE: bigProfile } }),
    /WORKSPACE_INVALID_PROFILE/,
  );

  // N-13: Oversized bundle manifest is rejected
  const badBundle = join(root, 'bad-bundle');
  mkdirSync(badBundle, { recursive: true });
  writeFileSync(join(badBundle, 'manifest.json'), ' '.repeat(1024 * 1024 + 10));
  writeFileSync(join(badBundle, 'patch.diff'), '');
  writeFileSync(join(badBundle, 'evidence.json'), '{}');
  await assert.rejects(inspectLaneBundle({ bundleDir: badBundle }), /WORKSPACE_LANE_BUNDLE_TOO_LARGE/);

  // N-14: Public profile applies default envDenylist wildcard patterns
  const cfg = settings({ botDir, dataDir, cfg: {} });
  assert.deepEqual(cfg.envDenylist, [...PUBLIC_DEFAULT_ENV_DENYLIST]);
  const filtered = normalizeSpawnEnv(
    { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-1', CORTICO_KEY_MAIN: 'k', GITHUB_TOKEN: 'ghp', SAFE_VAR: 'ok' },
    cfg.envDenylist,
  );
  assert.equal(filtered.OPENAI_API_KEY, undefined);
  assert.equal(filtered.CORTICO_KEY_MAIN, undefined);
  assert.equal(filtered.GITHUB_TOKEN, undefined);
  assert.equal(filtered.SAFE_VAR, 'ok');

  // N-16: JobStore enforces maxPinned cap
  const jobsDir = join(root, 'jobs');
  const evicted = [];
  const store = new JobStore(jobsDir, {
    maxPinned: 2,
    isPinned: e => Boolean(e.pinned),
    onEvictPinned: e => evicted.push(e.id),
  });
  t.after(() => store.close());
  for (let i = 0; i < 4; i++) {
    store.save({ id: `00000000-0000-0000-0000-00000000000${i}`, state: 'completed', startedAt: 1000 + i, endedAt: 2000 + i, pinned: true });
  }
  store.prune(3000);
  assert.equal(store.records.size, 2);
  assert.equal(evicted.length, 2);

  // N-18: danger-full-access emits startup security warning
  const warnings = [];
  const inst = world.create({ botDir, dataDir, cfg: { mode: 'danger-full-access' } });
  await inst.start({ log: { warn: (topic, payload) => warnings.push({ topic, payload }) }, store: { async range() { return []; } }, async pushEvent() { return { cursor: 1 }; } });
  t.after(() => inst.stop());
  assert.ok(warnings.some(w => w.topic === 'workspace.security' && w.payload.mode === 'danger-full-access'));
});
