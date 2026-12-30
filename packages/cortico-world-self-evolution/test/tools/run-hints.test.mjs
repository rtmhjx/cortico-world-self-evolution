import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JobManager } from '../../src/io/jobs.mjs';
import {
  FAILURE_HINT_RULES,
  isHeredocSyntaxError,
  pickFailureHint,
  workspaceRun,
} from '../../src/tools/run.mjs';

const PY_STDIN_SYNTAX = [
  '  File "<stdin>", line 1',
  '    x=',
  '      ^',
  'SyntaxError: invalid syntax',
].join('\n');

const PY_STDIN_INDENT = [
  '  File "<stdin>", line 2',
  '    x = 1',
  '    ^',
  "IndentationError: expected an indented block after 'if' statement on line 1",
].join('\n');

const PY_STDIN_TAB = [
  '  File "<stdin>", line 3',
  '    b = 2',
  'TabError: inconsistent use of tabs and spaces in indentation',
].join('\n');

const NODE_STDIN_CJS_SYNTAX = [
  '[stdin]:1',
  'const x = ;',
  '          ^',
  'Expression expected',
  '',
  "SyntaxError: Unexpected token ';'",
  '    at makeContextifyScript (node:internal/vm:194:14)',
  '    at node:internal/main/eval_stdin:51:5',
  '',
  'Node.js v24.19.0',
].join('\n');

const NODE_STDIN_ESM_SYNTAX = [
  'file:///tmp/work/[eval1]:1',
  'export const x = ;',
  '                 ^',
  '',
  "SyntaxError: Unexpected token ';'",
  '    at compileSourceTextModule (node:internal/modules/esm/utils:318:16)',
  '    at node:internal/main/eval_stdin:34:5',
  '',
  'Node.js v24.19.0',
].join('\n');

