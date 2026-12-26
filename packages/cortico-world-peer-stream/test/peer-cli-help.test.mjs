import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/peer-cli.mjs';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PEER_CLI_PATH = resolve(TEST_DIR, '..', 'src', 'peer-cli.mjs');

function createBufferStream() {
  let buf = '';
  return {
    write(chunk) {
      buf += String(chunk);
    },
    text() {
      return buf;
    },
  };
}

test('peer-cli runCli prints usage to stdout and exits 0 for --help, -h, help, and subcommand --help', async () => {
  for (const argv of [['--help'], ['-h'], ['help'], ['status', '--help'], ['status', '-h']]) {
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runCli(argv, { env: {}, stdout, stderr });
    assert.equal(code, 0, `expected exit 0 for ${JSON.stringify(argv)}; stderr=${stderr.text()}`);
    assert.match(stdout.text(), /^Usage: peer-cli\.mjs /);
    assert.equal(stderr.text(), '');
  }
});

test('peer-cli runCli prints USAGE error to stderr and exits 1 for missing or unknown subcommand', async () => {
  for (const argv of [[], ['unknown-subcommand'], ['--bogus-flag']]) {
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runCli(argv, { env: {}, stdout, stderr });
    assert.equal(code, 1, `expected exit 1 for ${JSON.stringify(argv)}`);
    assert.equal(stdout.text(), '');
    const parsed = JSON.parse(stderr.text());
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error, 'USAGE');
    assert.match(parsed.message, /^Usage: peer-cli\.mjs /);
  }
});

test('peer-cli.mjs process execution exits 0 on --help/-h/help and non-zero on unknown subcommand', () => {
  for (const args of [['--help'], ['-h'], ['help']]) {
    const res = spawnSync(process.execPath, [PEER_CLI_PATH, ...args], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    assert.match(res.stdout, /^Usage: peer-cli\.mjs /);
    assert.equal(res.stderr, '');
  }

  const badRes = spawnSync(process.execPath, [PEER_CLI_PATH, 'unknown-subcommand'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.notEqual(badRes.status, 0);
  assert.equal(badRes.stdout, '');
  const errPayload = JSON.parse(badRes.stderr);
  assert.equal(errPayload.ok, false);
  assert.equal(errPayload.error, 'USAGE');
});
