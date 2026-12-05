import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const [agent, ...args] = process.argv.slice(2);
if (agent === 'opencode' && args.includes('--help')) {
  console.log(process.env.WORKSPACE_TEST_OPENCODE_VERSION ? 'opencode run [message..]' : '  --standalone  use a private server');
  process.exit(0);
}
if (agent === 'opencode' && args[0] === '--version') {
  console.log(process.env.WORKSPACE_TEST_OPENCODE_VERSION ?? 'opencode v2.3.2');
  process.exit(0);
}
const task = args[0] === '--argument' ? args[1] : readFileSync(0, 'utf8');
if (task === 'leave-helper' || task === 'hold-helper') {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore', windowsHide: true });
  writeFileSync('helper.pid', String(child.pid));
  child.unref();
  if (task === 'hold-helper') setInterval(() => {}, 60000);
}
if (task === 'long-output') process.stdout.write(Buffer.alloc(8 * 1024 * 1024, 'x'));
if (task === 'hold') {
  writeFileSync('running.pid', String(process.pid));
  setInterval(() => {}, 60000);
}
if (task === 'edit') {
  writeFileSync('tracked.txt', 'edited\n');
  writeFileSync('draft 空.txt', 'untracked\n');
}
if (task === 'commit') {
  writeFileSync('agent.txt', 'committed\n');
  execFileSync('git', ['add', 'agent.txt']);
  execFileSync('git', ['-c', 'user.name=Mock', '-c', 'user.email=mock@invalid', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'agent commit']);
}
if (task === 'fail') process.exitCode = 17;
process.stdout.write(JSON.stringify({ agent, args, task, denied: process.env.W82_PRIVATE ?? null }));
