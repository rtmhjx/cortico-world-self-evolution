import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildSandboxSpawnSpec,
  DEFAULT_BWRAP_RLIMITS,
  detectSandboxEngines,
  selectSandboxEngine,
  toWslPath,
} from '../src/sandbox/engines.mjs';

test('T-engine-1: real host detectSandboxEngines reports honest diagnostics without false positives', async () => {
  const probe = await detectSandboxEngines();
  assert.equal(probe.platform, process.platform);
  assert.ok(probe.engines.podman);
  assert.ok(probe.engines.docker);
  assert.ok(probe.engines.bwrap);
  assert.ok(probe.engines['wsl-bwrap']);
  assert.ok(probe.engines['weak-node-permission']);
  assert.equal(probe.engines['weak-node-permission'].isolation, 'weak');
  assert.equal(probe.engines['weak-node-permission'].isTrueSandbox, false);
  assert.equal(probe.nativeAppContainer.plannedVersion, 'v2.6');

  if (!probe.strongAvailable) {
    assert.equal(probe.recommended.engine, 'weak-node-permission');
    assert.equal(probe.recommended.isolation, 'weak');
    assert.equal(probe.recommended.isTrueSandbox, false);
    assert.ok(probe.diagnostics.length > 0);
    assert.throws(
      () => selectSandboxEngine(probe, { profile: 'public', allowWeakSandbox: false }),
      /WORKSPACE_SANDBOX_UNAVAILABLE/,
    );
  }
});

