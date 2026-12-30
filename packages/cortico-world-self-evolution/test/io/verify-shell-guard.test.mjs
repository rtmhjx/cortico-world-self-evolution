import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  detectShellGluing,
  formatShellGluingSummary,
  pipeWarnings,
} from '../../src/io/verify.mjs';
import { workspaceRun } from '../../src/tools/run.mjs';

const VERT = '\\vert{}';
const VERT2 = VERT + VERT;
const PIPE = String.fromCharCode(124);
const PIPE2 = PIPE + PIPE;
const RE_PIPE_ADVICE = new RegExp(`For a pipeline use ASCII \\${PIPE}\\.`);
const RE_TEE_ADVICE = new RegExp(`For a pipeline to tee use ASCII \\${PIPE}\\.`);
const RE_FALLBACK_ADVICE = new RegExp(`For a fallback use ASCII \\${PIPE}\\${PIPE}\\.`);

async function makeRunSandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wse-shell-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logPath = join(dir, 'out.log');
  await writeFile(logPath, 'ok\n');
  const launched = [];
  const run = async (req) => {
    launched.push(req);
    return { id: 'j-shell-guard', status: 'done', durationMs: 2, logPath, code: 0 };
  };
  const ctx = {
    rootDir: dir,
    jobManager: { runWithWait: run },
    sessionManager: { run },
  };
  return { launched, call: (args) => workspaceRun(args, ctx) };
}

test('detectShellGluing blocks quoted stat -c and find -printf escaped-percent directives including multiline continuations', async (t) => {
  const { launched, call } = await makeRunSandbox(t);
  const mustBlock = [
    [
      'single-quoted stat -c display format',
      `stat -c '\\%a \\%n' demo.py`,
      `stat -c '%a %n' demo.py`,
    ],
    [
      'double-quoted stat -c format',
      `stat -c "\\%y \\%n" demo.py`,
      `stat -c "%y %n" demo.py`,
    ],
    [
      'stat --printf with escaped percent',
      `stat --printf='\\%a\\n' demo.py`,
      `stat --printf='%a\\n' demo.py`,
    ],
    [
      'command-substitution stat -c mode capture',
      `MODE=$(stat -c '\\%a' app.bin)`,
      `MODE=$(stat -c '%a' app.bin)`,
    ],
    [
      'install -m with stat -c subshell',
      `install -m "$(stat -c '\\%a' src.bin)" src.bin dst.bin`,
      `install -m "$(stat -c '%a' src.bin)" src.bin dst.bin`,
    ],
    [
      'find -printf single-quoted with width specifiers',
      `find "$DIR" -maxdepth 3 -not -path '*/.*' -printf '\\%M \\%10s \\%TY-\\%Tm-\\%Td \\%TH:\\%TM \\%p\\n'`,
      `find "$DIR" -maxdepth 3 -not -path '*/.*' -printf '%M %10s %TY-%Tm-%Td %TH:%TM %p\\n'`,
    ],
    [
      'find -printf double-quoted',
      `find . -type f -printf "\\%s \\%p\\n"`,
      `find . -type f -printf "%s %p\\n"`,
    ],
    [
      'multiline find with -printf on continuation line (wasInFindCont)',
      `find "$DIR" -maxdepth 2 \\\n  -printf '\\%M \\%p\\n'`,
      `-printf '%M %p\\n'`,
    ],
    [
      'three-line find continuation with -printf on third line',
      `find "$DIR" \\\n  -type f \\\n  -printf '\\%s \\%p\\n'`,
      `-printf '%s %p\\n'`,
    ],
    [
      'find -printf after -exec terminator is still caught',
      `find . -type f -exec true {} \\; -printf '\\%M \\%p\\n'`,
      `find . -type f -exec true {} \\; -printf '%M %p\\n'`,
    ],
  ];

  for (const [label, script, expectedFix] of mustBlock) {
    const res = detectShellGluing(script, { isInlineShell: true });
    assert.equal(res.hit, true, `expected E_STAT_ESCAPED_PCT for ${label}`);
    const hit = res.hits.find((h) => h.code === 'E_STAT_ESCAPED_PCT');
    assert.ok(hit, `missing E_STAT_ESCAPED_PCT hit for ${label}`);
    assert.equal(hit.blocking, true, `expected blocking=true for ${label}`);
    assert.equal(hit.fix, expectedFix, `unexpected fix for ${label}`);
    assert.match(formatShellGluingSummary([hit]), /fix:/);
    const receipt = await call({ script });
    assert.match(receipt, /^RUN blocked \(precheck, code=E_STAT_ESCAPED_PCT, 0ms\)/, `expected workspaceRun block for ${label}`);
  }
  assert.equal(launched.length, 0);
});

