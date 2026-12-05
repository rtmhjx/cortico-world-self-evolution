import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { makeWorkspace } from '../test-support/workspace.mjs';

test('batch edits match one original version and publish only after every match is valid', async t => {
  const { root, invoke } = await makeWorkspace(t, { permissions: ['read', 'write'] });
  const path = '编码.txt';
  const file = join(root, path);
  const original = '\ufeffalpha\r\nbeta\r\ndup dup\r\n';
  await writeFile(file, original);
  const { version } = await invoke('workspace_read', { path });
  const change = (oldString, newString = '') => ({ oldString, newString });
  const edit = edits => invoke('workspace_edit', { path, version, edits });
  for (const [edits, message] of [
    [[change('alpha'), change('not there')], /NOT_FOUND/],
    [[change('alpha'), change('dup')], /AMBIGUOUS/],
    [[change('alpha'), change('pha')], /OVERLAP/],
  ]) {
    await assert.rejects(edit(edits), message);
    assert.equal(await readFile(file, 'utf8'), original);
  }
  const commit = await edit([change('beta', '$&'), change('alpha', 'beta')]);
  assert.equal(commit.replacements, 2);
  assert.equal(await readFile(file, 'utf8'), '\ufeffbeta\r\n$&\r\ndup dup\r\n');
  await assert.rejects(edit([change('beta')]), /REVISION_CONFLICT/);
  const [a, b] = await Promise.allSettled(['first', 'second'].map(word =>
    invoke('workspace_edit', { path, version: commit.version, edits: [change('beta', word)] })));
  assert.deepEqual([a.status, b.status].sort(), ['fulfilled', 'rejected']);
  const { version: current } = await invoke('workspace_read', { path });
  await invoke('workspace_edit', { path, version: current, oldString: '$&', newString: '旧接口' });
  assert.match(await readFile(file, 'utf8'), /旧接口/);
});
