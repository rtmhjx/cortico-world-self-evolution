import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createExclusive, renameWithRetry } from '../src/runtime/files.mjs';
import { openWorkspace } from '../src/runtime/index.mjs';

async function makeTempWorkspace(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'workspace-files-'));
  let ws;
  t.after(async () => {
    await ws?.dispose();
    await rm(root, { recursive: true, force: true });
  });
  ws = await openWorkspace({ root, permissions: new Set(['read', 'write']), ...options });
  const invoke = async (name, args) => JSON.parse(await ws.handlers.get(name)(args));
  return { root, ws, invoke };
}

test('T-files-1: atomic edit and write preserve executable file mode', { skip: process.platform === 'win32' }, async t => {
  const { root, invoke } = await makeTempWorkspace(t);
  const scriptPath = join(root, 'run.sh');
  await writeFile(scriptPath, '#!/bin/sh\necho v1\n', 'utf8');
  await chmod(scriptPath, 0o755);

  const read1 = await invoke('workspace_read', { path: 'run.sh' });
  await invoke('workspace_edit', {
    path: 'run.sh',
    version: read1.version,
    edits: [{ oldString: 'echo v1', newString: 'echo v2' }],
  });
  assert.equal((await stat(scriptPath)).mode & 0o777, 0o755);

  const read2 = await invoke('workspace_read', { path: 'run.sh' });
  await invoke('workspace_write', {
    path: 'run.sh',
    version: read2.version,
    text: '#!/bin/sh\necho v3\n',
  });
  assert.equal((await stat(scriptPath)).mode & 0o777, 0o755);
});

test('T-files-2: CRLF file matches LF oldString and normalizes newString to CRLF', async t => {
  const { root, invoke } = await makeTempWorkspace(t);
  const file = join(root, 'crlf.txt');
  await writeFile(file, 'a\r\nb\r\n', 'utf8');
  const { version } = await invoke('workspace_read', { path: 'crlf.txt' });
  await invoke('workspace_edit', {
    path: 'crlf.txt',
    version,
    edits: [{ oldString: 'a\nb', newString: 'x\ny' }],
  });
  assert.equal(await readFile(file, 'utf8'), 'x\r\ny\r\n');
});

test('T-files-3: legacy top-level oldString/newString and no-op edit are handled cleanly', async t => {
  const { root, invoke } = await makeTempWorkspace(t);
  const file = join(root, 'legacy.txt');
  await writeFile(file, 'hello world\n', 'utf8');
  const { version } = await invoke('workspace_read', { path: 'legacy.txt' });
  const res1 = await invoke('workspace_edit', {
    path: 'legacy.txt',
    version,
    oldString: 'world',
    newString: 'cortico',
  });
  assert.equal(await readFile(file, 'utf8'), 'hello cortico\n');

  const noop = await invoke('workspace_edit', {
    path: 'legacy.txt',
    version: res1.version,
    edits: [{ oldString: 'cortico', newString: 'cortico' }],
  });
  assert.equal(noop.unchanged, true);
  assert.equal(noop.version, res1.version);
});

test('T-files-4: NOT_FOUND and AMBIGUOUS errors provide actionable guidance and occurrence count', async t => {
  const { root, invoke } = await makeTempWorkspace(t);
  await writeFile(join(root, 'sample.txt'), 'foo\nfoo\nbar\n', 'utf8');
  const { version } = await invoke('workspace_read', { path: 'sample.txt' });

  await assert.rejects(
    invoke('workspace_edit', { path: 'sample.txt', version, edits: [{ oldString: 'missing', newString: 'z' }] }),
    /WORKSPACE_EDIT_NOT_FOUND.*Copy it exactly/,
  );
  await assert.rejects(
    invoke('workspace_edit', { path: 'sample.txt', version, edits: [{ oldString: 'foo', newString: 'z' }] }),
    /WORKSPACE_EDIT_AMBIGUOUS.*occurs 2 times/,
  );
});

test('T-files-5: workspace_write creates nested dirs, rejects existing without version, and replaces with valid version', async t => {
  const { root, invoke } = await makeTempWorkspace(t);
  const relPath = 'deep/nested/dir/notes.md';
  const created = await invoke('workspace_write', { path: relPath, text: 'initial' });
  assert.equal(created.created, true);
  assert.equal(await readFile(join(root, relPath), 'utf8'), 'initial');

  await assert.rejects(
    invoke('workspace_write', { path: relPath, text: 'duplicate' }),
    /WORKSPACE_EXISTS/,
  );

  const replaced = await invoke('workspace_write', {
    path: relPath,
    text: 'updated content',
    version: created.version,
  });
  assert.equal(replaced.created, false);
  assert.notEqual(replaced.version, created.version);
  assert.equal(await readFile(join(root, relPath), 'utf8'), 'updated content');

  await assert.rejects(
    invoke('workspace_write', { path: relPath, text: 'stale', version: created.version }),
    /WORKSPACE_REVISION_CONFLICT/,
  );
});

