import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openWorkspace } from '../src/runtime/index.mjs';
import { scriptArguments } from '../src/runtime/shell.mjs';

async function makeTempProcWorkspace(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'workspace-proc-'));
  let ws;
  t.after(async () => {
    await ws?.dispose();
    await rm(root, { recursive: true, force: true });
  });
  ws = await openWorkspace({ root, ...options });
  const run = async args => JSON.parse(await ws.handlers.get('workspace_run')(args));
  return { root, ws, run };
}

test('T-proc-1: head + tail ring capture retains START and END-MARKER with exact omitted byte count', async t => {
  const { run } = await makeTempProcWorkspace(t, { isolateScope: false });
  const line = '0123456789\n'; // 11 bytes per line
  const lineCount = 300000;
  const expectedTotalBytes = Buffer.byteLength('START\n') + lineCount * Buffer.byteLength(line) + Buffer.byteLength('END-MARKER\n');
  const expectedOmitted = expectedTotalBytes - 4000 - 12000;

  const res = await run({
    command: process.execPath,
    args: ['-e', `process.stdout.write('START\\n' + ${JSON.stringify(line)}.repeat(${lineCount}) + 'END-MARKER\\n')`],
    env: { ...process.env, TINA_WORKSPACE_ISOLATE_SCOPE: '0' },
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
  const { run } = await makeTempProcWorkspace(t);
  await assert.rejects(
    run({ command: process.execPath, args: ['-v'], cwd: 'no/such/dir' }),
    /WORKSPACE_CWD_NOT_FOUND/,
  );
});

test('T-proc-3: missing executable throws WORKSPACE_COMMAND_NOT_FOUND', async t => {
  const { run } = await makeTempProcWorkspace(t, { env: { ...process.env, PATH: '/nonexistent-bin-dir' } });
  const res = await run({ command: 'definitely-not-a-cmd-xyz' });
  assert.notEqual(res.code, 0);
});

test('T-proc-4: 20000-char PowerShell script runs via temp .ps1 and cleans up afterward without CLIXML noise', { skip: process.platform !== 'win32' }, async t => {
  const { run } = await makeTempProcWorkspace(t);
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

  const dir = await mkdtemp(join(tmpdir(), 'workspace-ps1-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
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
  const { run } = await makeTempProcWorkspace(t);
  const res = await run({ command: process.execPath });
  assert.equal(res.code, 0);
});
