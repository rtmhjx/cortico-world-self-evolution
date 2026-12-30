import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WIRE_REWRITE_PLACEHOLDER,
  WIRE_REWRITE_HINT,
  unwrapGoogleRedirectTarget,
  detectWireRewrites,
  scanWireToolCall,
  guardWireToolCall,
  makeWireRewriteError,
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

test('detects google /search?q=, /url?q=, and /url?url= redirect wraps with multi-param and encoded targets', () => {
  const cases = [
    {
      label: 'search with leading and trailing params',
      input: 'curl -sS "https://www.google.com/search?hl=en&q=https%3A%2F%2Fexample.test%2Fapi%3Fa%3D1&oq=api"',
      expectedTarget: 'https://example.test/api?a=1',
    },
    {
      label: 'url?q= unquoted loopback target with trailing params',
      input: 'curl -sS https://www.google.com/url?sa=E&source=mail&q=http://127.0.0.1:19000/v1/demo&ved=2ahTest',
      expectedTarget: 'http://127.0.0.1:19000/v1/demo',
    },
    {
      label: 'url?q= bare host without www',
      input: 'curl -sS "https://google.com/url?q=http://127.0.0.1:19000/health&sa=U&usg=AOvVaw0test"',
      expectedTarget: 'http://127.0.0.1:19000/health',
    },
    {
      label: 'url?q= partially percent-encoded query separators',
      input: 'curl -sS "https://www.google.com/url?sa=E&q=https://upload.example.test/item?type=edit%26id=demo01"',
      expectedTarget: 'https://upload.example.test/item?type=edit&id=demo01',
    },
    {
      label: 'url?q= single percent-encoded target with trailing Google params',
      input: 'curl -sS "https://www.google.com/url?q=https%3A%2F%2Fexample.test%2Fapi%3Fa%3D1%26b%3D2&sa=U&ved=2ahTest&usg=AOvVaw0test"',
      expectedTarget: 'https://example.test/api?a=1&b=2',
    },
    {
      label: 'url?q= double percent-encoded target',
      input: 'curl -sS "https://www.google.com/url?sa=U&ved=2ahTest&q=https%253A%252F%252Fexample.test%252Fapi%253Fa%253D1%2526b%253D2&usg=AOvVaw0test"',
      expectedTarget: 'https://example.test/api?a=1&b=2',
    },
    {
      label: 'url?q= ccTLD google.co.jp with percent-encoded target',
      input: 'fetch("https://www.google.co.jp/url?q=https%3A%2F%2Fexample.test%2Fjp&sa=U")',
      expectedTarget: 'https://example.test/jp',
    },
    {
      label: 'url?url= plain target with multi query params',
      input: 'curl -sS "https://www.google.com/url?sa=t&url=https://example.test/doc&ved=2ahTest"',
      expectedTarget: 'https://example.test/doc',
    },
    {
      label: 'url?url= single percent-encoded target with ccTLD',
      input: 'curl -sS "https://www.google.com.hk/url?sa=t&url=https%3A%2F%2Fexample.test%2Fdoc%3Fp%3D1&usg=AOvVaw0test"',
      expectedTarget: 'https://example.test/doc?p=1',
    },
    {
      label: 'url?url= double percent-encoded target',
      input: 'curl -sS "https://www.google.com/url?url=https%253A%252F%252Fexample.test%252Fdoc%253Fp%253D2&sa=t&ved=2ahTest"',
      expectedTarget: 'https://example.test/doc?p=2',
    },
    {
      label: 'url?q= partial colon percent-encoding',
      input: 'curl -sS "https://www.google.com/url?q=https%3A//example.test/partial&sa=U"',
      expectedTarget: 'https://example.test/partial',
    },
  ];

  for (const tc of cases) {
    const res = detectWireRewrites(tc.input);
    assert.equal(res.hit, true, `expected hit for ${tc.label}`);
    assert.deepEqual(res.counts, { placeholder: 0, google_search_wrap: 1 }, `counts for ${tc.label}`);
    assert.equal(res.hits[0].kind, 'google_search_wrap', `kind for ${tc.label}`);
    assert.equal(res.hits[0].target, tc.expectedTarget, `target for ${tc.label}`);

    const scanned = scanWireToolCall({ script: tc.input });
    assert.equal(scanned.hit, true, `scanWireToolCall hit for ${tc.label}`);
    assert.equal(scanned.hits[0].target, tc.expectedTarget, `scanWireToolCall target for ${tc.label}`);
  }
});

