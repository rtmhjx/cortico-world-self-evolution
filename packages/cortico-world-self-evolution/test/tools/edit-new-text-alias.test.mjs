import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { lineHash } from '../../src/algos/lines.mjs';
import { applyEditsDetailed, editList } from '../../src/algos/match.mjs';
import { workspaceEdit } from '../../src/tools/edit.mjs';
import { createWorld } from '../../src/world.mjs';

const WRONG_NEW_ALIAS_KEYS = [
  'newText',
  'new_text',
  'new_string',
  'replacement',
  'replace',
  'replaceWith',
  'text',
  'content',
  'value',
];

test('all recognized wrong new-text alias keys emit rename hints across editList, applyEditsDetailed, and workspaceEdit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wse-new-alias-'));
  const file = join(dir, 'sample.txt');
  const stateDir = join(dir, 'state');
  await writeFile(file, 'alpha\nbeta\n', 'utf8');
  t.after(() => rm(dir, { recursive: true, force: true }));

  for (const key of WRONG_NEW_ALIAS_KEYS) {
    const expectedTop = `edits[0].new must be a string (use "" to delete). Expected {old, new}. Unexpected "${key}" (rename "${key}" -> "new").`;
    const expectedIdx1 = `edits[1].new must be a string (use "" to delete). Expected {old, new}. Unexpected "${key}" (rename "${key}" -> "new").`;
    const checkTop = err => err instanceof TypeError && err.message === expectedTop && !err.message.includes('PRIVATE');
    const checkIdx1 = err => err instanceof TypeError && err.message === expectedIdx1 && !err.message.includes('PRIVATE');

    // String values on editList and applyEditsDetailed
    assert.throws(() => editList({ old: 'alpha', [key]: 'PRIVATE' }), checkTop);
    assert.throws(
      () => applyEditsDetailed('alpha\nbeta\n', [{ old: 'alpha', new: 'ALPHA' }, { old: 'beta', [key]: 'PRIVATE' }]),
      checkIdx1,
    );

    // Non-string defined values still trigger rename advice (Object.hasOwn && !== undefined)
    assert.throws(() => editList({ old: 'alpha', [key]: 123 }), checkTop);
    assert.throws(() => applyEditsDetailed('alpha\n', [{ old: 'alpha', [key]: null }]), checkTop);

    // workspaceEdit forwards both top-level and nested wrong keys without modifying files
    await assert.rejects(
      () => workspaceEdit({ path: 'sample.txt', old: 'alpha', [key]: 'PRIVATE' }, { rootDir: dir, stateDir }),
      checkTop,
    );
    await assert.rejects(
      () => workspaceEdit(
        { path: 'sample.txt', edits: [{ old: 'alpha', new: 'ALPHA' }, { old: 'beta', [key]: 'PRIVATE' }] },
        { rootDir: dir, stateDir },
      ),
      checkIdx1,
    );
  }

  // Batch and single-edit rejections never mutate target file or create stateDir backups
  assert.equal(await readFile(file, 'utf8'), 'alpha\nbeta\n');
  await assert.rejects(stat(stateDir), { code: 'ENOENT' });
});

