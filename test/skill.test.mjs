import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const skillFile = fileURLToPath(new URL('../skills/workspace/SKILL.md', import.meta.url));

function parseFrontmatter(markdown) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(markdown);
  assert.ok(match, 'SKILL.md must begin with YAML frontmatter delimited by ---');
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx > 0) {
      meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  return { meta, body: match[2] };
}

test('T-skill: SKILL.md has valid frontmatter, covers all 5 v2 tools, excludes removed identifiers, and stays <= 80 lines', async () => {
  const raw = await readFile(skillFile, 'utf8');
  const lines = raw.trimEnd().split(/\r?\n/);
  assert.ok(lines.length <= 80, `Expected SKILL.md <= 80 lines, got ${lines.length}`);

  const { meta, body } = parseFrontmatter(raw);
  assert.equal(meta.name, 'workspace');
  assert.ok(meta.description && meta.description.length > 10, 'frontmatter description is required');

  for (const toolName of ['workspace_read', 'workspace_write', 'workspace_edit', 'workspace_run', 'workspace_job']) {
    assert.ok(body.includes(toolName), `SKILL.md body must mention ${toolName}`);
  }
  assert.match(body, /sinceOutputBytes/);
  assert.match(body, /newOutputBytes/);
  const removedIdentifiers = [
    ['workspace', 'create'].join('_'),
    ['workspace', 'search'].join('_'),
    ['workspace', 'download'].join('_'),
  ];
  for (const removed of removedIdentifiers) {
    assert.ok(!body.includes(removed), `SKILL.md body must not mention removed identifier ${removed}`);
  }
});
