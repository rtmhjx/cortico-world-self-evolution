import assert from 'node:assert/strict';
import test from 'node:test';
import { getWorkspaceSpecs } from '../src/tool-specs.mjs';

const FORBIDDEN_COMBINATORS = new Set(['oneOf', 'anyOf', 'allOf', 'not']);

function assertCleanObjectSchemas(node, path = 'root') {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((item, index) => assertCleanObjectSchemas(item, `${path}[${index}]`));
    return;
  }
  for (const key of Object.keys(node)) {
    assert.ok(!FORBIDDEN_COMBINATORS.has(key), `Forbidden combinator "${key}" at ${path}`);
  }
  if (node.type === 'object') {
    assert.equal(node.additionalProperties, false, `Missing additionalProperties:false at ${path}`);
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'properties' && value && typeof value === 'object') {
      for (const [propName, propSchema] of Object.entries(value)) {
        assertCleanObjectSchemas(propSchema, `${path}.properties.${propName}`);
      }
    } else {
      assertCleanObjectSchemas(value, `${path}.${key}`);
    }
  }
}

test('T-spec-1: default tool names strictly equal the 5 v2 tools in order', () => {
  const names = getWorkspaceSpecs().map(spec => spec.name);
  assert.deepEqual(names, [
    'workspace_read',
    'workspace_write',
    'workspace_edit',
    'workspace_run',
    'workspace_job',
  ]);
});

test('T-spec-2: parameters contain no combinators and every object node sets additionalProperties:false', () => {
  for (const spec of getWorkspaceSpecs()) {
    assertCleanObjectSchemas(spec.parameters, spec.name);
  }
});

test('T-spec-3: permissions filtering works and total description length < 1800', () => {
  const readOnly = getWorkspaceSpecs({ permissions: new Set(['read']) });
  assert.deepEqual(readOnly.map(spec => spec.name), ['workspace_read']);

  const all = getWorkspaceSpecs({ skillPath: '/path/to/skills/workspace/SKILL.md' });
  const totalDescLength = all.reduce((sum, spec) => sum + spec.description.length, 0);
  assert.ok(totalDescLength < 1800, `Expected total description chars < 1800, got ${totalDescLength}`);
});

test('T-spec-4: unrestricted:false still states workspace_run is NOT sandboxed', () => {
  const specs = getWorkspaceSpecs({ unrestricted: false });
  const run = specs.find(spec => spec.name === 'workspace_run');
  assert.ok(run);
  assert.match(run.description, /NOT sandboxed|no sandbox/i);
  const read = specs.find(spec => spec.name === 'workspace_read');
  assert.match(read.description, /inside the workspace root/);
});