test('T-engine-2: Tier A prefers rootless Podman over Docker, flags docker group as root-equivalent, and builds hardened args', async () => {
  const probeBoth = await detectSandboxEngines({
    platform: 'linux',
    processEnv: {},
    findExec: async name => (name === 'podman' || name === 'docker' ? `/usr/bin/${name}` : null),
    execProbe: async (cmd, args) => {
      assert.deepEqual(args, ['info']);
      if (cmd.includes('podman')) return { code: 0, stdout: 'host:\n  security:\n    rootless: true\n', stderr: '' };
      return { code: 0, stdout: 'Server:\n Security Options:\n  seccomp\n', stderr: '' };
    },
    groupsFn: async () => ['devuser', 'docker'],
  });
  assert.equal(probeBoth.engines.podman.available, true);
  assert.equal(probeBoth.engines.podman.rootless, true);
  assert.equal(probeBoth.engines.docker.available, true);
  assert.equal(probeBoth.engines.docker.dockerGroupEquivalentToRoot, true);
  assert.equal(probeBoth.recommended.engine, 'podman');

  const dockerSpec = buildSandboxSpawnSpec(probeBoth.engines.docker, {
    laneDir: '/tmp/lanes/l1/work',
    homeDir: '/tmp/lanes/l1/home',
    runnerPath: '/repo/src/sandbox/lane-runner.mjs',
    laneLabel: 'l1',
    processEnv: { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-secret-must-not-leak' },
  });
  assert.equal(dockerSpec.tier, 'A');
  assert.equal(dockerSpec.isolation, 'container');
  assert.equal(dockerSpec.dockerGroupEquivalentToRoot, true);
  for (const expected of ['--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL', 'no-new-privileges', '--pids-limit', '128', '--memory', '1g', '/tmp/lanes/l1/work:/lane:rw', '-w', '/lane']) {
    assert.ok(dockerSpec.args.includes(expected), `missing ${expected} in docker args`);
  }
  assert.ok(!dockerSpec.args.some(a => /docker\.sock/i.test(a)));
  assert.equal(dockerSpec.env.OPENAI_API_KEY, undefined);

  assert.throws(
    () => buildSandboxSpawnSpec('docker', { laneDir: '/var/run/docker.sock' }),
    /WORKSPACE_SANDBOX_UNSAFE_MOUNT/,
  );
  assert.throws(
    () => buildSandboxSpawnSpec('podman', { laneDir: '/tmp/lane', network: 'bridge' }),
    /WORKSPACE_LANE_NETWORK_DENIED/,
  );
});

test('T-engine-3: Tier B-Linux bwrap detects AppArmor userns block and constructs clean namespace spec when available', async () => {
  const blocked = await detectSandboxEngines({
    platform: 'linux',
    processEnv: {},
    findExec: async name => (name === 'bwrap' ? '/usr/bin/bwrap' : null),
    readFileFn: async () => '1\n',
    execProbe: async () => ({ code: 1, stdout: '', stderr: 'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted' }),
  });
  assert.equal(blocked.engines.bwrap.available, false);
  assert.equal(blocked.engines.bwrap.apparmorRestricted, true);
  assert.match(blocked.engines.bwrap.reason, /apparmor_restrict_unprivileged_userns=1/);
  assert.match(blocked.engines.bwrap.remediation, /AppArmor|Podman/i);

  const ok = await detectSandboxEngines({
    platform: 'linux',
    processEnv: {},
    findExec: async name => (name === 'bwrap' ? '/usr/bin/bwrap' : null),
    readFileFn: async () => '0\n',
    execProbe: async () => ({ code: 0, stdout: '', stderr: '' }),
    systemdRun: { systemdRunPath: '/usr/bin/systemd-run', systemdVersion: 255 },
  });
  assert.equal(ok.engines.bwrap.available, true);
  assert.equal(ok.recommended.engine, 'bwrap');

  const spec = buildSandboxSpawnSpec(ok.engines.bwrap, {
    laneDir: '/tmp/lane/work',
    runnerPath: '/repo/src/sandbox/lane-runner.mjs',
    useSystemdScope: true,
    laneLabel: 'lane-42',
  });
  assert.equal(spec.command, '/usr/bin/systemd-run');
  assert.equal(spec.rlimitApplied, true);
  assert.equal(spec.rlimitMethod, 'posix-sh-ulimit');
  assert.equal(spec.rlimits.coreBytes, 0);
  assert.ok(spec.args.includes('--unshare-all'));
  assert.ok(spec.args.includes('--die-with-parent'));
  assert.ok(spec.args.includes('--clearenv'));
  assert.ok(spec.args.includes('/lane/home'));
  assert.ok(spec.args.includes('C.UTF-8'));
  assert.ok(spec.args.includes('/tmp/lane/work'));
  assert.ok(spec.args.includes('--chdir'));
  assert.ok(spec.args.includes('/bin/sh'));

  const withPrlimit = await detectSandboxEngines({
    platform: 'linux',
    processEnv: {},
    findExec: async name => (name === 'bwrap' || name === 'prlimit' ? `/usr/bin/${name}` : null),
    readFileFn: async () => '0\n',
    execProbe: async () => ({ code: 0, stdout: '', stderr: '' }),
    systemdRun: {},
  });
  assert.equal(withPrlimit.engines.bwrap.prlimitPath, '/usr/bin/prlimit');
  const prlimitSpec = buildSandboxSpawnSpec(withPrlimit.engines.bwrap, {
    laneDir: '/tmp/lane/work',
    runnerPath: '/repo/src/sandbox/lane-runner.mjs',
    rlimits: { cpuSeconds: 120, fsizeBytes: 10_485_760, nofile: 256, nproc: 64 },
    hostHardLimits: { nofile: 512 },
  });
  assert.equal(prlimitSpec.rlimitApplied, true);
  assert.equal(prlimitSpec.rlimitMethod, 'prlimit');
  assert.deepEqual(prlimitSpec.rlimits, {
    coreBytes: 0,
    cpuSeconds: 120,
    fsizeBytes: 10_485_760,
    nofile: 256,
    nproc: 64,
  });
  assert.ok(prlimitSpec.args.includes('/usr/bin/prlimit'));
  assert.ok(prlimitSpec.args.includes('--core=0'));
  assert.ok(prlimitSpec.args.includes('--cpu=120'));
  assert.ok(prlimitSpec.args.includes('--fsize=10485760'));
  assert.ok(prlimitSpec.args.includes('--nofile=256'));
  assert.ok(prlimitSpec.args.includes('--nproc=64'));
  assert.ok(!prlimitSpec.args.some(a => a.startsWith('--as=')));
});

test('T-engine-4: Tier B-Win probes wsl.exe + bwrap and converts Windows paths to /mnt/<drive>', async () => {
  assert.equal(toWslPath('C:\\Users\\devuser\\lane\\work'), '/mnt/c/Users/devuser/lane/work');

  const probe = await detectSandboxEngines({
    platform: 'win32',
    findExec: async name => (name === 'wsl.exe' ? 'C:\\Windows\\System32\\wsl.exe' : null),
    execProbe: async (cmd, args) => {
      assert.match(cmd, /wsl\.exe$/);
      assert.equal(args[0], '--exec');
      assert.equal(args[1], 'bwrap');
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(probe.engines['wsl-bwrap'].available, true);
  assert.equal(probe.recommended.engine, 'wsl-bwrap');
  assert.equal(probe.nativeAppContainer.available, false);
  assert.equal(probe.nativeAppContainer.plannedVersion, 'v2.6');

  const spec = buildSandboxSpawnSpec(probe.engines['wsl-bwrap'], {
    laneDir: 'D:\\data\\lanes\\abc\\work',
    homeDir: 'D:\\data\\lanes\\abc\\home',
    runnerPath: 'C:\\ext\\src\\sandbox\\lane-runner.mjs',
  });
  assert.equal(spec.tier, 'B-Win');
  assert.equal(spec.command, 'C:\\Windows\\System32\\wsl.exe');
  assert.equal(spec.args[0], '--exec');
  assert.equal(spec.args[1], 'bwrap');
  assert.equal(spec.rlimitApplied, true);
  assert.equal(spec.rlimitMethod, 'posix-sh-ulimit');
  assert.deepEqual(spec.rlimits, DEFAULT_BWRAP_RLIMITS);
  assert.ok(spec.args.includes('/bin/sh'));
  assert.ok(spec.args.includes('/mnt/d/data/lanes/abc/work'));
  assert.ok(spec.args.includes('/mnt/d/data/lanes/abc/home'));
  assert.ok(spec.args.includes('/mnt/c/ext/src/sandbox/lane-runner.mjs'));
});

test('T-engine-5: Tier C requires explicit opt-in, emits --permission without child_process, and blocks flag escalation', async () => {
  const onlyWeak = await detectSandboxEngines({
    platform: 'linux',
    processEnv: {},
    findExec: async () => null,
    readFileFn: async () => null,
  });
  assert.equal(onlyWeak.strongAvailable, false);
  assert.throws(
    () => selectSandboxEngine(onlyWeak, { preferredEngine: 'auto', allowWeakSandbox: false, profile: 'public' }),
    /WORKSPACE_SANDBOX_UNAVAILABLE/,
  );
  assert.throws(
    () => selectSandboxEngine(onlyWeak, { preferredEngine: 'weak', allowWeakSandbox: false, profile: 'public' }),
    /WORKSPACE_SANDBOX_UNAVAILABLE/,
  );

  const selected = selectSandboxEngine(onlyWeak, { preferredEngine: 'auto', allowWeakFallback: true, profile: 'public' });
  assert.equal(selected.engine, 'weak-node-permission');
  assert.equal(selected.isolation, 'weak');
  assert.equal(selected.isTrueSandbox, false);

  const spec = buildSandboxSpawnSpec(selected, {
    laneDir: '/tmp/l1/work',
    homeDir: '/tmp/l1/home',
    runnerPath: '/repo/src/sandbox/lane-runner.mjs',
    processEnv: { OPENAI_API_KEY: 'sk-leak', PATH: '/usr/bin' },
  });
  assert.equal(spec.isolation, 'weak');
  assert.equal(spec.isTrueSandbox, false);
  assert.ok(spec.args.includes('--permission'));
  assert.ok(spec.args.includes('--allow-fs-read=/tmp/l1/work'));
  assert.ok(spec.args.includes('--allow-fs-write=/tmp/l1/work'));
  assert.ok(!spec.args.includes('--allow-child-process'));
  assert.equal(spec.env.OPENAI_API_KEY, undefined);

  for (const badFlag of ['--allow-child-process', '--allow-fs-read=/', '--import=./evil.mjs', '--require', '-r', '-r./evil.js', '--inspect=9229', '--inspect-brk', '--debug-port=9229', '--watch']) {
    assert.throws(
      () => buildSandboxSpawnSpec(selected, { laneDir: '/tmp/l1/work', args: [badFlag, 'a.mjs'] }),
      /WORKSPACE_SANDBOX_UNSAFE_FLAG/,
    );
  }
});

test('T-engine-6: buildSandboxSpawnSpec blocks unsafe extraRoBinds, colon specs, image flags, and tmpfs option injection', () => {
  for (const badBind of ['/bot/.env', '/bot/.env.local', '/run/podman/podman.sock', '/tmp/x:/etc:rw', '/', '/etc/passwd', '/home/devuser/.ssh/id_rsa']) {
    assert.throws(
      () => buildSandboxSpawnSpec('docker', { laneDir: '/tmp/l1/work', extraRoBinds: [badBind] }),
      /WORKSPACE_SANDBOX_UNSAFE_MOUNT/,
    );
  }
  assert.throws(
    () => buildSandboxSpawnSpec('podman', { laneDir: '/tmp/l1/work', image: '--privileged' }),
    /WORKSPACE_SANDBOX_UNSAFE_MOUNT/,
  );
  assert.throws(
    () => buildSandboxSpawnSpec('docker', { laneDir: '/tmp/l1/work', tmpfsSize: '128m,exec' }),
    /WORKSPACE_SANDBOX_UNSAFE_MOUNT/,
  );
  assert.throws(
    () => buildSandboxSpawnSpec('docker', { laneDir: '/tmp/l1/work', memory: '1g --privileged' }),
    /WORKSPACE_SANDBOX_UNSAFE_MOUNT/,
  );
  assert.throws(
    () => buildSandboxSpawnSpec('docker', { laneDir: '/tmp/l1/work', pidsLimit: -1 }),
    /WORKSPACE_SANDBOX_UNSAFE_MOUNT/,
  );
});

test('T-engine-7: CORTICO_WSE_BWRAP_PATH override validates executable path, rejects invalid overrides without fallback, and propagates executable', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wse-bwrap-override-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const validExe = join(dir, 'custom-bwrap');
  const nonExec = join(dir, 'nonexec-bwrap');
  const subDir = join(dir, 'bwrap-dir');
  writeFileSync(validExe, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(validExe, 0o755);
  writeFileSync(nonExec, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(nonExec, 0o644);
  mkdirSync(subDir, { recursive: true });

  const probed = [];
  const ok = await detectSandboxEngines({
    platform: 'linux',
    processEnv: { PATH: '/usr/bin:/bin', CORTICO_WSE_BWRAP_PATH: validExe },
    readFileFn: async () => '1\n',
    groupsFn: async () => ['devuser'],
    findExec: async name => (name === 'bwrap' ? '/usr/bin/bwrap' : null),
    execProbe: async (cmd, args) => {
      probed.push({ cmd, args });
      return cmd === validExe ? { code: 0, stdout: '', stderr: '' } : { code: 1, stdout: '', stderr: 'RTM_NEWADDR: Operation not permitted' };
    },
    systemdRun: {},
  });
  assert.equal(ok.engines.bwrap.available, true);
  assert.equal(ok.engines.bwrap.executable, validExe);
  assert.equal(ok.strongAvailable, true);
  assert.equal(ok.recommended.engine, 'bwrap');
  assert.deepEqual(probed.map(p => p.cmd), [validExe]);

  const spawnSpec = buildSandboxSpawnSpec(ok.engines.bwrap, {
    laneDir: join(dir, 'lane-work'),
    runnerPath: '/repo/src/sandbox/lane-runner.mjs',
  });
  assert.equal(spawnSpec.command, validExe);

  for (const badOverride of [
    'relative/bwrap',
    '/tmp/bad bwrap',
    ` ${validExe}`,
    `${validExe}\n--evil`,
    `${validExe}\0`,
    join(dir, 'missing-bwrap'),
    subDir,
    nonExec,
  ]) {
    let resolvedDefaultBwrap = false;
    const bad = await detectSandboxEngines({
      platform: 'linux',
      processEnv: { PATH: '/usr/bin:/bin', CORTICO_WSE_BWRAP_PATH: badOverride },
      readFileFn: async () => '0\n',
      groupsFn: async () => ['devuser'],
      findExec: async name => {
        if (name === 'bwrap') resolvedDefaultBwrap = true;
        return name === 'bwrap' ? '/usr/bin/bwrap' : null;
      },
      execProbe: async () => ({ code: 0, stdout: '', stderr: '' }),
    });
    assert.equal(resolvedDefaultBwrap, false, `must not fall back to PATH bwrap for invalid override ${JSON.stringify(badOverride)}`);
    assert.equal(bad.engines.bwrap.available, false);
    assert.equal(bad.engines.bwrap.executable, undefined);
    assert.match(bad.engines.bwrap.reason, /CORTICO_WSE_BWRAP_PATH/);
    assert.equal(bad.strongAvailable, false);
  }

  const probeFailed = await detectSandboxEngines({
    platform: 'linux',
    processEnv: { PATH: '/usr/bin:/bin', CORTICO_WSE_BWRAP_PATH: validExe },
    readFileFn: async () => '1\n',
    groupsFn: async () => ['devuser'],
    findExec: async () => null,
    execProbe: async cmd => {
      assert.equal(cmd, validExe);
      return { code: 1, stdout: '', stderr: 'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted' };
    },
  });
  assert.equal(probeFailed.engines.bwrap.available, false);
  assert.equal(probeFailed.engines.bwrap.executable, validExe);
  assert.equal(probeFailed.engines.bwrap.apparmorRestricted, true);
  assert.ok(probeFailed.engines.bwrap.remediation.includes(validExe));

  const emptyUnset = await detectSandboxEngines({
    platform: 'linux',
    processEnv: { PATH: '/usr/bin:/bin', CORTICO_WSE_BWRAP_PATH: '' },
    readFileFn: async () => '0\n',
    groupsFn: async () => ['devuser'],
    findExec: async name => (name === 'bwrap' ? '/usr/bin/bwrap' : null),
    execProbe: async cmd => ({ code: cmd === '/usr/bin/bwrap' ? 0 : 1, stdout: '', stderr: '' }),
    systemdRun: {},
  });
  assert.equal(emptyUnset.engines.bwrap.available, true);
  assert.equal(emptyUnset.engines.bwrap.executable, '/usr/bin/bwrap');
});
