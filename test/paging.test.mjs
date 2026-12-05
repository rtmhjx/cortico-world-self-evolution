import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { makeWorkspace } from '../test-support/workspace.mjs';

test('paging errors identify the bad argument and preserve versioned and unversioned seeks', async t => {
  const { root, invoke } = await makeWorkspace(t, { permissions: ['read'] });
  const path = '分页.txt';
  const read = args => invoke('workspace_read', { path, ...args });
  await writeFile(join(root, path), 'abc你defghijkl');

  const first = await read({ limit: 4 });
  assert.equal(first.text, 'abc');
  assert.equal(first.nextOffset, 3);
  assert.equal(first.offset, undefined);
  assert.equal(first.size, undefined);

  const unversionedSeek = await read({ offset: 9 });
  assert.equal(unversionedSeek.text, 'ghijkl');
  assert.equal(unversionedSeek.complete, true);

  await assert.rejects(read({ offset: -1 }), /offset must be a non-negative/);
  await assert.rejects(read({ offset: 1.5 }), /offset must be a non-negative/);
  await assert.rejects(read({ limit: 3 }), /limit must be an integer.*4.*262144/);
  await assert.rejects(read({ limit: 262145 }), /limit must be an integer.*4.*262144/);

  const next = await read({ offset: first.nextOffset, version: first.version, limit: 4 });
  assert.equal(next.text, '你d');
  const seek = await read({ offset: 9, version: first.version });
  assert.equal(seek.text, 'ghijkl');
  assert.equal(seek.complete, true);

  await writeFile(join(root, path), 'updated');
  await assert.rejects(read({ offset: 9, version: first.version }), /WORKSPACE_REVISION_CONFLICT.*offset 0.*version/);
  const fresh = await read({ offset: 0 });
  assert.equal(fresh.text, 'updated');
  assert.notEqual(fresh.version, first.version);
});

test('every UTF-8 boundary is seekable without a version, including a BOM inside the file', async t => {
  const { root, invoke } = await makeWorkspace(t);
  const path = 'unicode';
  const content = 'aé你😀\uFEFFz';
  await writeFile(join(root, path), '\uFEFF' + content);
  const read = args => invoke('workspace_read', { path, ...args });
  let offset = 3;
  for (const char of content) {
    const suffix = Buffer.from('\uFEFF' + content).subarray(offset).toString();
    assert.equal((await read({ offset })).text, suffix);
    for (let n = 1; n < Buffer.byteLength(char); n++) {
      await assert.rejects(read({ offset: offset + n }), /WORKSPACE_INVALID_UTF8/);
    }
    offset += Buffer.byteLength(char);
  }
  for (let limit = 4; limit <= 8; limit++) {
    let cursor = 0, text = '';
    for (;;) {
      const page = await read({ offset: cursor, limit });
      text += page.text;
      assert.ok(page.nextOffset > cursor);
      cursor = page.nextOffset;
      if (page.complete) break;
    }
    assert.equal(cursor, offset);
    assert.equal(text, content);
  }
  assert.deepEqual(await read({ offset }), { ...(await read({ offset: 0 })), text: '', nextOffset: offset });
});

test('malformed final sequences, invalid interior bytes and binary data fail on the affected page', async t => {
  const { root, invoke } = await makeWorkspace(t);
  const path = 'bytes';
  for (const [tail, error] of [[[0xe2, 0x82], /WORKSPACE_INVALID_UTF8/], [[0xff, 0x41], /WORKSPACE_INVALID_UTF8/], [[0], /WORKSPACE_BINARY_FILE/]]) {
    await writeFile(join(root, path), Buffer.from([65, 66, 67, ...tail]));
    await assert.rejects(invoke('workspace_read', { path }), error);
  }
  await writeFile(join(root, path), '');
  const page = await invoke('workspace_read', { path });
  assert.deepEqual([page.text, page.nextOffset, page.complete], ['', 0, true]);

  await writeFile(join(root, path), '\uFEFF😀');
  const bomPage = await invoke('workspace_read', { path, limit: 4 });
  assert.deepEqual([bomPage.text, bomPage.nextOffset, bomPage.complete], ['', 3, false]);
  const emojiPage = await invoke('workspace_read', { path, offset: bomPage.nextOffset, limit: 4 });
  assert.deepEqual([emojiPage.text, emojiPage.nextOffset, emojiPage.complete], ['😀', 7, true]);
});