test('invalidNewError handles undefined, inherited prototype, null-prototype, N:hh+ anchor, and multi-key ordering safely', async t => {
  // undefined value is ignored
  assert.throws(
    () => applyEditsDetailed('alpha\n', [{ old: 'alpha', new_text: undefined }]),
    err => err instanceof TypeError && err.message === 'edits[0].new must be a string (use "" to delete). Expected {old, new}.',
  );

  // Inherited prototype property is ignored by Object.hasOwn
  const protoEdit = Object.create({ new_text: 'INHERITED' });
  protoEdit.old = 'alpha';
  assert.throws(
    () => applyEditsDetailed('alpha\n', [protoEdit]),
    err => err instanceof TypeError && err.message === 'edits[0].new must be a string (use "" to delete). Expected {old, new}.',
  );

  // Null-prototype object works cleanly with Object.hasOwn
  const nullProtoEdit = Object.assign(Object.create(null), { old: 'alpha', new_text: 'PRIVATE' });
  assert.throws(
    () => editList(nullProtoEdit),
    err => err instanceof TypeError
      && err.message === 'edits[0].new must be a string (use "" to delete). Expected {old, new}. Unexpected "new_text" (rename "new_text" -> "new").',
  );

  // N:hh+ insert anchor combines rename hint with empty-string insert note
  const at = `1:${lineHash('alpha')}+`;
  assert.throws(
    () => editList({ at, new_text: 'inserted' }),
    err => err instanceof TypeError
      && err.message === 'edits[0].new must be a string (use "" to delete). Expected {at, new}. Unexpected "new_text" (rename "new_text" -> "new"). With N:hh+, an empty string inserts nothing.',
  );
  assert.equal(applyEditsDetailed('alpha\n', [{ at, new: '' }]).changed, false);

  // Multiple wrong keys emit ordered summary without echoing arbitrary keys or values
  const dir = await mkdtemp(join(tmpdir(), 'wse-new-alias-multi-'));
  const file = join(dir, 'demo.txt');
  await writeFile(file, 'a\nb\n', 'utf8');
  t.after(() => rm(dir, { recursive: true, force: true }));

  const bad = { old: 'b', new: null, new_text: 'PRIVATE', replace: null, value: 1, 'PRIVATE_KEY\n': 'PRIVATE' };
  const expectedMulti = 'edits[0].new must be a string (use "" to delete). Expected {old, new}. Unexpected keys "new_text", "replace", "value". Use only "new" for the replacement.';
  await assert.rejects(
    () => workspaceEdit({ path: 'demo.txt', ...bad }, { rootDir: dir }),
    err => err instanceof TypeError && err.message === expectedMulti && !/PRIVATE|\n/.test(err.message),
  );
  await assert.rejects(
    () => workspaceEdit({ path: 'demo.txt', edits: [{ old: 'a', new: 'A' }, bad] }, { rootDir: dir }),
    err => err instanceof TypeError
      && err.message === expectedMulti.replace('edits[0]', 'edits[1]')
      && !/PRIVATE|\n/.test(err.message),
  );
  assert.equal(await readFile(file, 'utf8'), 'a\nb\n');
});

test('world workspace_edit rejects mistyped new_text and succeeds on normal edits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wse-new-alias-world-'));
  const rootDir = join(dir, 'ws');
  const stateDir = join(dir, 'state');
  const file = join(rootDir, 'note.txt');
  await mkdir(rootDir, { recursive: true });
  const world = createWorld({ rootDir, stateDir, permissions: ['write'] });
  t.after(async () => {
    await world.stop({ cancelAll: true });
    await rm(dir, { recursive: true, force: true });
  });
  const editTool = world.handlers.get('workspace_edit');
  await writeFile(file, 'hello world\nsecond line\n', 'utf8');

  await assert.rejects(
    () => editTool({ path: 'note.txt', old: 'hello', new_text: 'hi' }),
    err => err instanceof TypeError
      && err.message === 'edits[0].new must be a string (use "" to delete). Expected {old, new}. Unexpected "new_text" (rename "new_text" -> "new").',
  );
  await assert.rejects(
    () => editTool({ path: 'note.txt', edits: [{ old: 'hello', new_text: 'hi' }] }),
    err => err instanceof TypeError
      && err.message === 'edits[0].new must be a string (use "" to delete). Expected {old, new}. Unexpected "new_text" (rename "new_text" -> "new").',
  );
  assert.equal(await readFile(file, 'utf8'), 'hello world\nsecond line\n');

  // Normal edits via { old, new }, { oldString, newString }, and anchor { at, new } succeed
  const r1 = await editTool({ path: 'note.txt', old: 'hello', new: 'hi' });
  assert.match(r1, /1 replacement/);
  const r2 = await editTool({ path: 'note.txt', edits: [{ oldString: 'second line', newString: 'line two' }] });
  assert.match(r2, /1 replacement/);
  const r3 = await editTool({ path: 'note.txt', edits: [{ at: `1:${lineHash('hi world')}`, new: 'hey world' }] });
  assert.match(r3, /1 replacement/);
  assert.equal(await readFile(file, 'utf8'), 'hey world\nline two\n');
});