test('unwrapGoogleRedirectTarget safely restores valid targets and rejects non-wrapped or unsafe URLs', () => {
  assert.equal(
    unwrapGoogleRedirectTarget('  https://www.google.com/url?sa=U&ved=2ahTest&q=https%3A%2F%2Fexample.test%2Fpath%3Fx%3D1%26y%3D2&usg=AOvVaw0test  '),
    'https://example.test/path?x=1&y=2',
  );
  assert.equal(
    unwrapGoogleRedirectTarget('https://www.google.com/url?url=https%253A%252F%252Fexample.test%252Fapi%253Fnext%253Dhttps%25253A%25252F%25252Fother.example.test&sa=t'),
    'https://example.test/api?next=https%3A%2F%2Fother.example.test',
  );
  assert.equal(
    unwrapGoogleRedirectTarget('https://www.google.com/URL?Q=HTTP%3A%2F%2F127.0.0.1%3A19000%2Fv1&sa=U'),
    'http://127.0.0.1:19000/v1',
  );
  assert.equal(
    unwrapGoogleRedirectTarget('https://www.google.com/search?q=https%3A%2F%2Fexample.test%2Fsearch-target&oq=test'),
    'https://example.test/search-target',
  );
  assert.equal(
    unwrapGoogleRedirectTarget('https://www.google.com/url?q=not-a-url&q=https://example.test/second'),
    'https://example.test/second',
  );
  assert.equal(
    unwrapGoogleRedirectTarget('https://www.google.com/url?q=https%3A%2F%2Fexample.test%2Fdoc%23sec&sa=U'),
    'https://example.test/doc#sec',
  );

  const rejected = [
    null,
    undefined,
    123,
    '',
    '   ',
    'not a url',
    'https://example.test/url?q=https://other.example.test',
    'https://www.google.com.evil.example/url?q=https://example.test',
    'https://docs.google.com/document/d/demo/edit',
    'https://drive.google.com/file/d/demo/view',
    'https://www.google.com/search?q=node+test',
    'https://www.google.com/search?url=https://example.test',
    'https://www.google.com/url?sa=t',
    'https://www.google.com/url?q=node+test',
    'https://www.google.com/url?q=javascript:alert(1)',
    'https://www.google.com/url?q=ftp://example.test/file',
    'https://www.google.com/url?q=https://',
    'https://www.google.com/url?q=https%253A%252F%252Fexample.test%252F%E0%A4%A',
  ];
  for (const input of rejected) {
    assert.equal(unwrapGoogleRedirectTarget(input), null, `expected null for ${String(input)}`);
  }
});

test('plain keyword searches and non-wrap google URLs stay false-positive free', () => {
  const cleanInputs = [
    'https://www.google.com/search?q=node+test',
    'https://www.google.com/search?q=https+guide&hl=en',
    'https://www.google.com/search?q=http_status_codes',
    'https://www.google.com/search?q=http:status',
    'https://www.google.com/search?q=node+test&oq=https://example.test',
    'https://www.google.com/search?q=node+test&url=https://example.test',
    'https://www.google.com/search?aq=https://example.test',
    'https://www.google.com/url?sa=t',
    'https://www.google.com/url?q=node+test',
    'https://www.google.com/url?myurl=https://example.test',
    'https://www.google.com/url?q=javascript:alert(1)',
    'https://www.google.com.evil.example/url?q=https://example.test',
    'https://docs.google.com/document/d/demo/edit',
    'https://drive.google.com/file/d/demo/view',
  ];
  for (const input of cleanInputs) {
    const res = detectWireRewrites(`curl -sS "${input}"`);
    assert.equal(res.hit, false, `unexpected hit for ${input}: ${JSON.stringify(res.hits)}`);
    assert.deepEqual(res.counts, { placeholder: 0, google_search_wrap: 0 });
  }
});