function makeCtx(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wse-run-hints-'));
  const rootDir = join(dir, 'work');
  const stateDir = join(dir, 'state');
  const jobManager = new JobManager({ stateDir });
  t.after(async () => {
    await jobManager.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { dir, rootDir, stateDir, jobManager, useScope: false };
}

test('FAILURE_HINT_RULES covers generic rules with structured hint: code=... contract', () => {
  const cases = [
    {
      code: 'E_UNITTEST_EMPTY',
      script: 'python3 -m unittest',
      output: '----------------------------------------------------------------------\nRan 0 tests in 0.000s\n\nNO TESTS RAN',
      exitCode: 5,
    },
    {
      code: 'E_UNITTEST_PATH_ARG',
      script: 'python3 -m unittest /tmp/demo/test_app.py',
      output: 'ImportError: Failed to import test module: /tmp/demo/test_app.py',
      exitCode: 1,
    },
    {
      code: 'E_FIND_PARENS',
      script: 'find src -name *.js -o -name *.mjs',
      output: 'find: paths must precede expression: `app.js`',
      exitCode: 1,
    },
    {
      code: 'E_VAR_GLUING',
      script: 'nice -n 10$PY app.py',
      output: "nice: invalid adjustment '10/usr/bin/python3'",
      exitCode: 125,
    },
    {
      code: 'E_VAR_GLUING',
      script: 'wait$PID',
      output: 'bash: line 1: wait123: command not found',
      exitCode: 127,
    },
    {
      code: 'E_VAR_GLUING',
      script: 'for x in$LIST; do echo "$x"; done',
      output: "bash: -c: line 1: syntax error near unexpected token `in$LIST'",
      exitCode: 2,
    },
    {
      code: 'E_SCP_DOUBLE_DASH',
      script: 'scp -- a b',
      output: 'scp: unknown option -- -',
      exitCode: 1,
    },
    {
      code: 'E_SHA256_CWD',
      script: 'sha256sum -c out/SHA256SUMS',
      output: 'sha256sum: artifact.txt: No such file or directory',
      exitCode: 1,
    },
    {
      code: 'E_HEREDOC_SYNTAX',
      script: "python3 - <<'EOF'\nx=\nEOF",
      output: PY_STDIN_SYNTAX,
      exitCode: 1,
    },
  ];

  for (const rule of FAILURE_HINT_RULES) {
    assert.ok(rule.hint.startsWith(`hint: code=${rule.code} `), `rule ${rule.code} must start with hint: code=${rule.code}`);
  }
  for (const item of cases) {
    const hint = pickFailureHint([item]);
    assert.match(hint, new RegExp(`^hint: code=${item.code} `));
  }
});

test('pickFailureHint ignores exit 0, respects priority order, and guards empty inputs', () => {
  assert.equal(pickFailureHint(null), '');
  assert.equal(pickFailureHint([]), '');
  assert.equal(pickFailureHint([null, { script: 'echo ok', output: 'ok', exitCode: 0 }]), '');

  // E_UNITTEST_EMPTY requires exitCode === 5
  assert.equal(pickFailureHint([{ script: 'python3 -m unittest', output: 'Ran 0 tests', exitCode: 1 }]), '');
  assert.match(pickFailureHint([{ script: 'python3 -m unittest', output: 'Ran 0 tests', exitCode: 5 }]), /^hint: code=E_UNITTEST_EMPTY /);

  // Even if output matches a rule, exitCode === 0 never emits a failure hint
  assert.equal(pickFailureHint([{ script: "python3 - <<'EOF'\nx=\nEOF", output: PY_STDIN_SYNTAX, exitCode: 0 }]), '');
  assert.equal(pickFailureHint([{ script: 'find . -o -name a', output: 'find: paths must precede expression', exitCode: 0 }]), '');

  // Earlier rule in FAILURE_HINT_RULES wins over later rule even in a later check
  const ranked = pickFailureHint([
    { script: "python3 - <<'EOF'\nx=\nEOF", output: PY_STDIN_SYNTAX, exitCode: 1 },
    { script: 'find src -name a -o -name b', output: 'find: paths must precede expression', exitCode: 1 },
  ]);
  assert.match(ranked, /^hint: code=E_FIND_PARENS /);
});

test('isHeredocSyntaxError matches true Python and Node stdin/heredoc syntax errors', () => {
  const positives = [
    ['python heredoc SyntaxError', "python3 - <<'EOF'\nx=\nEOF", PY_STDIN_SYNTAX],
    ['python heredoc IndentationError', 'python3 - <<EOF\nif True:\nx = 1\nEOF', PY_STDIN_INDENT],
    ['python heredoc TabError', "python3 - <<'EOF'\ndef f():\n\ta = 1\n        b = 2\nEOF", PY_STDIN_TAB],
    ['python here-string SyntaxError', "python3 - <<<'x='", PY_STDIN_SYNTAX],
    [
      'python stdin with ANSI and CRLF',
      "python3 - <<'EOF'\nx=\nEOF",
      '\x1b[1;35m  File "<stdin>", line 1\x1b[0m\r\n    x=\r\n      ^^^\r\n\x1b[1;35mSyntaxError\x1b[0m: invalid syntax',
    ],
    ['node CJS heredoc SyntaxError', "node - <<'EOF'\nconst x = ;\nEOF", NODE_STDIN_CJS_SYNTAX],
    ['node ESM heredoc SyntaxError', "node --input-type=module <<'EOF'\nexport const x = ;\nEOF", NODE_STDIN_ESM_SYNTAX],
    [
      'node ESM [eval1] with spaces in path',
      "node --input-type=module <<'EOF'\nexport const x = ;\nEOF",
      NODE_STDIN_ESM_SYNTAX.replace('/tmp/work/', '/tmp/my dir/'),
    ],
    [
      'python stdin syntax error after earlier heredoc output',
      "cat <<'EOF' > /tmp/a.txt\nhi\nEOF\npython3 - <<'EOF'\nx=\nEOF",
      `wrote file\n${PY_STDIN_SYNTAX}`,
    ],
  ];

  for (const [label, script, output] of positives) {
    assert.equal(isHeredocSyntaxError({ script, output }), true, `expected true for ${label}`);
    assert.match(pickFailureHint([{ script, output, exitCode: 1 }]), /^hint: code=E_HEREDOC_SYNTAX /);
  }
});

test('isHeredocSyntaxError rejects file, ast.parse, eval, runtime, and non-heredoc syntax errors', () => {
  const negatives = [
    [
      'unittest import SyntaxError in a .py file',
      "python3 - <<'EOF'\n# checks app.py then runs unittest\nEOF",
      [
        'PATCH_APPLIED=OK',
        'Traceback (most recent call last):',
        '  File "<string>", line 1, in <module>',
        '  File "/tmp/repo/app.py", line 12',
        '    pat = r"foo"bar"',
        '                 ^',
        'SyntaxError: invalid syntax',
      ].join('\n'),
    ],
    [
      'ast.parse IndentationError on .py file from <stdin>',
      "python3 - <<'EOF'\nimport ast\nast.parse(src, filename='/tmp/repo/app.py')\nEOF",
      [
        'Traceback (most recent call last):',
        '  File "<stdin>", line 2, in <module>',
        '  File "/usr/lib/python3.12/ast.py", line 52, in parse',
        '    return compile(source, filename, mode, flags,',
        '           ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^',
        '  File "/tmp/repo/app.py", line 42',
        '    return None',
        'IndentationError: unexpected indent',
      ].join('\n'),
    ],
    [
      'ast.parse unnamed (<unknown>) from <stdin>',
      "python3 -B - <<'EOF'\nimport ast\nast.parse('x=\\n')\nEOF",
      [
        'Traceback (most recent call last):',
        '  File "<stdin>", line 2, in <module>',
        '  File "/usr/lib/python3.12/ast.py", line 52, in parse',
        '    return compile(source, filename, mode, flags,',
        '           ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^',
        '  File "<unknown>", line 1',
        '    x=',
        '      ^',
        'SyntaxError: invalid syntax',
      ].join('\n'),
    ],
    [
      'py_compile error on real .py file from <stdin>',
      "python3 -B - <<'EOF'\nimport py_compile\npy_compile.compile('/tmp/bad.py', doraise=True)\nEOF",
      [
        'Traceback (most recent call last):',
        '  File "/usr/lib/python3.12/py_compile.py", line 144, in compile',
        '    code = loader.source_to_code(source_bytes, dfile or file,',
        '  File "/tmp/bad.py", line 1',
        '    x=',
        '      ^',
        'SyntaxError: invalid syntax',
        '',
        'During handling of the above exception, another exception occurred:',
        '',
        'Traceback (most recent call last):',
        '  File "<stdin>", line 2, in <module>',
        '  File "/usr/lib/python3.12/py_compile.py", line 150, in compile',
        '    raise py_exc',
        'py_compile.PyCompileError:   File "/tmp/bad.py", line 1',
        '    x=',
        '      ^',
        'SyntaxError: invalid syntax',
      ].join('\n'),
    ],
    [
      'exec() syntax error (<string>) from <stdin>',
      "python3 -B - <<'EOF'\nexec('x=\\n')\nEOF",
      [
        'Traceback (most recent call last):',
        '  File "<stdin>", line 1, in <module>',
        '  File "<string>", line 1',
        '    x=',
        '      ^',
        'SyntaxError: invalid syntax',
      ].join('\n'),
    ],
    [
      'runtime raise SyntaxError inside <stdin>',
      "python3 - <<'EOF'\nraise SyntaxError('manual')\nEOF",
      [
        'Traceback (most recent call last):',
        '  File "<stdin>", line 1, in <module>',
        'SyntaxError: manual',
      ].join('\n'),
    ],
    [
      'python relative file path SyntaxError',
      "python3 - <<'EOF'\n# checks bad.py\nEOF",
      '  File "bad.py", line 1\n    x=\n      ^\nSyntaxError: invalid syntax',
    ],
    [
      'bare SyntaxError without stdin frame',
      "python3 - <<'EOF'\nx=\nEOF",
      'SyntaxError: invalid syntax',
    ],
    [
      'bare IndentationError without stdin frame',
      "python3 - <<'EOF'\nx=1\nEOF",
      'IndentationError: unexpected indent',
    ],
    [
      'cat heredoc writes file then python3 runs file',
      "cat <<'EOF' > /tmp/foo.py\nx=\nEOF\npython3 /tmp/foo.py",
      '  File "/tmp/foo.py", line 1\n    x=\n      ^\nSyntaxError: invalid syntax',
    ],
    [
      'node ESM heredoc importing broken file:///.../foo.mjs',
      "node --input-type=module <<'EOF'\nawait import('file:///tmp/foo.mjs');\nEOF",
      [
        'file:///tmp/foo.mjs:1',
        'export const x = ;',
        '                 ^',
        '',
        "SyntaxError: Unexpected token ';'",
        '    at compileSourceTextModule (node:internal/modules/esm/utils:318:16)',
        '    at node:internal/main/eval_stdin:34:5',
      ].join('\n'),
    ],
    [
      'node CJS heredoc requiring broken /tmp/bad.js',
      "node - <<'EOF'\nrequire('/tmp/bad.js');\nEOF",
      [
        '/tmp/bad.js:1',
        'const x = ;',
        '          ^',
        '',
        "SyntaxError: Unexpected token ';'",
        '    at wrapSafe (node:internal/modules/cjs/loader:1804:18)',
        '    at [stdin]:1:1',
        '    at node:internal/main/eval_stdin:51:5',
      ].join('\n'),
    ],
    [
      'node heredoc JSON.parse (<anonymous_script>)',
      "node - <<'EOF'\nJSON.parse('{bad');\nEOF",
      [
        '<anonymous_script>:1',
        '{bad',
        ' ^',
        '',
        "SyntaxError: Expected property name or '}' in JSON at position 1 (line 1 column 2)",
        '    at JSON.parse (<anonymous>)',
        '    at [stdin]:1:6',
        '    at node:internal/main/eval_stdin:51:5',
      ].join('\n'),
    ],
    [
      'node heredoc vm.Script (evalmachine.<anonymous>)',
      "node - <<'EOF'\nnew (require('node:vm').Script)('const x = ;');\nEOF",
      [
        'evalmachine.<anonymous>:1',
        'const x = ;',
        '          ^',
        '',
        "SyntaxError: Unexpected token ';'",
        '    at [stdin]:1:1',
      ].join('\n'),
    ],
    [
      'node ESM -e eval_string with << elsewhere in script',
      "cat <<'EOF' > /tmp/msg.txt\nok\nEOF\nnode --input-type=module -e 'export const x = ;'",
      [
        'file:///tmp/work/[eval1]:1',
        'export const x = ;',
        '                 ^',
        '',
        "SyntaxError: Unexpected token ';'",
        '    at compileSourceTextModule (node:internal/modules/esm/utils:318:16)',
        '    at node:internal/main/eval_string:37:3',
      ].join('\n'),
    ],
    [
      'node relative .mjs file SyntaxError after [stdin]:1 output',
      "cat <<'EOF' > src/bad.mjs\nexport const x = ;\nEOF\nnode src/bad.mjs",
      [
        '[stdin]:1',
        'ok',
        '',
        'src/bad.mjs:1',
        'export const x = ;',
        '                 ^',
        "SyntaxError: Unexpected token ';'",
      ].join('\n'),
    ],
    [
      'script without << never emits E_HEREDOC_SYNTAX',
      'python3 foo.py',
      PY_STDIN_SYNTAX,
    ],
    [
      'bitshift << with python3 -c reports <string>, not <stdin>',
      "python3 -c 'print(1 << 2)'",
      '  File "<string>", line 1\n    x=\n      ^\nSyntaxError: invalid syntax',
    ],
    ['missing input fields', undefined, undefined],
  ];

  for (const [label, script, output] of negatives) {
    assert.equal(isHeredocSyntaxError({ script, output }), false, `expected false for ${label}`);
    assert.doesNotMatch(pickFailureHint([{ script, output, exitCode: 1 }]), /E_HEREDOC_SYNTAX/, `unexpected hint for ${label}`);
  }
});

test('workspaceRun emits hint: code=E_HEREDOC_SYNTAX on line 2 only for real heredoc syntax errors', async t => {
  const ctx = makeCtx(t);
  await mkdir(ctx.rootDir, { recursive: true });
  await writeFile(join(ctx.dir, 'bad.py'), 'def broken(\n', 'utf8');
  await writeFile(join(ctx.dir, 'bad.mjs'), 'export const x = ;\n', 'utf8');
  await writeFile(join(ctx.dir, 'bad.cjs'), 'const x = ;\n', 'utf8');

  const pyHeredoc = await workspaceRun({ script: "python3 -B - <<'EOF'\nx=\nEOF" }, ctx);
  assert.match(pyHeredoc.split('\n')[0], /^RUN exit=1 /);
  assert.match(pyHeredoc.split('\n')[1], /^hint: code=E_HEREDOC_SYNTAX /);

  const nodeCjsHeredoc = await workspaceRun({ script: "node - <<'EOF'\nconst x = ;\nEOF" }, ctx);
  assert.match(nodeCjsHeredoc.split('\n')[0], /^RUN exit=1 /);
  assert.match(nodeCjsHeredoc.split('\n')[1], /^hint: code=E_HEREDOC_SYNTAX /);

  const nodeEsmHeredoc = await workspaceRun({ script: "node --input-type=module <<'EOF'\nexport const x = ;\nEOF" }, ctx);
  assert.match(nodeEsmHeredoc.split('\n')[0], /^RUN exit=1 /);
  assert.match(nodeEsmHeredoc.split('\n')[1], /^hint: code=E_HEREDOC_SYNTAX /);

  const pyAst = await workspaceRun({
    script: `python3 -B - <<'EOF'\nimport ast\np = ${JSON.stringify(join(ctx.dir, 'bad.py'))}\nast.parse(open(p).read(), filename=p)\nEOF`,
  }, ctx);
  assert.match(pyAst, /^RUN exit=1 /);
  assert.doesNotMatch(pyAst, /E_HEREDOC_SYNTAX/);

  const mjsImport = await workspaceRun({
    script: `node --input-type=module <<'EOF'\nawait import(${JSON.stringify(`file://${join(ctx.dir, 'bad.mjs')}`)});\nEOF`,
  }, ctx);
  assert.match(mjsImport, /^RUN exit=1 /);
  assert.doesNotMatch(mjsImport, /E_HEREDOC_SYNTAX/);

  const cjsRequire = await workspaceRun({
    script: `node - <<'EOF'\nrequire(${JSON.stringify(join(ctx.dir, 'bad.cjs'))});\nEOF`,
  }, ctx);
  assert.match(cjsRequire, /^RUN exit=1 /);
  assert.doesNotMatch(cjsRequire, /E_HEREDOC_SYNTAX/);

  // Regular file execution syntax errors never emit E_HEREDOC_SYNTAX
  const pyFile = await workspaceRun({ command: 'python3', args: ['-B', join(ctx.dir, 'bad.py')] }, ctx);
  assert.match(pyFile, /^RUN exit=1 /);
  assert.doesNotMatch(pyFile, /E_HEREDOC_SYNTAX/);

  // Non-heredoc stdin via command+args does not trigger E_HEREDOC_SYNTAX
  const pyStdinPipe = await workspaceRun({ command: 'python3', args: ['-'], stdin: 'x=\n' }, ctx);
  assert.match(pyStdinPipe, /^RUN exit=1 /);
  assert.doesNotMatch(pyStdinPipe, /E_HEREDOC_SYNTAX/);

  // steps places ranked failure hint on line 2 (E_FIND_PARENS outranks E_HEREDOC_SYNTAX)
  const stepsRes = await workspaceRun({
    steps: [
      { label: 'heredoc', script: "python3 -B - <<'EOF'\nx=\nEOF" },
      { label: 'find-err', command: process.execPath, args: ['-e', 'console.error("find: paths must precede expression"); process.exit(1)'] },
    ],
  }, ctx);
  assert.match(stepsRes.split('\n')[0], /^RUN steps 0\/2 ok, 2 failed /);
  assert.match(stepsRes.split('\n')[1], /^hint: code=E_FIND_PARENS /);

  const singleHeredocStep = await workspaceRun({
    steps: [{ label: 'heredoc', script: "python3 -B - <<'EOF'\nx=\nEOF" }],
  }, ctx);
  assert.match(singleHeredocStep.split('\n')[0], /^RUN steps 0\/1 ok, 1 failed /);
  assert.match(singleHeredocStep.split('\n')[1], /^hint: code=E_HEREDOC_SYNTAX /);
});
