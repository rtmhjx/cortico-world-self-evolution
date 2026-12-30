/**
 * Upstream wire-rewrite guard.
 *
 * Pure functions, no I/O, no dependencies (node:test friendly).
 * Detects upstream response-side rewrites inside tool arguments:
 *   1. Placeholder sentinel assembled at runtime so source never embeds it verbatim.
 *   2. Google search or redirect URL-wrap (/search?q=, /url?q=, /url?url=) around an
 *      http(s) or percent-encoded URL.
 */

const PH_OPEN = '[';
const PH_CLOSE = ']';
const PH_LABEL = ['invalid', 'URL'].join(' ');
export const WIRE_REWRITE_PLACEHOLDER = `${PH_OPEN}${PH_LABEL}${PH_CLOSE}`;

const RE_PLACEHOLDER = new RegExp(
  `\\${PH_OPEN}${PH_LABEL.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}\\${PH_CLOSE}`,
  'i',
);

const RE_GOOGLE_HOST = /(?:www\.)?google\.[a-z]{2,}(?:\.[a-z]{2})?/i;
const RE_GOOGLE_WRAP = new RegExp(
  `https?:\\/\\/${RE_GOOGLE_HOST.source}\\/` +
    `(?:search\\?(?:[^\\s'"\`<>()\\\\;#]*?&)?q=|url\\?(?:[^\\s'"\`<>()\\\\;#]*?&)?(?:q|url)=)` +
    `https?(?::\\/\\/|%3A(?:%2F%2F|\\/\\/)|%253A%252F%252F)[^\\s'"\`<>()\\\\;]*`,
  'i',
);
const RE_GOOGLE_HOST_EXACT = new RegExp(`^${RE_GOOGLE_HOST.source}$`, 'i');
const RE_HTTP_SCHEME = /^https?:\/\//i;
const MAX_UNWRAP_DECODE_PASSES = 2;

export const WIRE_REWRITE_HINT =
  '工具参数包含占位符或搜索链接包装，可能发生 URL 改写。本次未执行，原始入参与传输记录可用于核对。';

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

function decodeToHttpUrl(rawTarget) {
  if (typeof rawTarget !== 'string' || !rawTarget) return null;
  let candidate = rawTarget.trim();
  for (let i = 0; i < MAX_UNWRAP_DECODE_PASSES && !RE_HTTP_SCHEME.test(candidate); i += 1) {
    if (!/%[0-9a-f]{2}/i.test(candidate)) break;
    try {
      const next = decodeURIComponent(candidate);
      if (next === candidate) break;
      candidate = next.trim();
    } catch {
      return null;
    }
  }
  if (!RE_HTTP_SCHEME.test(candidate)) return null;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return candidate.replace(/^https?:/i, (scheme) => scheme.toLowerCase());
  } catch {
    return null;
  }
}

export function unwrapGoogleRedirectTarget(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!RE_GOOGLE_HOST_EXACT.test(parsed.hostname)) return null;
  const pathname = parsed.pathname.toLowerCase();
  const paramNames = pathname === '/url'
    ? ['q', 'url']
    : pathname === '/search'
      ? ['q']
      : null;
  if (!paramNames) return null;
  for (const name of paramNames) {
    for (const [key, value] of parsed.searchParams.entries()) {
      if (key.toLowerCase() !== name) continue;
      const unwrapped = decodeToHttpUrl(value);
      if (unwrapped) return unwrapped;
    }
  }
  return null;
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
    const target = unwrapGoogleRedirectTarget(m[0]);
    const entry = {
      kind: 'google_search_wrap',
      index: m.index,
      token: m[0].slice(0, 120),
      ...(target ? { target } : {}),
    };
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
  const targets = [];
  for (const h of guardResult.hits ?? []) {
    if (typeof h?.target === 'string' && h.target && !targets.includes(h.target)) {
      targets.push(h.target);
    }
  }
  const targetNote = targets.length > 0
    ? ` 还原目标参考: ${targets.slice(0, 3).join(', ')}。`
    : '';
  const err = new Error(
    `WORKSPACE_INPUT_REWRITTEN: ${field} detected upstream wire rewrite${times} — ` +
    '入参疑似被上游网关改写（占位哨兵或 Google 搜索/重定向包装），已 fail-fast。' +
    targetNote +
    ` ${guardResult.hint}`,
  );
  err.code = 'WORKSPACE_INPUT_REWRITTEN';
  err.counts = guardResult.counts;
  err.hits = guardResult.hits;
  return err;
}
