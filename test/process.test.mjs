import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeWorkspace, tempArea } from '../test-support/workspace.mjs';
import { getEnv, normalizeSpawnEnv, windowsSystemPath } from '../src/runtime/env.mjs';
import { buildIsolatedCommand, classifyExitDiagnostic } from '../src/runtime/linux-scope.mjs';
import { scriptArguments } from '../src/runtime/shell.mjs';
import { spawnCommand } from '../src/runtime/process.mjs';
import { createCapture } from '../src/runtime/output.mjs';

test('capture keeps exact head and tail across partial fills, shifts and oversized chunks', () => {
  const capture = createCapture(3, 5);
  let full = '';
  for (const chunk of ['12', '3456', '7', '89', 'abcdefghi', 'j', '', 'kl']) {
    full += chunk;
    capture.push(Buffer.from(chunk));
    const omitted = full.length - 8;
    assert.equal(capture.bytes, full.length);
    assert.equal(capture.tailText(5), full.slice(-5));
    assert.equal(capture.result().output, omitted > 0
      ? full.slice(0, 3) + '\n[… ' + omitted + ' bytes omitted …]\n' + full.slice(-5) : full);
  }
});

test('T-proc-1: head + tail ring capture retains START and END-MARKER with exact omitted byte count', async t => {
  const { run } = await makeWorkspace(t, { isolateScope: false });
  const line = '0123456789\n'; // 11 bytes per line
  const lineCount = 300000;
  const expectedTotalBytes = Buffer.byteLength('START\n') + lineCount * Buffer.byteLength(line) + Buffer.byteLength('END-MARKER\n');
  const expectedOmitted = expectedTotalBytes - 4000 - 12000;

  const res = await run({
    command: process.execPath,
    args: ['-e', `process.stdout.write('START\\n' + ${JSON.stringify(line)}.repeat(${lineCount}) + 'END-MARKER\\n')`],
  });
  assert.equal(res.code, 0);
  assert.equal(res.truncated, true);
  assert.equal(res.enforcement, undefined);
  assert.ok(res.output.startsWith('START\n'));
  assert.ok(res.output.endsWith('END-MARKER\n'));

  const markers = [...res.output.matchAll(/\[… (\d+) bytes omitted …\]/g)];
  assert.equal(markers.length, 1);
  assert.equal(Number(markers[0][1]), expectedOmitted);
});

test('T-proc-2: non-existent cwd throws WORKSPACE_CWD_NOT_FOUND', async t => {
  const { run } = await makeWorkspace(t);
  await assert.rejects(
    run({ command: process.execPath, args: ['-v'], cwd: 'no/such/dir' }),
    /WORKSPACE_CWD_NOT_FOUND/,
  );
});

test('T-proc-3: missing executable throws WORKSPACE_COMMAND_NOT_FOUND', async t => {
  const { run } = await makeWorkspace(t, { isolateScope: false });
  await assert.rejects(run({ command: 'definitely-not-a-cmd-xyz' }), /WORKSPACE_COMMAND_NOT_FOUND/);
  const res = await run({ command: process.execPath, args: ['-e', 'process.exit(23)'] });
  assert.equal(res.code, 23);
});