test('T-files-6: createExclusive cleans up on abort and never leaves a half-written file', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-excl-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const preAbortedTarget = join(dir, 'pre-aborted.txt');
  const controller1 = new AbortController();
  controller1.abort(new Error('pre-aborted'));
  await assert.rejects(createExclusive(preAbortedTarget, 'payload', controller1.signal));
  assert.equal(existsSync(preAbortedTarget), false);

  const midTarget = join(dir, 'mid-abort.txt');
  const fullText = '0123456789abcdef'.repeat(8192);
  const controller2 = new AbortController();
  queueMicrotask(() => controller2.abort(new Error('mid-aborted')));
  try {
    await createExclusive(midTarget, fullText, controller2.signal);
    assert.equal(await readFile(midTarget, 'utf8'), fullText);
  } catch {
    assert.equal(existsSync(midTarget), false);
    // Subsequent createExclusive must succeed cleanly without EEXIST
    await createExclusive(midTarget, 'recovered');
    assert.equal(await readFile(midTarget, 'utf8'), 'recovered');
  }
});

test('T-files-7: renameWithRetry retries transient EPERM on win32 and rethrows immediately on linux', async () => {
  let winAttempts = 0;
  await renameWithRetry('from', 'to', {
    platform: 'win32',
    async renameFn() {
      winAttempts++;
      if (winAttempts <= 2) {
        const err = new Error('busy');
        err.code = 'EPERM';
        throw err;
      }
    },
  });
  assert.equal(winAttempts, 3);

  let linuxAttempts = 0;
  await assert.rejects(
    renameWithRetry('from', 'to', {
      platform: 'linux',
      async renameFn() {
        linuxAttempts++;
        const err = new Error('perm');
        err.code = 'EPERM';
        throw err;
      },
    }),
    { code: 'EPERM' },
  );
  assert.equal(linuxAttempts, 1);
});

test('T-files-8: workspace_read on a directory returns sorted entries with trailing slash on subdirectories', async t => {
  const { root, invoke } = await makeTempWorkspace(t);
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'b.txt'), 'b');
  await writeFile(join(root, 'a.js'), 'a');

  const dirListing = await invoke('workspace_read', { path: '.' });
  assert.equal(dirListing.type, 'directory');
  assert.equal(dirListing.truncated, false);
  assert.deepEqual(dirListing.entries, ['a.js', 'b.txt', 'src/']);
});

test('T-files-9: multi-page workspace_read works without version and rejects mismatched version', async t => {
  const { root, invoke } = await makeTempWorkspace(t);
  const content = 'A'.repeat(70000) + 'TAIL-END';
  await writeFile(join(root, 'big.txt'), content, 'utf8');

  const page1 = await invoke('workspace_read', { path: 'big.txt' });
  assert.equal(page1.complete, false);
  assert.equal(page1.nextOffset, 65536);

  const page2 = await invoke('workspace_read', { path: 'big.txt', offset: page1.nextOffset });
  assert.equal(page2.complete, true);
  assert.equal(page1.text + page2.text, content);

  await assert.rejects(
    invoke('workspace_read', { path: 'big.txt', offset: page1.nextOffset, version: 'wrong-version' }),
    /WORKSPACE_REVISION_CONFLICT/,
  );
});

test('T-files-10: protectedPaths configured via symlink still blocks writes to canonical target', { skip: process.platform === 'win32' }, async t => {
  const outer = await mkdtemp(join(tmpdir(), 'workspace-prot-'));
  let ws;
  t.after(async () => {
    await ws?.dispose();
    await rm(outer, { recursive: true, force: true });
  });
  const realProtected = join(outer, 'real-secret');
  const linkProtected = join(outer, 'link-secret');
  await mkdir(realProtected);
  await symlink(realProtected, linkProtected);

  ws = await openWorkspace({
    root: outer,
    permissions: new Set(['read', 'write']),
    protectedPaths: [linkProtected],
  });
  const write = args => ws.handlers.get('workspace_write')(args);

  await assert.rejects(
    write({ path: join(realProtected, 'file.txt'), text: 'blocked' }),
    /WORKSPACE_PROTECTED_PATH/,
  );
});