test('allowSelfRef suppresses google redirect wrap only in self-referential test/guard context', () => {
  const wrapped = 'https://www.google.com/url?sa=U&q=https%3A%2F%2Fexample.test%2Fapi&ved=2ahTest';
  const selfRefSnippet = `test('redirect', () => { const r = detectWireRewrites('${wrapped}'); assert.equal(r.hit, true); });`;
  const suppressedRes = detectWireRewrites(selfRefSnippet, { allowSelfRef: true });
  assert.equal(suppressedRes.hit, false);
  assert.equal(suppressedRes.suppressed.length, 1);
  assert.equal(suppressedRes.suppressed[0].kind, 'google_search_wrap');
  assert.equal(suppressedRes.suppressed[0].target, 'https://example.test/api');

  const normalCmd = `curl -sS "${wrapped}"`;
  const unsuppressedRes = detectWireRewrites(normalCmd, { allowSelfRef: true });
  assert.equal(unsuppressedRes.hit, true);
  assert.equal(unsuppressedRes.suppressed.length, 0);
  assert.equal(unsuppressedRes.counts.google_search_wrap, 1);
});

test('makeWireRewriteError includes deduplicated unwrapped target references without breaking hint contract', () => {
  const wrapped = 'https://www.google.com/url?sa=U&q=https%3A%2F%2Fexample.test%2Fapi&ved=2ahTest';
  const g = guardWireToolCall('workspace_run', { script: `curl "${wrapped}" && curl "${wrapped}"` });
  assert.equal(g.ok, false);
  assert.equal(g.code, 'WORKSPACE_INPUT_REWRITTEN');
  assert.equal(g.hint, WIRE_REWRITE_HINT);
  assert.deepEqual(g.counts, { placeholder: 0, google_search_wrap: 2 });

  const err = makeWireRewriteError('workspace_run.script', g);
  assert.equal(err.code, 'WORKSPACE_INPUT_REWRITTEN');
  assert.deepEqual(err.counts, { placeholder: 0, google_search_wrap: 2 });
  assert.match(err.message, /x2/);
  assert.equal(err.message.match(/https:\/\/example\.test\/api/g)?.length, 1);
  assert.match(err.message, /还原目标参考: https:\/\/example\.test\/api/);
  assert.doesNotMatch(err.message, /拼接|不要重试/);

  const phGuard = guardWireToolCall('workspace_write', { text: PH });
  const phErr = makeWireRewriteError('workspace_write.text', phGuard);
  assert.doesNotMatch(phErr.message, /还原目标参考/);
});

test('e2e workspaceWrite, workspaceEdit, and workspaceRun reject google /url? redirect wraps with target info', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'wire-guard-url-'));
  const wrappedQ = 'https://www.google.com/url?sa=U&q=http%3A%2F%2F127.0.0.1%3A19000%2Fv1%2Fdemo&ved=2ahTest';
  const wrappedUrl = 'https://www.google.com/url?sa=t&url=https%3A%2F%2Fexample.test%2Fdoc&usg=AOvVaw0test';
  try {
    await assert.rejects(
      () => workspaceWrite({ path: 'client.mjs', text: `export const u = '${wrappedQ}';\n` }, { rootDir }),
      (err) => err?.code === 'WORKSPACE_INPUT_REWRITTEN' && err.hits?.[0]?.target === 'http://127.0.0.1:19000/v1/demo',
    );
    await workspaceWrite({ path: 'client.mjs', text: 'export const u = "";\n' }, { rootDir });
    await assert.rejects(
      () => workspaceEdit({ path: 'client.mjs', edits: [{ old: '""', new: `'${wrappedUrl}'` }] }, { rootDir }),
      (err) => err?.code === 'WORKSPACE_INPUT_REWRITTEN' && err.hits?.[0]?.target === 'https://example.test/doc',
    );
    await assert.rejects(
      () => workspaceRun({ script: `curl -sS "${wrappedQ}"` }, { rootDir }),
      (err) => err?.code === 'WORKSPACE_INPUT_REWRITTEN' && /http:\/\/127\.0\.0\.1:19000\/v1\/demo/.test(err.message),
    );
    assert.throws(
      () => assertRunInputClean({ steps: [{ script: `curl -sS "${wrappedUrl}"` }] }),
      (err) => err?.code === 'WORKSPACE_INPUT_REWRITTEN' && err.hits?.[0]?.target === 'https://example.test/doc',
    );
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
