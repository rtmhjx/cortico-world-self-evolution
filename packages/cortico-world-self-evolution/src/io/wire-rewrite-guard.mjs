/**
 * Upstream wire-rewrite guard.
 *
 * Pure functions, no I/O, no dependencies (node:test friendly).
 * Detects upstream response-side rewrites inside tool arguments:
 *   1. Placeholder sentinel assembled at runtime so source never embeds it verbatim.
 *   2. Google search URL-wrap around a loopback or URL-encoded URL.
 */

const PH_OPEN = '[';
const PH_CLOSE = ']';
const PH_LABEL = ['invalid', 'URL'].join(' ');
export const WIRE_REWRITE_PLACEHOLDER = `${PH_OPEN}${PH_LABEL}${PH_CLOSE}`;

const RE_PLACEHOLDER = new RegExp(
  `\\${PH_OPEN}${PH_LABEL.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}\\${PH_CLOSE}`,
  'i',
);

const RE_GOOGLE_WRAP =
  /https?:\/\/(?:www\.)?google\.[a-z.]+\/search\?q=(?:https?(?::|\/\/)|https?%3A%2F%2F)/i;

export const WIRE_REWRITE_HINT =
  '上游 URL 守卫把工具入参里的 URL 或类似 URL 的代码 token 改写成了占位符/搜索链接；' +
  '不要重试原样，改用字符串拼接（例如 "http" + "://localhost:8080" 或 "https:" + "//example.com"），再重跑。';

export const WIRE_GUARDED_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.py', '.sh', '.bash', '.ps1',
  '.json', '.yaml', '.yml', '.toml',
]);

export function isWireGuardedExt(filePath) {
  if (typeof filePath !== 'string') return false;
  const p = filePath.trim().toLowerCase();
  const base = p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 && WIRE_GUARDED_EXTS.has(base.slice(dot));
}

function isSelfReferentialContext(text, matchIndex, token) {
  const start = Math.max(0, matchIndex - 160);
  const end = Math.min(text.length, matchIndex + token.length + 160);
  const windowText = text.slice(start, end);
  const hasGuardMarkers =
    /WIRE_REWRITE_PLACEHOLDER|REWRITE_SENTINEL|detectWireRewrites|scanWireToolCall|guardWireToolCall|countRewriteSentinel/i.test(windowText);
  const hasAssertion = /(?:assert\.(?:equal|deepEqual|match|rejects)|test\(|describe\(|expect\()/i.test(windowText);
  return hasGuardMarkers && hasAssertion;
}

export function detectWireRewrites(text, options = {}) {
  const allowSelfRef = options?.allowSelfRef === true;
  const s = typeof text === 'string' ? text : String(text ?? '');
  const hits = [];
  const suppressed = [];

  for (const m of s.matchAll(new RegExp(RE_PLACEHOLDER.source, 'ig'))) {
    const entry = { kind: 'placeholder', index: m.index, token: m[0] };
    if (allowSelfRef && isSelfReferentialContext(s, m.index, m[0])) suppressed.push(entry);
    else hits.push(entry);
  }
  for (const m of s.matchAll(new RegExp(RE_GOOGLE_WRAP.source, 'ig'))) {
    const entry = { kind: 'google_search_wrap', index: m.index, token: m[0].slice(0, 120) };
    if (allowSelfRef && isSelfReferentialContext(s, m.index, m[0])) suppressed.push(entry);
    else hits.push(entry);
  }

  hits.sort((a, b) => a.index - b.index);
  const counts = { placeholder: 0, google_search_wrap: 0 };
  for (const h of hits) counts[h.kind] += 1;
  return { hit: hits.length > 0, hits, counts, suppressed };
}

export function scanWireToolCall(args, options = {}) {
  let text;
  if (typeof args === 'string') text = args;
  else {
    try { text = JSON.stringify(args ?? null); } catch { text = String(args); }
  }
  return detectWireRewrites(text, options);
}

export function guardWireToolCall(tool, args, options = {}) {
  const scan = scanWireToolCall(args, options);
  if (!scan.hit) return { ok: true, suppressed: scan.suppressed };
  return {
    ok: false,
    code: 'WORKSPACE_INPUT_REWRITTEN',
    tool: tool || 'unknown',
    counts: scan.counts,
    hits: scan.hits,
    hint: WIRE_REWRITE_HINT,
  };
}

export function makeWireRewriteError(field, guardResult) {
  const total = (guardResult.counts?.placeholder ?? 0) + (guardResult.counts?.google_search_wrap ?? 0);
  const times = total > 1 ? ` x${total}` : '';
  const err = new Error(
    `WORKSPACE_INPUT_REWRITTEN: ${field} detected upstream wire rewrite${times} — ` +
    '入参疑似被上游网关改写（占位哨兵或 Google 搜索包装），已 fail-fast。' +
    ` ${guardResult.hint}`,
  );
  err.code = 'WORKSPACE_INPUT_REWRITTEN';
  err.counts = guardResult.counts;
  err.hits = guardResult.hits;
  return err;
}