test('T-proc-4: 20000-char PowerShell script runs via temp .ps1 and cleans up afterward without CLIXML noise', { skip: process.platform !== 'win32' }, async t => {
  const { run } = await makeWorkspace(t);
  const beforeTmp = new Set(await readdir(tmpdir()));
  const padding = '# ' + 'x'.repeat(20000) + '\n';
  const res = await run({ script: `${padding}Write-Output "PS-LONG-OK-中文"` });
  assert.equal(res.code, 0);
  assert.match(res.output, /PS-LONG-OK-中文/);
  assert.doesNotMatch(res.output, /#< CLIXML/);
  const shortRes = await run({ script: 'Write-Output "PS-SHORT-OK-中文"' });
  assert.equal(shortRes.code, 0);
  assert.match(shortRes.output, /PS-SHORT-OK-中文/);
  assert.doesNotMatch(shortRes.output, /#< CLIXML/);
  const afterTmp = await readdir(tmpdir());
  const leaked = afterTmp.filter(name => name.startsWith('cortico-ws-') && name.endsWith('.ps1') && !beforeTmp.has(name));
  assert.deepEqual(leaked, []);
});

test('T-proc-4b: win32 scriptArguments suppresses CLIXML progress and spills >30000 base64 chars to UTF-8 BOM .ps1', async t => {
  const shortRun = scriptArguments('Write-Output "ok"', { platform: 'win32' });
  assert.deepEqual(shortRun.args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
  const decodedShort = Buffer.from(shortRun.args[4], 'base64').toString('utf16le');
  assert.match(decodedShort, /\$ProgressPreference = 'SilentlyContinue'/);

  const { root: dir } = tempArea(t);
  const longScript = '# ' + '中文A'.repeat(8000) + '\nWrite-Output "ok"';
  const { args, cleanup } = scriptArguments(longScript, { platform: 'win32', tmpDir: dir });
  assert.deepEqual(args.slice(0, 6), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File']);
  const ps1Path = args[6];
  assert.equal(existsSync(ps1Path), true);
  const raw = await readFile(ps1Path);
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.match(raw.toString('utf8'), /\$ProgressPreference = 'SilentlyContinue'/);
  assert.match(raw.toString('utf8'), /中文A/);
  await cleanup();
  assert.equal(existsSync(ps1Path), false);
});

test('T-proc-5: command without args defaults args to empty array', async t => {
  const { run } = await makeWorkspace(t);
  const res = await run({ command: process.execPath });
  assert.equal(res.code, 0);
});

test('argv preserves literal arguments and envDenylist filters the child environment', async t => {
  const processEnv = { ...process.env, WORKSPACE_TEST_VISIBLE: 'seen', WORKSPACE_TEST_BLOCKED: 'hidden' };
  const { run } = await makeWorkspace(t, { processEnv, envDenylist: ['WORKSPACE_TEST_BLOCKED'] });
  const arg = '中文 "quotes" & spaces';
  const probe = 'console.log(JSON.stringify([process.argv[1],process.env.WORKSPACE_TEST_VISIBLE,process.env.WORKSPACE_TEST_BLOCKED]))';
  const res = await run({ command: process.execPath, args: ['-e', probe, arg] });
  assert.equal(res.code, 0);
  assert.deepEqual(JSON.parse(res.output), [arg, 'seen', null]);
  assert.equal(processEnv.WORKSPACE_TEST_BLOCKED, 'hidden');
});

test('execution timeout terminates a background command and persists its reason', async t => {
  const { run, job } = await makeWorkspace(t, { durable: true });
  const { id } = await run({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], waitMs: 0, timeoutMs: 300 });
  await t.waitFor(async () => assert.equal((await job({ action: 'read', id })).state, 'timed-out'), { timeout: 10000 });
  assert.equal((await job({ action: 'read', id })).result.reason, 'timeout');
});

test('Linux scope selection retains argv boundaries and distinguishes confirmed from suspected OOM', () => {
  const argv = ['program', 'literal $HOME', '空 格'];
  const options = { platform: 'linux', env: {}, isolateScope: true, systemdRunPath: 'systemd-run', unitName: 'unit' };
  assert.deepEqual(buildIsolatedCommand(argv, { ...options, isolateScope: false }), { argv });
  const older = buildIsolatedCommand(argv, { ...options, systemdVersion: 252 });
  const current = buildIsolatedCommand(argv, { ...options, systemdVersion: 254 });
  assert.ok(!older.argv.includes('--expand-environment=no') && !older.argv.includes('OOMPolicy=kill'));
  assert.ok(current.argv.includes('--expand-environment=no') && current.argv.includes('OOMPolicy=kill'));
  assert.deepEqual(current.argv.slice(-argv.length), argv);
  assert.equal(current.enforcement, 'systemd-user-scope');
  assert.equal(classifyExitDiagnostic({ scopeResult: 'oom-kill' }).oomKilled, true);
  assert.equal(classifyExitDiagnostic({ signal: 'SIGKILL' }).suspectedOom, true);
  assert.equal(classifyExitDiagnostic({ code: 137 }).oomKilled, undefined);
});

test('scope startup replays only a bounded tail and accounts for every pre-confirmation byte', { skip: process.platform !== 'linux' }, async t => {
  const { root } = tempArea(t);
  const size = 8 * 1024 * 1024;
  const script = 'process.stdout.write(Buffer.alloc(' + size + ', 120), () => setTimeout(() => {' +
    'require("node:fs").writeSync(3, "1"); process.stdout.write("end") }, 100))';
  const live = createCapture(0, 4000);
  let forwarded = 0;
  const result = await spawnCommand({ argv: [process.execPath, '-e', script], unitName: 'fixture' }, {
    cwd: root, onChunk: (buf, skipped) => { forwarded += buf.length; live.push(buf, skipped); },
  });
  assert.equal(result.scopeStarted, true);
  assert.equal(result.truncated, true);
  assert.ok(forwarded < size / 2);
  assert.equal(live.bytes, size + 3);
  assert.equal(live.tailText(), 'x'.repeat(3997) + 'end');
});

test('cancelling a job closes the inherited output pipes of its descendants', async t => {
  const { root, run, job } = await makeWorkspace(t, { durable: true });
  const marker = join(root, 'descendant-started');
  const child = 'require("node:fs").writeFileSync(process.argv[1], "ready"); setTimeout(() => {}, 30000)';
  const parent = 'require("node:child_process").spawn(process.execPath, ["-e", process.argv[1], process.argv[2]], { stdio: "inherit" })';
  const { id } = await run({ command: process.execPath, args: ['-e', parent, child, marker], waitMs: 0 });
  await t.waitFor(() => assert.ok(existsSync(marker)), { timeout: 10000 });
  await job({ action: 'cancel', id });
  await t.waitFor(async () => assert.equal((await job({ action: 'read', id })).state, 'cancelled'), { timeout: 10000 });
});

test('T-proc-2b: regular file cwd throws WORKSPACE_CWD_NOT_FOUND', async t => {
  const { root, run } = await makeWorkspace(t);
  await writeFile(join(root, 'plain.txt'), 'not a directory');
  await assert.rejects(
    run({ command: process.execPath, args: ['-v'], cwd: 'plain.txt' }),
    /WORKSPACE_CWD_NOT_FOUND/,
  );
});

test('env normalization deduplicates Windows case-colliding keys and falls back to SystemRoot', () => {
  assert.equal(getEnv({ Path: 'C:\\a', PATH: 'C:\\b' }, 'path', 'win32'), 'C:\\b');
  assert.equal(getEnv({ Path: 'C:\\a', PATH: 'C:\\b' }, 'path', 'linux'), undefined);
  assert.equal(
    windowsSystemPath({ systemroot: 'D:\\Win' }, 'System32', 'cmd.exe'),
    'D:\\Win\\System32\\cmd.exe',
  );
  const previousSystemRoot = process.env.SystemRoot;
  delete process.env.SystemRoot;
  try {
    assert.equal(windowsSystemPath({ SystemRoot: '   ' }, 'System32', 'cmd.exe'), 'C:\\Windows\\System32\\cmd.exe');
  } finally {
    if (previousSystemRoot !== undefined) process.env.SystemRoot = previousSystemRoot;
  }

  const normalized = normalizeSpawnEnv(
    { Path: 'C:\\old', PATH: 'C:\\new', SECRET: '1', GIT_DIR: '/bad/git', git_work_tree: '/bad/wt', KEEP: 'ok' },
    ['secret'],
    { stripGit: true, extra: { keep: 'override' }, platform: 'win32' },
  );
  assert.deepEqual(normalized, { PATH: 'C:\\new', keep: 'override' });
});

test('windowsAgentCommand fails with WORKSPACE_SUBAGENT_WINDOWS_SUPERVISOR_UNAVAILABLE and cleans up temp dir', async t => {
  const { root } = tempArea(t);
  const modUrl = new URL('../src/runtime/windows-agent.mjs', import.meta.url).href;
  const probe = `
    import { windowsAgentCommand } from ${JSON.stringify(modUrl)};
    try {
      await windowsAgentCommand(['node', '-v'], undefined, { SystemRoot: ${JSON.stringify(root)} });
      process.exit(1);
    } catch (error) {
      console.error(error.message);
      process.exit(error.message.includes('WORKSPACE_SUBAGENT_WINDOWS_SUPERVISOR_UNAVAILABLE') ? 0 : 2);
    }
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /WORKSPACE_SUBAGENT_WINDOWS_SUPERVISOR_UNAVAILABLE/);
  assert.deepEqual(await readdir(root), []);
});

test('linux scope launcher suppresses oom_score_adj permission errors without polluting stderr', { skip: process.platform !== 'linux' }, () => {
  const built = buildIsolatedCommand(['echo', 'ok'], {
    platform: 'linux', env: {}, isolateScope: true, systemdRunPath: 'systemd-run', unitName: 'unit',
  });
  const launcher = built.argv[built.argv.indexOf('/bin/sh') + 2];
  assert.match(launcher, /2>\/dev\/null \|\| :/);
  const patched = launcher.replace('/proc/self/oom_score_adj', '/proc/1/oom_score_adj');
  const res = spawnSync('/bin/sh', ['-c', patched, 'cortico-workspace', '400', process.execPath, '-e', 'process.stdout.write("clean\\n")'], {
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  assert.equal(res.status, 0);
  assert.equal(res.stdout, 'clean\n');
  assert.equal(res.stderr, '');
});
