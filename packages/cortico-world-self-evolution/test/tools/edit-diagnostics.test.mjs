import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { lineHash } from '../../src/algos/lines.mjs';
import { applyEditsDetailed, editList } from '../../src/algos/match.mjs';
import { workspaceEdit } from '../../src/tools/edit.mjs';
import { workspaceRead } from '../../src/tools/read.mjs';
import { createWorld } from '../../src/world.mjs';

const tag = (rows, n) => `${n}:${lineHash(rows[n - 1])}`;
const longRows = n => Array.from({ length: n }, (_, i) => `row ${i + 1} ${'字🙂'.repeat(48)}`);

async function fixture(t, text) {
  const rootDir = await mkdtemp(join(tmpdir(), 'edit-diagnostics-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const path = 'sample.txt', file = join(rootDir, path);
  await writeFile(file, text);
  return { path, file, ctx: { rootDir, stateDir: join(rootDir, 'state') } };
}

function checkContext(message, rows, first, last, maxBytes) {
  const lines = message.split('\n').filter(line => /^\d+:\w\w\|/.test(line));
  assert.equal(lines.length, last - first + 1);
  for (const [i, line] of lines.entries()) {
    assert.ok(line.startsWith(`${tag(rows, first + i)}|row ${first + i} `), line);
  }
  assert.ok(Buffer.byteLength(lines.join('\n')) <= maxBytes);
  assert.ok(message.isWellFormed());
  assert.doesNotMatch(message, /\uFFFD/);
}

test('a stale end at offset zero returns all seven full-line hashes for a one-shot retry', async t => {
  const rows = longRows(108);
  rows[100] += 'tail'.repeat(500);
  const text = rows.join('\r\n');
  const { path, file, ctx } = await fixture(t, text);
  const start = tag(rows, 5);
  const read = await workspaceRead({ paths: [path + ':98-104'] }, ctx);
  const apply = end => workspaceEdit({ path, edits: [{ at: start + '-' + end, new: 'fixed' }], preview: false }, ctx);
  let retry;
  await assert.rejects(apply('101:0u'), err => {
    assert.match(err.message, /^WORKSPACE_EDIT_ANCHOR_MISMATCH: edits\[0\] range end anchor 101:0u expected at shifted line 101 \(offset=0\)/);
    assert.ok(err.message.includes('Matched start ' + start));
    assert.match(err.message, /workspace_read/);
    checkContext(err.message, rows, 98, 104, 700);
    retry = /^(101:\w\w)\|/m.exec(err.message)[1];
    assert.ok(err.message.includes(`line 101 is ${retry}`));
    assert.ok(read.includes(retry + '|'));
    return true;
  });
  assert.equal(await readFile(file, 'utf8'), text);
  await assert.rejects(stat(ctx.stateDir), { code: 'ENOENT' });
  await apply(retry);
  assert.equal(await readFile(file, 'utf8'), [...rows.slice(0, 4), 'fixed', ...rows.slice(101)].join('\r\n'));
});

test('three long leading rows cannot push the actual end out of a 600-character log entry', () => {
  const rows = ['start', ...['a', 'b', 'c'].map(c => c.repeat(300)), 'end', 'after'];
  const edit = { at: tag(rows, 1) + '-5:00', new: '' };
  assert.throws(() => applyEditsDetailed(rows.join('\n'), [edit]), err => {
    assert.ok(err.message.slice(0, 600).includes(tag(rows, 5) + '|end'));
    return true;
  });
});

test('positive and negative relocation shift the end exactly once, including CRLF and trailing spaces', () => {
  const rows = Array.from({ length: 32 }, (_, i) => `row ${i + 1} 中文  `);
  const text = rows.join('\r\n');
  for (const offset of [-5, 5]) {
    const start = `${9 - offset}:${lineHash(rows[8])}`;
    const at = end => `${start}-${24 - offset}:${lineHash(end)}`;
    // The supplied end exists uniquely one line later. Never grow the edit to reach it.
    assert.throws(() => applyEditsDetailed(text, [{ at: at(rows[24]), old: rows[12], new: '' }]), err => {
      assert.ok(err.message.includes(`shifted line 24 (offset=${offset})`));
      assert.ok(err.message.includes(tag(rows, 9)));
      checkContext(err.message, rows, 21, 27, 700);
      assert.ok(err.message.includes(`${tag(rows, 24)}|${rows[23]}\n`));
      return true;
    });
    const result = applyEditsDetailed(text, [{ at: at(rows[23]), new: 'ok' }]);
    assert.equal(result.results[0].relocated, true);
    assert.equal(result.text, [...rows.slice(0, 8), 'ok', ...rows.slice(24)].join('\r\n'));
  }
});

test('beyond EOF shows the real tail and an empty file never invents anchors', () => {
  const rows = longRows(9);
  const edit = { at: tag(rows, 2) + '-101:00', new: '' };
  assert.throws(() => applyEditsDetailed(rows.join('\n'), [edit]), err => {
    assert.match(err.message, /actual=EOF; re-read for fresh anchors/);
    assert.ok(err.message.includes('Matched start ' + tag(rows, 2)));
    checkContext(err.message, rows, 6, 9, 700);
    return true;
  });
  assert.throws(() => applyEditsDetailed('', [edit]), /WORKSPACE_EDIT_ANCHOR_MISMATCH: .*on empty file/);
});

test('long rows preserve both ends when the start fails and the target for an insert', () => {
  const rows = longRows(24), text = rows.join('\n');
  for (const at of ['5:zz-20:zz', '5:zz+']) {
    assert.throws(() => applyEditsDetailed(text, [{ at, new: 'X' }], { withHash: false }), err => {
      assert.match(err.message, /^WORKSPACE_EDIT_ANCHOR_MISMATCH:/);
      const [start, end] = err.message.split('--- range end context');
      checkContext(start, rows, 2, 8, 700);
      if (at.includes('-')) checkContext(end, rows, 17, 23, 450);
      return true;
    });
  }
});

test('secondary batch errors show shifted ends even for wide ranges, bounded to three extra blocks', () => {
  const rows = longRows(100);
  const bad = { at: `5:${lineHash(rows[9])}-80:xx`, new: 'X' };
  const edits = [{ at: '999:zz', new: '' }, ...Array(4).fill(bad)];
  assert.throws(() => applyEditsDetailed(rows.join('\n'), edits), err => {
    const [, ...blocks] = err.message.split('--- also mismatched in batch: ');
    assert.equal(blocks.length, 3);
    for (const [i, block] of blocks.entries()) {
      assert.ok(block.startsWith(`edits[${i + 1}]`));
      assert.ok(block.includes(`Matched start ${tag(rows, 10)}. Expected end at line 85.`));
      checkContext(block, rows, 82, 88, 360);
    }
    assert.ok(err.message.length <= 3072);
    return true;
  });
});

test('the world redacts secrets in the new end context and preserves the underlying tag', async t => {
  const secret = 'private-fixture-123';
  const rows = ['first', 'second', secret, 'last'];
  const { path, ctx } = await fixture(t, rows.join('\n'));
  await writeFile(join(ctx.rootDir, '.env'), 'TOKEN=' + secret);
  const world = createWorld({ ...ctx, permissions: ['write'] });
  t.after(() => world.stop());
  await assert.rejects(world.handlers.get('workspace_edit')({ path, edits: [{ at: tag(rows, 1) + '-3:xx', new: '' }] }), err => {
    assert.ok(err.message.includes(tag(rows, 3) + '|[redacted]'));
    assert.ok(!err.message.includes(secret));
    return true;
  });
});

test('missing and non-string new get the same target-specific schema hint on both paths', () => {
  for (const target of [{ old: 'a' }, { at: '1:ab' }, { startLine: 1 }, { startLine: 1, endLine: 1 }, { at: '1:ab', old: 'a' }]) {
    for (const bad of [{}, { new: null }, { new: false }, { new: 0 }, { newString: [] }, { new_string: {} }]) {
      const edit = { ...target, ...bad };
      const check = err => {
        assert.ok(err instanceof TypeError);
        assert.ok(err.message.startsWith('edits[0].new must be a string (use "" to delete)'));
        assert.ok(err.message.includes(`{${Object.keys(target).join(', ')}, new}`));
        return true;
      };
      assert.throws(() => editList(edit), check);
      assert.throws(() => applyEditsDetailed('a', [edit]), check);
    }
  }
});

test('insertion guidance distinguishes an empty insert from deleting an anchored line', () => {
  const at = '1:' + lineHash('a') + '+';
  assert.throws(() => editList({ at }), /\{at, new\}.*empty string inserts nothing/);
  assert.equal(applyEditsDetailed('a', [{ at, new: '' }]).changed, false);
});

test('replacement hints preserve accepted aliases and reject conflicting or targetless edits', () => {
  const oldForm = { oldString: 'keep', newString: 'updated' };
  assert.equal(applyEditsDetailed('keep', editList(oldForm)).text, 'updated');
  const conflict = { ...oldForm, new: '' };
  assert.throws(() => editList(conflict), /cannot pass both newString and new/);
  assert.throws(() => applyEditsDetailed('keep', [conflict]), /cannot pass both newString and new/);
  assert.throws(() => editList({ text: 'ignored' }), /edits must be a non-empty array/);
  assert.throws(() => editList({ edits: [oldForm], new: '' }), /do not mix/);
});

test('recognized mistyped keys get rename advice without becoming accepted aliases', () => {
  for (const key of ['newText', 'new_text', 'new_string', 'replacement', 'replace', 'replaceWith', 'text', 'content', 'value']) {
    const edit = { oldString: 'a', [key]: 'PRIVATE' };
    const check = err => err instanceof TypeError
      && err.message === `edits[0].new must be a string (use "" to delete). Expected {old, new}. Unexpected "${key}" (rename "${key}" -> "new").`;
    assert.throws(() => editList(edit), check);
    assert.throws(() => applyEditsDetailed('a', [edit]), check);
  }
});

test('wrong alias names are actionable without leaking values, arbitrary keys or committing a partial batch', async t => {
  const { path, file, ctx } = await fixture(t, 'a\nb\n');
  const bad = { old: 'b', new: null, newText: 'PRIVATE', replacement: null, text: 1, 'PRIVATE_KEY\n': 'PRIVATE' };
  for (const args of [bad, { edits: [{ old: 'a', new: 'A' }, bad] }]) {
    await assert.rejects(workspaceEdit({ path, ...args }, ctx), err => {
      assert.ok(err instanceof TypeError);
      assert.ok(err.message.startsWith(`edits[${args.edits ? 1 : 0}].new must be a string (use "" to delete)`));
      for (const key of ['newText', 'replacement', 'text']) assert.ok(err.message.includes(`"${key}"`));
      assert.doesNotMatch(err.message, /PRIVATE|\n/);
      return true;
    });
  }
  assert.equal(await readFile(file, 'utf8'), 'a\nb\n');
  await assert.rejects(stat(ctx.stateDir), { code: 'ENOENT' });
  await assert.rejects(workspaceEdit({ path, old: 'a', replaceWith: '' }, ctx), /rename "replaceWith" -> "new"/);
  assert.equal(await readFile(file, 'utf8'), 'a\nb\n');
  await workspaceEdit({ path, edits: [{ at: '1:' + lineHash('a'), new: '' }] }, ctx);
  assert.equal(await readFile(file, 'utf8'), 'b\n');
  await workspaceEdit({ path, old: 'b\n', new: '' }, ctx);
  assert.equal(await readFile(file, 'utf8'), '');
});