test('detectShellGluing preserves unquoted stat escaping, -exec payloads, date/printf, comments, and non-shell heredocs', async (t) => {
  const { launched, call } = await makeRunSandbox(t);
  const unquotedAdvisory = [
    `sz=$(stat -c \\%s "$FILE")`,
    `MODE=$(stat -c \\%a target.bin)`,
  ];
  for (const script of unquotedAdvisory) {
    const res = detectShellGluing(script, { isInlineShell: true });
    assert.equal(res.hit, true);
    assert.equal(res.hits[0].code, 'E_STAT_ESCAPED_PCT');
    assert.equal(res.hits[0].blocking, false);
    const receipt = await call({ script });
    assert.match(receipt, /^RUN exit=0/);
  }

  const mustPass = [
    ['valid unescaped stat -c', `stat -c '%a %n' demo.py`],
    ['valid unescaped find -printf', `find . -type f -printf '%M %10s %p\\n'`],
    ['shell printf with escaped percent', `printf '\\%s\\n' foo`],
    ['date format with escaped percent', `date '+\\%Y-\\%m-\\%d'`],
    ['grep regex with escaped percent', `grep -E '\\%a${PIPE}\\%M' file.txt`],
    ['quoted stat/find inside echo', `echo "find . -printf '\\%M \\%p' && stat -c '\\%a' f"`],
    ['find -exec payload mentioning -printf', `find . -type f -exec echo -printf '\\%M' {} \\;`],
    ['find -execdir + payload mentioning -printf', `find . -type f -execdir echo -printf "\\%s" {} +`],
    ['double-backslash literal before percent', `stat -c "\\\\%a" demo.py`],
    ['commented stat command', `# stat -c '\\%a' demo.py\necho ok`],
    ['python heredoc body', `python3 - <<'PY'\nprint("stat -c '\\%a' x")\nPY`],
    ['markdown doc heredoc body', `cat <<'EOF' > notes.md\nstat -c '\\%a' x\nEOF`],
  ];

  for (const [label, script] of mustPass) {
    const res = detectShellGluing(script, { isInlineShell: true });
    assert.equal(res.hit, false, `unexpected hit for ${label}: ${JSON.stringify(res.hits)}`);
    const receipt = await call({ script });
    assert.match(receipt, /^RUN exit=0/, `expected clean pass for ${label}`);
  }
  assert.equal(launched.length, unquotedAdvisory.length + mustPass.length);

  assert.equal(detectShellGluing(`stat -c '\\%a' f`, { targetPath: 'README.md', isInlineShell: true }).hit, false);
  assert.equal(detectShellGluing(`stat -c '\\%a' f`, { targetPath: 'script.ps1', isInlineShell: true }).hit, false);
  assert.equal(detectShellGluing(`stat -c '\\%a' f`, { targetPath: 'deploy.sh', isInlineShell: true }).hit, true);
});

