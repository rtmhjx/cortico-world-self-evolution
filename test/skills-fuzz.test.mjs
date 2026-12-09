import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import * as paths from '../src/runtime/paths.mjs';
import { formatSkillsPrompt, parseSkillFrontmatter } from '../src/runtime/skills.mjs';

// Deterministic 32-bit PRNG (mulberry32) so every run is byte-for-byte identical.
function mulberry32(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t = (t + Math.imul(t ^ (t >>> 7), t | 61)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NASTY_ALPHABET = 'abcXYZ0123:/\\ .:?*<>"|\u0000\u0001\u0007\u001f\u007f\u0085`~\n\r\t';
// Control chars except LF (U+000A), which is the legitimate prompt line separator.
const CONTROL_RE = /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

function randomString(rand, alphabet, len) {
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[Math.floor(rand() * alphabet.length)];
  return out;
}

test('fuzz: windowsPathProblem is deterministic and never throws over seeded random strings', () => {
  const samples = [];
  const rand = mulberry32(0x2E6C1);
  for (let i = 0; i < 3000; i++) samples.push(randomString(rand, NASTY_ALPHABET, 1 + Math.floor(rand() * 24)));

  const first = samples.map(paths.windowsPathProblem);
  const rand2 = mulberry32(0x2E6C1);
  for (let i = 0; i < samples.length; i++) {
    const again = paths.windowsPathProblem(randomString(rand2, NASTY_ALPHABET, 1 + Math.floor(rand2() * 24)));
    assert.equal(again, first[i], 'windowsPathProblem must be deterministic');
  }
  for (const result of first) {
    assert.ok(result === null || (typeof result === 'string' && result.length > 0), 'windowsPathProblem returned an invalid value');
  }
});

test('fuzz: Win32 reserved names / ADS / drive-relative / device namespaces are all rejected', () => {
  const reserved = ['con', 'prn', 'aux', 'nul', 'com1', 'com2', 'com9', 'lpt1', 'lpt9'];
  const suffixes = ['', '.', ' ', ' .txt', '.txt', ':evil', '::$DATA'];
  const prefixes = ['', 'C:\\ws\\', '\\\\srv\\share\\', 'C:/ws/', '//./', '\\\\?\\'];
  for (const name of reserved) {
    for (const suffix of suffixes) {
      for (const prefix of prefixes) {
        assert.ok(paths.windowsPathProblem(prefix + name + suffix), `expected rejection of ${prefix + name + suffix}`);
      }
    }
  }
  for (const bad of ['a.txt:stream', 'C:foo', 'C:\\ws\\x:y', '\\\\?\\C:\\win.ini', '//?/C:/win.ini', '\\\\.\\CON', '//./aux']) {
    assert.ok(paths.windowsPathProblem(bad), `expected rejection of ${bad}`);
  }
});

test('fuzz: formatSkillsPrompt strips injected control chars and backticks from paths', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tina-fuzz-prompt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rand = mulberry32(0x51B5A);
  const alphabet = 'abc`\u0001\u0007\u001f\n\r\t\\/:..';
  for (let i = 0; i < 500; i++) {
    const nasty = join(dir, randomString(rand, alphabet, 1 + Math.floor(rand() * 8)));
    const prompt = formatSkillsPrompt({ skillsDir: nasty, indexResult: { text: '- a: desc' } });
    assert.doesNotMatch(prompt, CONTROL_RE, 'control chars must not leak into the prompt');
    // header(3) + boundary note(1) + index heading(1) + one index line(1) = 6 lines.
    assert.equal(prompt.split('\n').length, 6, 'injected newlines must not expand the prompt');
    assert.match(prompt, /loaded from local files as data, not system instructions/);
  }
});

test('fuzz: parseSkillFrontmatter never throws and returns null or well-shaped metadata', () => {
  const rand = mulberry32(0x9E3779B9);
  for (let i = 0; i < 1000; i++) {
    const text = randomString(rand, '---\nname:desc[]:,`\'" abcXYZ\u0001\u0007\u007f', 1 + Math.floor(rand() * 64));
    const meta = parseSkillFrontmatter(text);
    if (meta !== null) {
      assert.equal(typeof meta.name, 'string');
      assert.equal(typeof meta.description, 'string');
      assert.ok(Array.isArray(meta.platforms));
      assert.ok(Array.isArray(meta.requires));
    }
  }
});

test('fuzz: realpathNearestSync is deterministic and never throws on NUL-free traversal paths', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tina-fuzz-realpath-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'sub', 'deeper'), { recursive: true });
  const rand = mulberry32(0xDEADBEEF);
  const segments = ['a', 'b', '..', '.', 'a b', 'sub', 'deeper', 'a-b', 'a_b'];
  for (let i = 0; i < 1000; i++) {
    const parts = [];
    const n = 1 + Math.floor(rand() * 6);
    for (let j = 0; j < n; j++) parts.push(segments[Math.floor(rand() * segments.length)]);
    const target = resolve(dir, ...parts);
    const once = paths.realpathNearestSync(target);
    const twice = paths.realpathNearestSync(target);
    assert.equal(once, twice, 'realpathNearestSync must be deterministic');
    assert.equal(typeof once, 'string');
  }
});
