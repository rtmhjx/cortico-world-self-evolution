import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const [agent, ...args] = process.argv.slice(2);
const task = args[0] === '--argument' ? args[1] : readFileSync(0, 'utf8');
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
