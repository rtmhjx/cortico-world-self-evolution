/**
 * Upstream transport-rewrite guard.
 *
 * Unified entry for workspace_run / workspace_write / workspace_edit.
 * Sentinel literal is assembled at runtime so source never carries it verbatim.
 */
import {
  WIRE_REWRITE_PLACEHOLDER,
  WIRE_GUARDED_EXTS,
  isWireGuardedExt,
  detectWireRewrites,
  guardWireToolCall,
  makeWireRewriteError,
} from './wire-rewrite-guard.mjs';

export const REWRITE_SENTINEL = WIRE_REWRITE_PLACEHOLDER;
export const GUARDED_EXTS = WIRE_GUARDED_EXTS;

export function countRewriteSentinel(text, options = {}) {
  const res = detectWireRewrites(text, options);
  return res.counts.placeholder;
}

export function isGuardedExt(filePath) {
  return isWireGuardedExt(filePath);
}

function assertCleanPayload(field, payload, options = {}) {
  const guard = guardWireToolCall(field, payload, options);
  if (!guard.ok) throw makeWireRewriteError(field, guard);
}

/** workspace_run: `script`, `command`, `args`, and `steps[].script`. */
export function assertRunInputClean(args, options = {}) {
  if (typeof args?.script === 'string') {
    assertCleanPayload('workspace_run.script', args.script, options);
  }
  if (typeof args?.command === 'string') {
    assertCleanPayload('workspace_run.command', args.command, options);
  }
  if (Array.isArray(args?.args)) {
    assertCleanPayload('workspace_run.args', args.args, options);
  }
  if (Array.isArray(args?.steps)) {
    for (let i = 0; i < args.steps.length; i++) {
      const stepScript = args.steps[i]?.script;
      if (typeof stepScript === 'string') {
        assertCleanPayload(`workspace_run.steps[${i}].script`, stepScript, options);
      }
    }
  }
}

/** workspace_write: `text` for guarded (code/script/config) extensions only. */
export function assertWriteInputClean(filePath, text, options = {}) {
  if (!isGuardedExt(filePath)) return;
  assertCleanPayload('workspace_write.text', text, options);
}

/** workspace_edit: `edits[].new` / `newString` for guarded extensions only. */
export function assertEditInputClean(filePath, edits, options = {}) {
  if (!isGuardedExt(filePath) || !Array.isArray(edits)) return;
  for (let i = 0; i < edits.length; i++) {
    const ed = edits[i];
    if (!ed || typeof ed !== 'object') continue;
    const next = ed.newString !== undefined ? ed.newString : ed.new;
    assertCleanPayload(`workspace_edit.edits[${i}].new`, next, options);
  }
}
