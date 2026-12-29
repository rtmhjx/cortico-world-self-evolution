import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (rel) => readFile(new URL(rel, import.meta.url), 'utf8');

test('full-stack-setup skill ships with frontmatter and a complete 6-package map', async () => {
  const pkg = JSON.parse(await read('../package.json'));
  assert.ok(pkg.files.includes('skills'), 'package.json files allowlist must cover skills/');
  const skill = await read('../skills/full-stack-setup/SKILL.md');
  assert.match(skill, /^---\r?\nname: full-stack-setup\r?\ndescription: .+\r?\n---\r?\n/);
  for (const name of [
    'cortico-world-self-evolution',
    'cortico-world-peer-stream',
    'cortico-world-hot-change',
    'cortico-self-mem',
    'cortico-self-evo',
    'cortico-swarm-cli',
  ]) {
    assert.ok(skill.includes(name), `guide must mention ${name}`);
  }
  for (const hint of [
    'allowSelfPatch: false',
    'assignmentRev',
    'runtime-patches/',
    '01-host-synergy.patch',
    '03-self-evo-request-tail-hook.patch',
    'DeepSeek',
    'MiniMax',
    'Qwen',
    'reasoning_text',
    'WORKSPACE_INPUT_REWRITTEN',
    'callback-receiver',
  ]) {
    assert.ok(skill.includes(hint), `guide must cover ${hint}`);
  }
  assert.ok(skill.length < 24000, 'cold skill must stay lean');
});

test('skill entries are linked from workspace SKILL.md, README and CHANGELOG', async () => {
  const [workspaceSkill, readme, changelog] = await Promise.all([
    read('../skills/workspace/SKILL.md'),
    read('../README.md'),
    read('../CHANGELOG.md'),
  ]);
  assert.ok(workspaceSkill.includes('full-stack-setup/SKILL.md'));
  assert.ok(readme.includes('skills/full-stack-setup/SKILL.md'));
  assert.match(changelog, /## 3\.5\.3[\s\S]*full-stack-setup/);
});

test('full-stack-setup skill avoids host paths and private identifiers', async () => {
  const skill = await read('../skills/full-stack-setup/SKILL.md');
  const forbidden = [
    ['/', 'home', '/'].join(''),
    ['/', 'mnt', '/'].join(''),
    ['C:', '\\', 'Users', '\\'].join(''),
    ['ti', 'na'].join(''),
    ['ne', 'on'].join(''),
    ['car', 'bon'].join(''),
    ['coo', 'dock'].join(''),
  ];
  for (const needle of forbidden) {
    assert.equal(skill.toLowerCase().includes(needle.toLowerCase()), false, `forbidden token leaked: ${needle}`);
  }
  assert.equal(/(?<![a-z0-9])w(?:-\d+|\d{2,})(?!\d)/i.test(skill), false, 'internal task id leaked');
});

test('3.5.4 market-first default rule lands in both skills, README, CHANGELOG and package version', async () => {
  const [pkgRaw, skill, workspaceSkill, readme, changelog] = await Promise.all([
    read('../package.json'),
    read('../skills/full-stack-setup/SKILL.md'),
    read('../skills/workspace/SKILL.md'),
    read('../README.md'),
    read('../CHANGELOG.md'),
  ]);
  const { version } = JSON.parse(pkgRaw);
  assert.equal(version, '3.5.6-rc.0');
  assert.match(skill, /^## 0\.5 默认原则：重工程先找现成 World/m);
  for (const needle of [
    'Pal-AI-Lab/cortico-extensions',
    'catalog.json',
    'sticky',
    'cortico-world-hot-change',
    'npm',
    '拆解复用',
    '从零手搓',
  ]) {
    assert.ok(skill.includes(needle), `full-stack-setup must document the market-first rule (${needle})`);
  }
  assert.ok(workspaceSkill.includes('Pal-AI-Lab/cortico-extensions'), 'workspace skill must point at the market-first rule');
  assert.ok(readme.includes('Pal-AI-Lab/cortico-extensions'), 'README must document the market-first rule');
  assert.ok(readme.includes(`(v${version})`));
  assert.match(changelog, /^## 3\.5\.4$/m);
  assert.match(changelog, /## 3\.5\.4[\s\S]*Pal-AI-Lab\/cortico-extensions/);
});
