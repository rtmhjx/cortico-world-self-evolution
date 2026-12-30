// Keep the model-facing API identical for direct manager use and API 6 mounts.
export const BRIDGE_SPEC = Object.freeze({
  name: 'world_operator',
  description: 'catalog lists Worlds and guides (id selects a guide). mount returns signatures. call uses a mounted World. exec acquires and releases one reference. call/exec take id, tool and args.',
  tags: ['read', 'act'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['action'],
    properties: {
      action: { type: 'string', enum: ['catalog', 'mount', 'call', 'exec', 'unmount', 'status'] },
      id: { type: 'string', minLength: 1, maxLength: 120 },
      tool: { type: 'string', minLength: 1, maxLength: 120 },
      args: { type: 'object' },
      ttlMs: { type: 'integer', minimum: 1, description: 'Idle TTL override (ms).' },
      force: { type: 'boolean', description: 'Abort on unmount.' },
      config: { type: 'object', description: 'Mount overrides.' },
    },
  },
});

const pending = new Set(['planned', 'queued', 'claimed', 'accepted', 'running']);
const blocked = new Set(['needs_permission', 'unavailable', 'rejected']);
const MAX_RECEIPT_CHARS = 1_048_576;

// Desktop pet returns a typed first line and a localized body. Only this
// protocol allows trailing text. Other children must return one JSON value.
function petHeader(line) {
  const value = JSON.parse(line);
  if (!value || !['action', 'observation'].includes(value.kind) ||
      typeof value.screenshot !== 'boolean' || value.effect !== 'unknown' ||
      ![true, false, null].includes(value.dispatched)) return null;
  switch (value.phase) {
    case 'completed':
      return value.kind === 'observation' && value.outcome === 'succeeded' && value.dispatched === false ? value : null;
    case 'blocked':
      return blocked.has(value.outcome) && value.dispatched === false ? value : null;
    case 'accepted':
      return value.outcome === 'pending' && value.dispatched === true ? value : null;
    case 'failed':
      return value.outcome === 'failed' && typeof value.dispatched === 'boolean' ? value : null;
    case 'unknown':
      return value.outcome === 'unknown' && value.dispatched === null ? value : null;
    default:
      return null;
  }
}

// Inspect one return value. Nested output, event bodies, and log lines are
// content. The caller's own envelope always takes precedence over text.
function receiptOf(output, tool) {
  if (output?.phase || output?.outcome || output?.state) return output;
  const text = typeof output === 'string' ? output : output?.text;
  if (typeof text !== 'string' || !/^\s*\{/.test(text)) return output;
  try {
    const end = tool.startsWith('pet_cua_') ? text.indexOf('\n') : -1;
    if (end > 0 && end <= MAX_RECEIPT_CHARS && text.startsWith('{')) {
      return petHeader(text.slice(0, end));
    }
    return text.length <= MAX_RECEIPT_CHARS ? JSON.parse(text) : null;
  } catch { return null; }
}

export function childStatus(output, tool) {
  const device = tool === 'coodock_use' || /^(?:pet_)?cua_/.test(tool);
  const detail = receiptOf(output, tool);
  const phase = detail?.phase;
  const outcome = detail?.outcome ?? detail?.state;
  const failed = output?.failed === true || detail?.failed === true || output?.ok === false || detail?.ok === false;
  const intent = detail?.frame_origin === 'shared' ? 'observation' : detail?.kind;
  const kind = device && ['action', 'observation'].includes(intent) ? { kind: intent } : {};
  const status = (ok, phase, outcome) => ({ ok, phase, outcome, ...kind });

  if (phase === 'blocked' || blocked.has(outcome)) {
    return status(false, 'blocked', blocked.has(outcome) ? outcome : 'rejected');
  }
  if (phase === 'failed' || outcome === 'failed') return status(false, 'failed', 'failed');
  // A minimized window can prevent even a dry run. Preserve both the plan
  // and the failure flag without reporting that any input was dispatched.
  if (device && phase === 'planned' && outcome === 'pending') return status(!failed, 'planned', 'pending');
  if (failed && phase !== 'unknown' && outcome !== 'unknown') return status(false, 'failed', 'failed');
  if (phase === 'unknown' || outcome === 'unknown' || detail == null) return status(!failed, 'unknown', 'unknown');
  if (phase === 'planned' || detail?.dryRun === true || detail?.doneReason === 'action_planned') {
    return status(true, 'planned', 'pending');
  }
  if (pending.has(phase)) return status(true, phase, 'pending');
  if (outcome === 'pending') return status(true, 'accepted', 'pending');
  if (device) {
    if (outcome === 'queued_for_phone' || outcome === 'queued') return status(true, 'queued', 'pending');
    if (outcome === 'claimed') return status(true, 'claimed', 'pending');
    if (outcome === 'speaking') return status(true, 'running', 'pending');
    // A device call can return normally before the device acts. A legacy
    // "done" without a confirmed effect stays unknown.
    if (phase !== 'completed' || outcome !== 'succeeded') return status(true, 'unknown', 'unknown');
    // Current desktop adapters can attest an observation, but do not
    // provide a device-confirmed terminal action receipt.
    if (tool !== 'coodock_use' && intent !== 'observation') return status(true, 'unknown', 'unknown');
  }
  return status(true, 'completed', 'succeeded');
}

export function bridgeReply(data) {
  const payload = { ok: true, phase: 'completed', outcome: 'succeeded', ...data };
  // Keep binary content on the API 6 attachment path. Serializing a
  // screenshot into the tool text loses the image and floods the event log.
  let blobs;
  if (payload.output && Object.hasOwn(payload.output, 'blobs')) {
    const { blobs: attachments, ...display } = payload.output;
    payload.output = display;
    if (Array.isArray(attachments) && attachments.length) blobs = attachments;
  }
  const text = JSON.stringify(payload);
  if (!blobs && payload.ok) return text;
  return { text, ...(blobs && { blobs }), ...(!payload.ok && { failed: true }) };
}