test('pipeWarnings catches subshell, group, direct tee, diff, fallback, and singlePipe with strict precedence', async (t) => {
  const { launched, call } = await makeRunSandbox(t);
  const mustBlock = [
    [
      'subshell 2>&1 vert tee keeps subshell priority over singlePipe',
      `(echo a; echo b) 2>&1 ${VERT} tee out.log`,
      `2>&1 ${VERT} tee`,
      RE_TEE_ADVICE,
    ],
    [
      'brace group 2>&1 vert tee',
      `{\n  echo a\n} 2>&1 ${VERT} tee out.log`,
      `2>&1 ${VERT} tee`,
      RE_TEE_ADVICE,
    ],
    [
      'closing brace direct vert tee',
      `{\n  echo a\n} ${VERT} tee out.log`,
      `} ${VERT} tee`,
      RE_TEE_ADVICE,
    ],
    [
      'diff fallback without 2>&1 keeps diff priority over validFallback',
      `diff -U3 "$A" "$B" ${VERT2} true`,
      `${VERT2} true`,
      RE_FALLBACK_ADVICE,
    ],
    [
      'grep -q fallback without 2>&1',
      `grep -q foo bar.txt ${VERT2} true`,
      `${VERT2} true`,
      RE_FALLBACK_ADVICE,
    ],
    [
      'arbitrary command fallback without 2>&1',
      `mycmd foo bar ${VERT2} true`,
      `${VERT2} true`,
      RE_FALLBACK_ADVICE,
    ],
    [
      'chained command fallback without 2>&1',
      `echo ok && diff -U3 a b ${VERT2} true`,
      `${VERT2} true`,
      RE_FALLBACK_ADVICE,
    ],
    [
      'fallback with trailing inline comment',
      `diff -U3 a b ${VERT2} true # ignore exit 1`,
      `${VERT2} true`,
      RE_FALLBACK_ADVICE,
    ],
    [
      '2>&1 fallback preserves 2>&1 prefix',
      `diff -U3 a b 2>&1 ${VERT2} true`,
      `2>&1 ${VERT2} true`,
      RE_FALLBACK_ADVICE,
    ],
    [
      'group fallback with subshell action',
      `mycmd ${VERT2} (echo fallback)`,
      `${VERT2} (`,
      RE_FALLBACK_ADVICE,
    ],
    [
      'single pipe to command',
      `cat input.txt ${VERT} grep pattern`,
      `${VERT} grep`,
      RE_PIPE_ADVICE,
    ],
    [
      'single pipe to head',
      `ls -la ${VERT} head -n 5`,
      `${VERT} head`,
      RE_PIPE_ADVICE,
    ],
  ];

  for (const [label, script, expectedSnippet, expectedAdvice] of mustBlock) {
    const directHits = pipeWarnings(script);
    assert.equal(directHits.length, 1, `expected 1 pipeWarnings hit for ${label}`);
    assert.equal(directHits[0].code, 'E_SH_PIPE_MARKUP');
    assert.equal(directHits[0].snippet, expectedSnippet, `unexpected snippet for ${label}`);
    assert.match(directHits[0].slimHint, expectedAdvice, `unexpected advice for ${label}`);

    const glued = detectShellGluing(script, { isInlineShell: true, checkPipes: true });
    assert.equal(glued.hit, true, `expected detectShellGluing hit for ${label}`);
    assert.equal(glued.hits[0].code, 'E_SH_PIPE_MARKUP');

    const withoutPipes = detectShellGluing(script, { isInlineShell: true, checkPipes: false });
    assert.equal(withoutPipes.hit, false, `unexpected hit when checkPipes=false for ${label}`);

    const receipt = await call({ script });
    assert.match(receipt, /^RUN blocked \(precheck, code=E_SH_PIPE_MARKUP, 0ms\)/, `expected workspaceRun block for ${label}`);
  }
  assert.equal(launched.length, 0);
});

test('pipeWarnings skips valid ASCII pipes, quotes, comments, heredocs, bare leading markup, and argv calls', async (t) => {
  const { launched, call } = await makeRunSandbox(t);
  const mustPass = [
    ['valid ASCII fallback', `diff -U3 "$A" "$B" ${PIPE2} true`],
    ['valid ASCII pipeline', `cat input.txt ${PIPE} grep pattern`],
    ['double-quoted vert markup', `echo "foo ${VERT2} true"`],
    ['single-quoted vert markup', `grep -E 'a${VERT}b ${VERT2} true' file.txt`],
    ['heredoc containing vert markup', `cat <<'EOF'\ndiff -U3 a b ${VERT2} true\nEOF`],
    ['commented vert markup', `# diff -U3 a b ${VERT2} true\necho ok`],
    ['bare leading fallback without left command', `${VERT2} true`],
    ['bare leading single pipe without left command', `${VERT} grep foo`],
  ];

  for (const [label, script] of mustPass) {
    assert.deepEqual(pipeWarnings(script), [], `unexpected pipeWarnings hit for ${label}`);
    const res = detectShellGluing(script, { isInlineShell: true, checkPipes: true });
    assert.equal(res.hit, false, `unexpected detectShellGluing hit for ${label}`);
    const receipt = await call({ script });
    assert.match(receipt, /^RUN exit=0/, `expected clean pass for ${label}`);
  }

  const argvOut = await call({ command: 'echo', args: [`${VERT2} true`, `stat -c '\\%a' f`] });
  assert.match(argvOut, /^RUN exit=0/);
  assert.equal(launched.length, mustPass.length + 1);
});

test('workspaceRun precheck also blocks steps and bash sessions before launching', async (t) => {
  const { launched, call } = await makeRunSandbox(t);
  const stepOut = await call({
    steps: [
      { label: 'ok', script: 'echo ok' },
      { label: 'bad-pipe', script: `cat a.txt ${VERT} grep b` },
    ],
  });
  assert.match(stepOut, /^RUN blocked \(step 2\/2 bad-pipe, precheck, code=E_SH_PIPE_MARKUP, 0ms\)/);

  const sessionOut = await call({
    session: 'bash:demo',
    script: `find . -printf '\\%M \\%p\\n'`,
  });
  assert.match(sessionOut, /^RUN blocked \(precheck, code=E_STAT_ESCAPED_PCT, 0ms\)/);
  assert.equal(launched.length, 0);
});
