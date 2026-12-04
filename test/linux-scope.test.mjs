import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { buildIsolatedCommand } from '../src/runtime/linux-scope.mjs';
import { spawnCommand } from '../src/runtime/process.mjs';

const run = argv => spawnCommand({ unitName: `test-${randomUUID()}`, argv }, {
  cwd: process.cwd(), timeoutMs: 5000,
});

test('only a valid readiness marker authorizes execution, even for a failing command', async () => {
  const launcher = `
    const fs = require('node:fs');
    fs.writeSync(3, process.argv[1]);
    if (fs.readFileSync(0, 'utf8') !== '1\\n') process.exit(125);
    process.stdout.write('executed');
    process.exitCode = 7;
  `;
  for (const marker of ['1', '0']) {
    const result = await run([process.execPath, '-e', launcher, marker]);
    assert.equal(result.reason, null);
    assert.equal(result.scopeStarted, marker === '1');
    assert.equal(result.code, marker === '1' ? 7 : 125);
    assert.equal(result.output, marker === '1' ? 'executed' : '');
  }
});

test('a broken acknowledgement pipe after readiness does not allow retry', async () => {
  const result = await run([process.execPath, '-e', `
    const fs = require('node:fs');
    fs.closeSync(0);
    fs.writeSync(3, '1');
    process.exitCode = 125;
  `]);
  assert.equal(result.scopeStarted, true);
  assert.equal(result.code, 125);
});

test('a redirected readiness marker cannot start the Linux payload', { skip: process.platform !== 'linux' }, async () => {
  const { argv } = buildIsolatedCommand(['/bin/sh', '-c', 'printf executed; exit 7'], {
    isolateScope: true, systemdRunPath: 'systemd-run', env: {},
  });
  const launcher = argv.slice(argv.indexOf('--') + 1);
  const ready = await run(launcher);
  assert.equal(ready.scopeStarted, true);
  assert.equal(ready.code, 7);
  assert.match(ready.output, /executed/);
  // A successful write to the wrong fd must not allow unobserved execution.
  const lost = await run(['/bin/sh', '-c', 'exec "$@" 3>/dev/null', 'shim', ...launcher]);
  assert.equal(lost.reason, null);
  assert.equal(lost.scopeStarted, false);
  assert.equal(lost.code, 125);
  assert.doesNotMatch(lost.output, /executed/);
});
