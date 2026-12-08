import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildSandboxSpawnSpec } from '../src/sandbox/engines.mjs';
import { RunnerClient } from '../src/sandbox/lanes.mjs';
import { tempArea } from '../test-support/workspace.mjs';

const execFileAsync = promisify(execFile);
const runnerPath = fileURLToPath(new URL('../src/sandbox/lane-runner.mjs', import.meta.url));

test('T-runner-1: lane-runner rejects leaked host API keys/tokens on startup', async t => {
  const { root } = tempArea(t);
  const workDir = join(root, 'work');
  await mkdir(workDir, { recursive: true });

  for (const [k, v] of [
    ['OPENAI_API_KEY', 'sk-proj-secret0123456789'],
    ['HOST_VAR', 'ghp_1234567890abcdef'],
    ['GH_PAT', 'github_pat_1234567890abcdef'],
    ['SLACK_VAR', 'xoxb-1234567890-abcdef'],
    ['AWS_ACCESS_KEY_ID', 'ASIAIOSFODNN7EXAMPLE'],
    ['CORTICO_TOKEN', 'internal-secret'],
  ]) {
    await assert.rejects(
      execFileAsync(process.execPath, [runnerPath, '--root', workDir], {
        timeout: 3000,
        killSignal: 'SIGKILL',
        env: { PATH: process.env.PATH, HOME: workDir, LANG: 'C.UTF-8', [k]: v },
        encoding: 'utf8',
      }),
      /WORKSPACE_SANDBOX_CREDENTIAL_LEAK/,
    );
  }
});

test('T-runner-2: lane-runner operates end-to-end under Tier C node --permission over NDJSON stdio', async t => {
  const { root } = tempArea(t);
  const workDir = join(root, 'work');
  const homeDir = join(root, 'home');
  await mkdir(join(workDir, '.git'), { recursive: true });
  await mkdir(homeDir, { recursive: true });
  await writeFile(join(workDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');

  const spec = buildSandboxSpawnSpec('weak-node-permission', {
    laneDir: workDir,
    homeDir,
    runnerPath,
  });
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const client = new RunnerClient(child);
  t.after(() => client.kill());

  const pong = await client.ping();
  assert.equal(pong.pong, true);
  assert.equal(pong.mode, 'weak');
  assert.equal(pong.childAllowed, false);
  assert.equal(pong.credentialFree, true);
  assert.ok(!pong.envKeys.includes('OPENAI_API_KEY'));

  const written = await client.write({ path: 'src/app.mjs', text: 'export const v = 1;\n', createOnly: true });
  assert.equal(written.path, 'src/app.mjs');
  const listed = await client.list('.');
  assert.deepEqual(listed.entries, ['src/']);
  assert.ok(!listed.entries.includes('.git/'));

  const readRes = await client.read({ path: 'src/app.mjs' });
  assert.equal(readRes.text, 'export const v = 1;\n');

  const editRes = await client.edit({
    path: 'src/app.mjs',
    edits: [{ oldString: 'v = 1;', newString: 'v = 2;' }],
  });
  assert.equal(editRes.replacements, 1);
  assert.equal((await client.read({ path: 'src/app.mjs' })).text, 'export const v = 2;\n');

  // Weak mode disables child_process in run()
  await assert.rejects(
    client.run({ command: 'echo', args: ['hi'] }),
    /WORKSPACE_SANDBOX_RUN_RESTRICTED/,
  );

  await client.shutdown();
});

test('T-runner-3: lane-runner blocks path traversal, .git access, and symlink escapes', { skip: process.platform === 'win32' }, async t => {
  const { root } = tempArea(t);
  const workDir = join(root, 'work');
  const homeDir = join(root, 'home');
  const outsideFile = join(root, 'secret.txt');
  const outsideDir = join(root, 'outside-dir');
  await mkdir(join(workDir, '.git', 'hooks'), { recursive: true });
  await mkdir(homeDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await writeFile(outsideFile, 'host-secret\n');
  await writeFile(join(outsideDir, 'flag.txt'), 'secret-flag\n');
  await writeFile(join(workDir, '.git', 'config'), '[core]\n');
  await symlink(outsideFile, join(workDir, 'evil-link.txt'));
  await symlink(outsideDir, join(workDir, 'evil-dir'));
  await symlink(join(outsideDir, 'dangling-target.txt'), join(workDir, 'dangling-link.txt'));
  await symlink('.', join(workDir, 'self-link'));

  const spec = buildSandboxSpawnSpec('weak-node-permission', { laneDir: workDir, homeDir, runnerPath });
  const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ['pipe', 'pipe', 'pipe'] });
  const client = new RunnerClient(child);
  t.after(() => client.kill());

  for (const badPath of ['../secret.txt', outsideFile, '.git/config', '.git/hooks/post-checkout', 'sub/../../.git/HEAD', 'evil-link.txt', 'evil-dir/flag.txt', 'dangling-link.txt', 'self-link']) {
    await assert.rejects(client.read({ path: badPath }), /WORKSPACE_PATH_OUTSIDE/);
    await assert.rejects(client.write({ path: badPath, text: 'pwn' }), /WORKSPACE_PATH_OUTSIDE/);
  }
  await assert.rejects(client.list('.git'), /WORKSPACE_PATH_OUTSIDE/);
  await assert.rejects(client.list('evil-dir'), /WORKSPACE_NOT_DIRECTORY|WORKSPACE_PATH_OUTSIDE/);

  await client.shutdown();
});

test('T-runner-4: lane-runner run() enforces minimal env, timeout kill, and bounded output when child_process is enabled', async t => {
  const { root } = tempArea(t);
  const workDir = join(root, 'work');
  await mkdir(workDir, { recursive: true });
  await writeFile(join(workDir, 'marker.txt'), 'ok');

  const child = spawn(process.execPath, [runnerPath, '--root', workDir, '--mode', 'sandbox'], {
    cwd: workDir,
    env: {
      PATH: process.env.PATH,
      HOME: workDir,
      LANG: 'C.UTF-8',
      LANE_ROOT: workDir,
      UNRELATED_HOST_VAR: 'should-be-stripped',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const client = new RunnerClient(child);
  t.after(() => client.kill());

  const pong = await client.ping();
  assert.equal(pong.childAllowed, true);
  assert.ok(!pong.envKeys.includes('UNRELATED_HOST_VAR'));

  const envCheck = await client.run({
    command: process.execPath,
    args: ['-e', 'process.stdout.write(JSON.stringify(Object.keys(process.env).sort()))'],
  });
  assert.equal(envCheck.exitCode, 0);
  assert.deepEqual(JSON.parse(envCheck.stdout), ['HOME', 'LANG', 'NODE_NO_WARNINGS', 'PATH']);

  const big = await client.run({
    command: process.execPath,
    args: ['-e', 'process.stdout.write("A".repeat(4096))'],
    maxOutputBytes: 1024,
  });
  assert.equal(big.truncated, true);
  assert.equal(big.stdout.length, 1024);
  assert.equal(big.stdoutBytes, 4096);

  const timedOut = await client.run({
    command: process.execPath,
    args: ['-e', 'setInterval(() => {}, 5000)'],
    timeoutMs: 150,
  });
  assert.equal(timedOut.timedOut, true);

  await client.shutdown();
});
