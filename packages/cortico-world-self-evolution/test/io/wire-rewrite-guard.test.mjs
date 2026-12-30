import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WIRE_REWRITE_PLACEHOLDER,
  WIRE_REWRITE_HINT,
  detectWireRewrites,
  scanWireToolCall,
  guardWireToolCall,
} from '../../src/io/wire-rewrite-guard.mjs';
import {
  REWRITE_SENTINEL,
  countRewriteSentinel,
  isGuardedExt,
  assertRunInputClean,
  assertWriteInputClean,
  assertEditInputClean,
} from '../../src/io/transport-guard.mjs';
import { workspaceWrite, workspaceEdit } from '../../src/tools/edit.mjs';
import { workspaceRun } from '../../src/tools/run.mjs';

const PH = '[' + 'invalid URL' + ']';

test('compatible exports and placeholder assembly', () => {
  assert.equal(REWRITE_SENTINEL, WIRE_REWRITE_PLACEHOLDER);
  assert.equal(countRewriteSentinel(`x = ${PH}`), 1);
  assert.equal(isGuardedExt('app.mjs'), true);
  assert.equal(isGuardedExt('README.md'), false);
});

test('detects placeholder sentinel and google search wrap', () => {
  const r1 = detectWireRewrites(`d = json.loads(${PH}_text(encoding='utf-8'))`);
  assert.equal(r1.hit, true);
  assert.equal(r1.counts.placeholder, 1);

  const r2 = detectWireRewrites('curl -sS http://localhost:8080/health');
  assert.equal(r2.hit, false);

  const r3 = detectWireRewrites('curl -sS https://www.google.com/search?q=https://example.com/api');
  assert.equal(r3.hit, true);
  assert.equal(r3.counts.google_search_wrap, 1);

  const r4 = detectWireRewrites('fetch("https://www.google.com/search?q=https%3A%2F%2Fexample.com%2Fapi")');
  assert.equal(r4.hit, true);
  assert.equal(r4.counts.google_search_wrap, 1);
});

test('plain google search and clean payloads are not flagged', () => {
  assert.equal(detectWireRewrites('https://www.google.com/search?q=weather+today').hit, false);
  assert.equal(scanWireToolCall({ script: 'curl -sS http://localhost:8080/json/list' }).hit, false);
});

test('allowSelfRef suppresses test/guard self-referential snippets', () => {
  const selfRefSnippet = `test('guard', () => { const r = detectWireRewrites('${PH}'); assert.equal(r.hit, true); });`;
  const r = detectWireRewrites(selfRefSnippet, { allowSelfRef: true });
  assert.equal(r.hit, false);
  assert.equal(r.suppressed.length, 1);
});

test('guardWireToolCall rejects corrupted payload with hint', () => {
  const g = guardWireToolCall('workspace_run', { script: `print(${PH}())` });
  assert.equal(g.ok, false);
  assert.equal(g.code, 'WORKSPACE_INPUT_REWRITTEN');
  assert.match(g.hint, /可能发生 URL 改写.*未执行/);
  assert.doesNotMatch(g.hint, /拼接|不要重试/);
  assert.equal(guardWireToolCall('workspace_write', { text: PH }).hint, WIRE_REWRITE_HINT);
});

test('docs are exempt from write and edit guards', () => {
  assert.doesNotThrow(() => assertWriteInputClean('notes.md', `example ${PH}`));
  assert.doesNotThrow(() => assertEditInputClean('notes.md', [{ new: `example ${PH}` }]));
});

test('e2e workspaceWrite, workspaceEdit, and workspaceRun fail fast on wire rewrite', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'wse-355-'));
  try {
    await assert.rejects(
      () => workspaceWrite({ path: 'app.mjs', text: `fetch('https://www.google.com/search?q=https%3A%2F%2Fexample.com')` }, { rootDir }),
      (err) => err?.code === 'WORKSPACE_INPUT_REWRITTEN',
    );

    await workspaceWrite({ path: 'app.mjs', text: 'export const x = 1;\n' }, { rootDir });
    await assert.rejects(
      () => workspaceEdit({ path: 'app.mjs', edits: [{ old: 'x = 1', new: `x = ${PH}` }] }, { rootDir }),
      (err) => err?.code === 'WORKSPACE_INPUT_REWRITTEN',
    );

    await assert.rejects(
      () => workspaceRun({ script: 'curl https://www.google.com/search?q=http://localhost:8080/x' }, { rootDir }),
      (err) => err?.code === 'WORKSPACE_INPUT_REWRITTEN',
    );

    assert.throws(
      () => assertRunInputClean({ steps: [{ script: `echo ${PH}` }] }),
      (err) => err?.code === 'WORKSPACE_INPUT_REWRITTEN',
    );
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
