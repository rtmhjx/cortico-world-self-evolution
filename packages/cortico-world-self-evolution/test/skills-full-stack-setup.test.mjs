import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (rel) => readFile(new URL(rel, import.meta.url), 'utf8');

test('full-stack guide distinguishes current packages, the optional profile and legacy integrations', async () => {
  const pkg = JSON.parse(await read('../package.json'));
  assert.ok(pkg.files.includes('skills'), 'package.json files allowlist must cover skills/');
  const skill = await read('../skills/full-stack-setup/SKILL.md');
  assert.match(skill, /^---\r?\nname: full-stack-setup\r?\ndescription: .+\r?\n---\r?\n/);
  for (const name of [
    'cortico-world-self-evolution',
    'cortico-world-peer-stream',
    'cortico-world-dynamic-operator',
    'cortico-world-workspace-operator',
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
    '02-incomplete-truncation-hint.patch',
    '03-dynamic-reload-prefix-design.md',
    'artifactCheck',
    'accepted/pending',
    'worlds.workspace.operator',
    'reasoning_text',
    'WORKSPACE_INPUT_REWRITTEN',
    'callback-receiver',
  ]) {
    assert.ok(skill.includes(hint), `guide must cover ${hint}`);
  }
  assert.ok(skill.length < 4500, 'guide should fit a short on-demand read');
  assert.doesNotMatch(skill, /03-self-evo-request-tail-hook|亚 2ms/);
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

test('guides retain extension discovery as an option without forcing a tool order', async () => {
  const [pkgRaw, skill, workspaceSkill, readme, changelog] = await Promise.all([
    read('../package.json'),
    read('../skills/full-stack-setup/SKILL.md'),
    read('../skills/workspace/SKILL.md'),
    read('../README.md'),
    read('../CHANGELOG.md'),
  ]);
  const { version } = JSON.parse(pkgRaw);
  assert.equal(version, '4.0.0');
  for (const doc of [skill, workspaceSkill, readme]) {
    assert.ok(doc.includes('Pal-AI-Lab/cortico-extensions'));
    assert.doesNotMatch(doc, /重工程先|别急着|Market-first default|只有「确实找不到」/);
  }
  assert.match(skill, /catalog[.]json/);
  assert.match(skill, /sticky/);
  assert.match(skill, /npm/);
  assert.ok(readme.includes(`(v${version})`));
  assert.match(changelog, /^## 3\.5\.4$/m);
  assert.match(changelog, /## 3\.5\.4[\s\S]*Pal-AI-Lab\/cortico-extensions/);
});
