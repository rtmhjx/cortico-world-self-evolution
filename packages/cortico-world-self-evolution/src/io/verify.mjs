import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rmdir, stat, unlink } from 'node:fs/promises';
import * as nodeModule from 'node:module';
import { basename, dirname, extname, join } from 'node:path';
import { findPython, privateMode, windows } from './platform.mjs';

const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 3000;
const MAX_ERR_CHARS = 180;
const MAX_CONCURRENCY = 4;
const PY_CHECK = 'import ast,sys; ast.parse(open(sys.argv[1], encoding="utf-8").read(), sys.argv[1])';
const PY_XML_CHECK = 'import sys, xml.etree.ElementTree as ET; ET.parse(sys.argv[1])';
const PY_TOML_CHECK = 'import sys, tomllib; tomllib.load(open(sys.argv[1], "rb"))';
const PY_YAML_CHECK = 'import sys, yaml\nwith open(sys.argv[1], encoding="utf-8") as f:\n list(yaml.safe_load_all(f))';
const NODE_ESM_ERR = /Cannot use import statement outside a module|Unexpected token 'export'|await is only valid in async functions|Failed to load the ES module:/;
const PY_CHECKS = { '.py': PY_CHECK, '.xml': PY_XML_CHECK, '.toml': PY_TOML_CHECK, '.yaml': PY_YAML_CHECK, '.yml': PY_YAML_CHECK };
const CHECKERS = {
  '.json': 'json', '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.js': 'node', '.mjs': 'node', '.cjs': 'node', '.sh': 'bash',
  ...Object.fromEntries(Object.keys(PY_CHECKS).map(ext => [ext, 'python3'])),
};
const skipped = (checker, reason) => ({ status: 'skipped', checker, reason });
const ok = checker => ({ status: 'ok', checker });
const failed = (checker, diagnostic) => diagnostic
  ? { status: 'error', checker, diagnostic }
  : skipped(checker, 'checker-failed');

let activeSlots = 0;
const waitQueue = [];

function acquireSlot(signal) {
  if (signal?.aborted) return Promise.resolve(false);
  if (activeSlots < MAX_CONCURRENCY) { activeSlots++; return Promise.resolve(true); }
  return new Promise(resolve => {
    const wake = () => { signal?.removeEventListener('abort', abort); activeSlots++; resolve(true); };
    const abort = () => { const i = waitQueue.indexOf(wake); if (i >= 0) waitQueue.splice(i, 1); resolve(false); };
    signal?.addEventListener('abort', abort, { once: true });
    waitQueue.push(wake);
  });
}

function releaseSlot() {
  activeSlots = Math.max(0, activeSlots - 1);
  if (waitQueue.length > 0 && activeSlots < MAX_CONCURRENCY) waitQueue.shift()();
}

const compact = msg => {
  const s = String(msg ?? '').replace(/\s+/g, ' ').trim();
  return !s ? null : (s.length <= MAX_ERR_CHARS ? s : `${s.slice(0, MAX_ERR_CHARS - 3)}...`);
};

function offsetToLineCol(text, offset) {
  const end = Math.max(0, Math.min(text.length, offset));
  let line = 1, col = 1;
  for (let i = 0; i < end; i++) if (text.charCodeAt(i) === 10) { line++; col = 1; } else col++;
  return { line, col };
}

function formatJsonError(err, text) {
  const raw = String(err?.message ?? 'Invalid JSON');
  const lc = raw.match(/\s*(?:in JSON )?at position \d+ \(line (\d+) column (\d+)\)/i);
  if (lc) return compact(`L${lc[1]}:${lc[2]} ${raw.slice(0, lc.index) || raw}`);
  const posM = raw.match(/\s*(?:in JSON )?at position (\d+)/i);
  if (posM) {
    const { line, col } = offsetToLineCol(text, Number(posM[1]));
    return compact(`L${line}:${col} ${raw.slice(0, posM.index) || raw}`);
  }
  if (/Unexpected end of JSON input/i.test(raw)) {
    const { line, col } = offsetToLineCol(text, text.length);
    return compact(`L${line}:${col} Unexpected end of JSON input`);
  }
  const snipM = raw.match(/^(Unexpected token '([^']+)'|[^,]+),\s*(?:\.\.\.)?"([\s\S]*)"(?:\.\.\.)?\s+is not valid JSON$/);
  const sIdx = snipM?.[3] ? text.indexOf(snipM[3]) : -1;
  if (sIdx >= 0) {
    const guess = raw.includes(', ..."') ? Math.max(0, Math.floor(snipM[3].length / 2) - 2) : 0;
    const rawIdx = snipM[2] ? snipM[3].indexOf(snipM[2], guess) : 0;
    const { line, col } = offsetToLineCol(text, sIdx + (rawIdx >= 0 ? rawIdx : Math.max(0, snipM[3].indexOf(snipM[2]))));
    return compact(`L${line}:${col} ${snipM[1]}`);
  }
  return compact(raw);
}

function formatNodeError(stderr) {
  const errM = stderr.match(/^(?:SyntaxError|ReferenceError|TypeError|EvalError|RangeError)(?:\s*\[[^\]]+\])?:\s*(.+)$/m);
  if (!errM) return null;
  const msg = errM[1].trim();
  const caretM = stderr.match(/^(.+?):(\d+)\r?\n[^\n]*\r?\n([ \t]*\^)/m);
  if (caretM) return compact(`L${caretM[2]}:${caretM[3].indexOf('^') + 1} ${msg}`);
  const lineM = stderr.match(/^(?!Node\.js\s)(.+?):(\d+)\r?$/m);
  return compact(lineM ? `L${lineM[2]}:1 ${msg}` : msg);
}

function formatPyError(stderr, text) {
  const last = [...stderr.matchAll(/^\s*File "[^"]+", line (\d+)/gm)].at(-1);
  if (!last) return null;
  const tail = stderr.slice(last.index + last[0].length);
  const errM = tail.match(/^((?:Syntax|Indentation|Tab)Error):\s*(.+)$/m);
  if (!errM) return null;
  const line = Number(last[1]);
  const caretM = tail.match(/^([ \t]*)\^+/m);
  const lead = (typeof text === 'string' ? (text.split(/\r?\n/)[line - 1] ?? '') : '').match(/^[ \t]*/)[0].length;
  const col = caretM ? lead + Math.max(0, caretM[1].length - 4) + 1 : 1;
  return compact(`L${line}:${col} ${errM[1] === 'SyntaxError' ? errM[2] : `${errM[1]}:${errM[2]}`}`);
}

function formatStructuredPyError(stderr) {
  const lines = String(stderr ?? '').trim().split(/\r?\n/).filter(Boolean);
  const last = lines.at(-1) ?? '';
  const xmlLc = last.match(/ParseError:\s*(.+?):\s*line\s+(\d+),\s*column\s+(\d+)/i);
  if (xmlLc) return compact(`L${xmlLc[2]}:${Number(xmlLc[3]) + 1} ${xmlLc[1]}`);
  const tomlLc = last.match(/TOMLDecodeError:\s*(.+?)\s*\(at line (\d+),\s*column (\d+)\)/i);
  if (tomlLc) return compact(`L${tomlLc[2]}:${tomlLc[3]} ${tomlLc[1]}`);
  const yamlLine = stderr.match(/line (\d+), column (\d+)/i);
  const yamlMsg = last.replace(/^[A-Za-z0-9_.]+Error:\s*/, '');
  if (yamlLine) return compact(`L${yamlLine[1]}:${yamlLine[2]} ${yamlMsg || last}`);
  return compact(yamlMsg || last);
}

function execCheck(cmd, args, { stdin, signal, timeoutMs = TIMEOUT_MS } = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = execFile(cmd, args, { timeout: timeoutMs, killSignal: 'SIGKILL', signal, maxBuffer: 256 * 1024, windowsHide: true },
        (err, _out, stderr) => {
          if (!err) return resolve({ ok: true });
          if (signal?.aborted || err.code === 'ABORT_ERR') return resolve({ reason: 'aborted' });
          if (err.killed || err.signal) return resolve({ reason: err.killed ? 'timeout' : 'interrupted' });
          if (typeof err.code === 'string') return resolve({ reason: err.syscall?.startsWith('spawn') ? 'checker-unavailable' : 'checker-failed' });
          resolve({ stderr: String(stderr || err.message || '') });
        });
    } catch { return resolve({ reason: 'checker-unavailable' }); }
    if (stdin !== undefined && child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(stdin); }
  });
}

export function formatShellError(stderr, targetPath) {
  const m = stderr.match(/: line (\d+):\s*(.+)/);
  const fallback = stderr.replaceAll(`${targetPath}:`, '').replaceAll(targetPath, basename(targetPath));
  return compact(m ? `L${m[1]}:1 ${m[2]}` : fallback);
}

/** Only an executed check can return ok. Skips carry a reason, errors a compact diagnostic. */
export async function checkSyntaxDetailed(targetPath, text, signal, { bins = {}, timeoutMs = TIMEOUT_MS } = {}) {
  if (typeof targetPath !== 'string' || !targetPath) return skipped(null, 'invalid-path');
  const ext = extname(targetPath).toLowerCase();
  const checker = CHECKERS[ext];
  if (!checker) return skipped(null, 'unsupported-extension');
  if (signal?.aborted) return skipped(checker, 'aborted');
  let src = text;
  if (typeof src !== 'string') {
    const st = await stat(targetPath).catch(() => null);
    if (!st?.isFile()) return skipped(checker, 'unreadable');
    if (st.size > MAX_BYTES) return skipped(checker, 'too-large');
    src = await readFile(targetPath, 'utf8').catch(() => null);
    if (src === null) return skipped(checker, 'unreadable');
    if (signal?.aborted) return skipped(checker, 'aborted');
  }
  if (Buffer.byteLength(src, 'utf8') > MAX_BYTES) return skipped(checker, 'too-large');
  if (checker === 'json') {
    try { JSON.parse(src); return ok(checker); } catch (err) { return failed(checker, formatJsonError(err, src)); }
  }
  if (checker === 'typescript') {
    if (typeof nodeModule.stripTypeScriptTypes !== 'function') return skipped(checker, 'checker-unavailable');
    try {
      nodeModule.stripTypeScriptTypes(src, { mode: 'transform', sourceUrl: basename(targetPath) });
      return ok(checker);
    } catch (err) {
      return failed(checker, formatNodeError(String(err?.stack ?? '')) ?? compact(err?.message ?? 'Invalid TypeScript syntax'));
    }
  }
  if (!(await acquireSlot(signal))) return skipped(checker, 'aborted');
  try {
    const python = checker === 'python3' && !bins.python3 ? await findPython() : null;
    if (checker === 'python3' && !bins.python3 && !python) return skipped(checker, 'checker-unavailable');
    const bin = bins[checker] ?? python?.bin ?? (checker === 'node' ? process.execPath : checker);
    if (checker === 'bash' && windows && !bins.bash) {
      const probe = await execCheck(bin, ['--version'], { signal, timeoutMs });
      if (!probe.ok) return skipped(checker, probe.reason ?? 'checker-unavailable');
    }
    const args = checker === 'python3' ? [...(python?.args ?? []), '-c', PY_CHECKS[ext], targetPath]
      : [checker === 'bash' ? '-n' : '--check', targetPath];
    let res = await execCheck(bin, args, { signal, timeoutMs });
    if (ext === '.js' && res.stderr && NODE_ESM_ERR.test(res.stderr)) {
      res = await execCheck(bin, ['--input-type=module', '--check'], { stdin: src, signal, timeoutMs });
    }
    if (res.reason) return skipped(checker, res.reason);
    if (res.ok) return ok(checker);
    if (checker === 'python3') {
      if (/^(?:ModuleNotFoundError|ImportError):/m.test(res.stderr)) return skipped(checker, 'checker-unavailable');
      return failed(checker, ext === '.py' ? formatPyError(res.stderr, src) : formatStructuredPyError(res.stderr));
    }
    return failed(checker, checker === 'bash' ? formatShellError(res.stderr, targetPath) : formatNodeError(res.stderr));
  } finally { releaseSlot(); }
}

export async function checkSyntax(targetPath, text, signal, opts = {}) {
  return (await checkSyntaxDetailed(targetPath, text, signal, opts)).diagnostic ?? null;
}

async function cleanupEmptyDirs(dir, stopAt) {
  if (!stopAt) return;
  let cur = dir;
  while (cur) {
    try { await rmdir(cur); } catch { break; }
    if (cur === stopAt) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

/** Check candidate text in a same-directory temp file before replacement. */
export async function precheckSyntaxDetailed(targetPath, text, signal, opts) {
  if (typeof targetPath !== 'string' || !targetPath) return skipped(null, 'invalid-path');
  const ext = extname(targetPath).toLowerCase();
  const checker = CHECKERS[ext];
  if (!checker) return skipped(null, 'unsupported-extension');
  if (typeof text !== 'string') return skipped(checker, 'invalid-text');
  if (signal?.aborted) return skipped(checker, 'aborted');
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) return skipped(checker, 'too-large');
  const dir = dirname(targetPath);
  const firstCreated = await mkdir(dir, { recursive: true });
  const tempPath = join(dir, `.wse-check-${randomUUID().slice(0, 8)}${ext}`);
  let cleanDirs = true;
  try {
    const h = await open(tempPath, 'wx', privateMode);
    try { await h.writeFile(text, 'utf8'); } finally { await h.close(); }
    const result = await checkSyntaxDetailed(tempPath, text, signal, opts);
    if (result.status === 'error') {
      const diagnostic = result.diagnostic.replaceAll(tempPath, targetPath).replaceAll(basename(tempPath), basename(targetPath));
      return { ...result, diagnostic };
    }
    cleanDirs = result.status !== 'ok';
    return result;
  } finally {
    await unlink(tempPath).catch(() => {});
    if (cleanDirs && firstCreated) await cleanupEmptyDirs(dir, firstCreated);
  }
}

export async function precheckSyntax(targetPath, text, signal, opts = {}) {
  return (await precheckSyntaxDetailed(targetPath, text, signal, opts)).diagnostic ?? null;
}

export const STAT_ESCAPED_PCT_HINT_STD = "hint: GNU stat -c / find -printf '\\%a' 会输出字面反斜杠（如 \\755 或 \\%M）并导致 install: invalid mode 等失败（上游网关常误插 \\）；保留权限优先改用 cp -p，或使用无反斜杠 stat -c '%a' / find -printf '%M'";
export const STAT_ESCAPED_PCT_HINT_SLIM = "hint: code=E_STAT_ESCAPED_PCT (stat -c / find -printf '\\%...' outputs literal \\; prefer cp -p or unescaped '%a' / '%M')";

const SHELL_GUARD_SKIP_EXTS = new Set(['.md', '.markdown', '.txt', '.rst', '.log', '.csv', '.tsv', '.jsonl']);
const SHELL_GUARD_SHELL_EXT_RE = /\.(?:sh|bash|zsh)$/i;
const SHELL_GUARD_PS_EXT_RE = /\.ps1$/i;
const SHELL_GUARD_DOC_HEREDOC_START_RE = /\b(?:cat|tee)\b[^\n;|&]*>?\s*[^\s;|&]*\.(?:md|markdown|txt|rst)\b[^\n]*<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?|\b(?:cat|tee)\b[^\n;|&]*<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?[^\n;|&]*>\s*[^\s;|&]*\.(?:md|markdown|txt|rst)\b/i;
const SHELL_GUARD_NON_SHELL_HEREDOC_START_RE = /\b(?:python3?|node|ruby|perl)\b[^\n;|&]*<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?|\b(?:cat|tee)\b[^\n;|&]*(?:>\s*[^\s;|&]*\.(?:py|js|mjs|cjs|ts|mts|cts|json|yaml|yml|toml)\b[^\n]*<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?|<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?[^\n;|&]*>\s*[^\s;|&]*\.(?:py|js|mjs|cjs|ts|mts|cts|json|yaml|yml|toml)\b)/i;
const SHELL_GUARD_PS_HEREDOC_START_RE = /\b(?:cat|tee)\b[^\n;|&]*(?:>\s*[^\s;|&]*\.ps1\b[^\n]*<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?|<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?[^\n;|&]*>\s*[^\s;|&]*\.ps1\b)/i;
const SHELL_GUARD_PS_CMD_INVOKE_RE = /\b(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b/gi;
const SHELL_GUARD_NON_EXEC_PREFIX_RE = /^(?:echo|printf|grep|rg)\b/;
const FIND_SEG_START_RE = /(?:^\s*|[;&|(`]\s*|\$\(\s*|(?:^|\s)(?:then|do|else|elif|!)\s+)(?:(?:sudo|env|command|time|xargs)\s+)*(?:\/usr\/bin\/)?find(?=\s)/g;
const FIND_EXEC_FLAG_RE = /(?:^|\s)-(?:exec(?:dir)?|ok(?:dir)?)(?=\s)/g;
const FIND_EXEC_END_RE = /(?:^|\s)(?:\\;|';'|";"|\{\}\s+\+)(?=$|[\s;|&)])/g;
const STAT_ESCAPED_PCT_RE = /(?:^|[;&|(`]\s*|\$\(\s*|(?:^|\s)(?:then|do|else|elif|if|!)\s+)(?:(?:sudo|env|command|xargs)\s+)*(?:\/usr\/bin\/)?stat\s+(?:-(?:L|f|t)\s+|--(?:dereference|file-system|terse)\s+)*(?:-c\s*|--format(?:=|\s+)|--printf(?:=|\s+))(['"]?)([^'"\n;|&]*)\1/g;

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'case', 'throw', 'typeof', 'void', 'delete', 'in', 'instanceof', 'of', 'new', 'yield', 'await', 'else', 'do',
]);

function scanJsRegexLiteralEnd(src, slashIdx) {
  const next = src[slashIdx + 1];
  if (!next || next === '/' || next === '*' || next === '\n' || next === '\r') return -1;
  let p = slashIdx - 1;
  while (p >= 0 && (src[p] === ' ' || src[p] === '\t')) p -= 1;
  if (p >= 0 && src[p] !== '\n' && src[p] !== '\r') {
    const prev = src[p];
    if (/[A-Za-z0-9_$]/.test(prev)) {
      let wStart = p;
      while (wStart > 0 && /[A-Za-z0-9_$]/.test(src[wStart - 1])) wStart -= 1;
      const word = src.slice(wStart, p + 1);
      if (!REGEX_PRECEDING_KEYWORDS.has(word)) return -1;
    } else if (!'=([{,;:!&|?+-*%^~<>'.includes(prev)) {
      return -1;
    }
  }
  let k = slashIdx + 1;
  let inClass = false;
  while (k < src.length) {
    const c = src[k];
    if (c === '\n' || c === '\r') return -1;
    if (c === '\\') {
      if (k + 1 >= src.length || src[k + 1] === '\n' || src[k + 1] === '\r') return -1;
      k += 2;
      continue;
    }
    if (c === '[') { inClass = true; k += 1; continue; }
    if (c === ']' && inClass) { inClass = false; k += 1; continue; }
    if (c === '/' && !inClass) {
      k += 1;
      while (k < src.length && /[a-z]/i.test(src[k])) k += 1;
      return k;
    }
    k += 1;
  }
  return -1;
}

function maskQuotedAndComments(src, { shellContext = false, nonShellHeredocLines = null } = {}) {
  let out = '';
  let i = 0;
  let lineStart = true;
  let lineIdx = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\n' || ch === '\r') {
      if (ch === '\n') lineIdx += 1;
      out += ch; i += 1; lineStart = true; continue;
    }
    if (lineStart && (ch === ' ' || ch === '\t')) { out += ch; i += 1; continue; }
    if (lineStart && (ch === '#' || (ch === '/' && src[i + 1] === '/') || (ch === '*' && (src[i + 1] === ' ' || src[i + 1] === '/')))) {
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') { out += ' '; i += 1; }
      continue;
    }
    lineStart = false;
    if (ch === '/' && src[i + 1] === '/') {
      const prev = i > 0 ? src[i - 1] : '';
      if (prev !== ':' && prev !== '\\') {
        while (i < src.length && src[i] !== '\n' && src[i] !== '\r') { out += ' '; i += 1; }
        continue;
      }
    }
    const inNonShell = !shellContext || Boolean(nonShellHeredocLines?.has(lineIdx));
    if (ch === '/' && src[i + 1] === '*' && inNonShell) {
      out += '  '; i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/') && (!shellContext || nonShellHeredocLines?.has(lineIdx))) {
        if (src[i] === '\n') lineIdx += 1;
        out += src[i] === '\n' || src[i] === '\r' ? src[i] : ' ';
        i += 1;
      }
      if (i + 1 < src.length && src[i] === '*' && src[i + 1] === '/') { out += '  '; i += 2; }
      continue;
    }
    if (ch === '/' && inNonShell) {
      const regexEnd = scanJsRegexLiteralEnd(src, i);
      if (regexEnd > i) {
        out += ' '.repeat(regexEnd - i);
        i = regexEnd;
        continue;
      }
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      const isTriple = inNonShell && q !== '`' && src[i + 1] === q && src[i + 2] === q;
      if (isTriple) {
        out += '   '; i += 3;
        while (i < src.length) {
          const c = src[i];
          if (c === '\\' && i + 1 < src.length) {
            if (src[i + 1] === '\n') lineIdx += 1;
            out += src[i + 1] === '\n' || src[i + 1] === '\r' ? ' ' + src[i + 1] : '  ';
            i += 2; continue;
          }
          if (c === q && src[i + 1] === q && src[i + 2] === q) { out += '   '; i += 3; break; }
          if (c === '\n') lineIdx += 1;
          out += c === '\n' || c === '\r' ? c : ' ';
          i += 1;
        }
        continue;
      }
      out += ' '; i += 1;
      while (i < src.length) {
        const c = src[i];
        if (c === '\\' && i + 1 < src.length && (q !== "'" || inNonShell)) {
          if (src[i + 1] === '\n') lineIdx += 1;
          out += '  '; i += 2; continue;
        }
        if (c === '\\' && i + 1 < src.length && q === "'" && src[i + 1] === "'") { out += '  '; i += 2; continue; }
        if (c === q) { out += ' '; i += 1; break; }
        if (c === '\n') lineIdx += 1;
        out += c === '\n' || c === '\r' ? c : ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '\\' && src[i + 1] === '[') { out += '  '; i += 2; continue; }
    out += ch;
    i += 1;
  }
  return out;
}

function blankDocHeredocs(src, startPattern = SHELL_GUARD_DOC_HEREDOC_START_RE) {
  const lines = src.split('\n');
  let delim = null;
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (delim !== null) {
      if (line.replace(/\r$/, '').trim() === delim) delim = null;
      else { lines[i] = ' '.repeat(line.length); changed = true; }
      continue;
    }
    const m = startPattern.exec(line);
    if (m) delim = m[1] || m[2];
  }
  return changed ? lines.join('\n') : src;
}

function markHeredocLines(src, startPattern) {
  const lines = src.split('\n');
  const marked = new Set();
  let delim = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (delim !== null) {
      if (line.replace(/\r$/, '').trim() === delim) delim = null;
      else marked.add(i);
      continue;
    }
    const m = startPattern.exec(line);
    if (m) delim = m[1] || m[2] || m[3];
  }
  return marked;
}

function stripInlineShellComment(maskedLine) {
  for (let k = 0; k < maskedLine.length; k++) {
    if (maskedLine[k] !== '#') continue;
    const prev = k === 0 ? '' : maskedLine[k - 1];
    if (k === 0 || prev === ' ' || prev === '\t' || prev === ';' || prev === '|' || prev === '&' || prev === '(') {
      return maskedLine.slice(0, k);
    }
  }
  return maskedLine;
}

function isOddEscaped(str, idx) {
  let bs = 0;
  for (let p = idx - 1; p >= 0 && str[p] === '\\'; p--) bs++;
  return (bs & 1) === 1;
}

function findSegmentEnd(scanLine, start) {
  let parenDepth = 0;
  for (let k = start; k < scanLine.length; k++) {
    const ch = scanLine[k];
    if (isOddEscaped(scanLine, k)) continue;
    if (ch === '(') { parenDepth++; continue; }
    if (ch === ')') {
      if (parenDepth > 0) { parenDepth--; continue; }
      return k;
    }
    if (parenDepth === 0) {
      if (ch === ';' || ch === '|') return k;
      if (ch === '&' && scanLine[k + 1] === '&') return k;
    }
  }
  return scanLine.length;
}

function collectFindExecSpans(scanLine, origLine, segStart, segEnd) {
  const slice = scanLine.slice(segStart, segEnd);
  const flagRe = new RegExp(FIND_EXEC_FLAG_RE.source, 'g');
  const spans = [];
  let m;
  while ((m = flagRe.exec(slice)) !== null) {
    const flagAbs = segStart + m.index + (m[0].startsWith('-') ? 0 : 1);
    if (spans.length && flagAbs < spans[spans.length - 1][1]) continue;
    const afterFlag = flagAbs + m[0].trimStart().length;
    const origTail = origLine.slice(afterFlag, segEnd);
    const endRe = new RegExp(FIND_EXEC_END_RE.source, 'g');
    const em = endRe.exec(origTail);
    const endAbs = em ? afterFlag + em.index + em[0].length : segEnd;
    spans.push([flagAbs, endAbs]);
    flagRe.lastIndex = Math.max(flagRe.lastIndex, endAbs - segStart);
  }
  return spans;
}

function applySpanReplacements(line, replacements) {
  let out = line;
  for (const [start, end, rep] of [...replacements].sort((a, b) => b[0] - a[0])) {
    out = `${out.slice(0, start)}${rep}${out.slice(end)}`;
  }
  return out;
}

function isPsWrapperLine(origActive) {
  const re = new RegExp(SHELL_GUARD_PS_CMD_INVOKE_RE.source, SHELL_GUARD_PS_CMD_INVOKE_RE.flags);
  let m;
  while ((m = re.exec(origActive)) !== null) {
    const segBefore = origActive.slice(0, m.index).split(/[;&|]/).pop().trimStart();
    if (!SHELL_GUARD_NON_EXEC_PREFIX_RE.test(segBefore)) return true;
  }
  return false;
}

function pipeCommandLines(src) {
  const lines = src.split('\n');
  let word = '', tabs = false;
  for (let i = 0; i < lines.length; ++i) {
    const line = lines[i];
    if (word) {
      if ((tabs ? line.replace(/^\t+/, '') : line) === word) word = '';
      lines[i] = '';
      continue;
    }
    const at = line.indexOf('<<');
    if (at < 0) continue;
    const head = line.slice(0, at);
    const m = /^<<(-?)[ \t]*(["']?)([A-Za-z_][A-Za-z0-9_]*)\2[ \t]*$/.exec(line.slice(at));
    if (!m || !/^[ \t]*(?:cat|tee|python3?|node|ruby|perl)(?=[ \t>]|$)/.test(head)
        || /[`#\\<;&|]/.test(head) || /\$\(/.test(head)) return [];
    word = m[3];
    tabs = Boolean(m[1]);
    lines[i] = '';
  }
  if (word) return [];
  const masked = maskQuotedAndComments(lines.join('\n'), { shellContext: true }).split('\n');
  return masked.length === lines.length ? masked : [];
}

/**
 * Detect typeset LaTeX pipe markup (`\vert{}` / `\vert{}\vert{}`) in shell operator positions
 * (subshell/group pipelines to tee, diff/grep/general fallbacks, group fallbacks, and single pipes),
 * skipping quotes, comments, heredocs, and PowerShell wrapper lines.
 */
export function pipeWarnings(src) {
  if (typeof src !== 'string' || !src.includes('\\vert{}')) return [];
  const orig = src.split('\n');
  const lines = pipeCommandLines(src);
  const hits = [];
  let open = 0;
  for (let i = 0; i < lines.length; ++i) {
    const bound = i === 0 || !orig[i - 1].endsWith('\\');
    const closes = bound && open > 0 && /^[ \t]*}(?:[ \t;|&]|$)/.test(lines[i]);
    if (closes) --open;
    if (bound && /^[ \t]*\{[ \t]*(?:#.*)?\r?$/.test(lines[i])) ++open;
    if (!lines[i].includes('\\vert{}')) continue;
    const line = stripInlineShellComment(lines[i]);
    if (!line.includes('\\vert{}') || isPsWrapperLine(line)) continue;
    const subshell = bound && /^[ \t]*\([^()\r\n]{1,8192}\)[ \t]+2>&1[ \t]+(\\vert\{\})[ \t]+tee(?=[ \t]|\r?$)/.exec(line);
    const pipeline = subshell || /^[ \t]*}[ \t]+2>&1[ \t]+(\\vert\{\})[ \t]+tee(?=[ \t]|$)/.exec(line);
    const direct = closes && /^[ \t]*}[ \t]+(\\vert\{\})[ \t]+tee(?=[ \t]|$)/.exec(line);
    const fallback = /(?:^|[ \t])(?:2>&1[ \t]+)?(\\vert\{\}\\vert\{\})[ \t]+true[ \t\r]*$/.exec(line);
    const diff = bound && /^[ \t]*(?:\/(?:usr\/)?bin\/)?(?:diff|grep[ \t]+-[EFiwxs]*q[EFiwxs]*)[ \t]/.test(line)
      && !/[;|&<>]/.test(line) && /[ \t](\\vert\{\}\\vert\{\})[ \t]+true[ \t\r]*$/.exec(line);
    const group = /[ \t](\\vert\{\}\\vert\{\})[ \t]+\([ \t]*(?:echo|printf|cat|head|tail|exit|return|false|true|:)(?=[ \t;)|&]|$)/.exec(line);
    const singlePipe = /[ \t]+(\\vert\{\})[ \t]+([A-Za-z_./(][A-Za-z0-9_./-]*)/.exec(line);
    const validFallback = fallback && (/\S/.test(line.slice(0, fallback.index)) || /2>&1/.test(fallback[0])) && fallback;
    const validGroup = group && /\S/.test(line.slice(0, group.index)) && group;
    const validSinglePipe = singlePipe && /\S/.test(line.slice(0, singlePipe.index)) && singlePipe;
    const op = pipeline || direct || diff || validFallback || validGroup || validSinglePipe;
    if (!op) continue;
    const col = op.index + op[0].indexOf(op[1]) + 1;
    if (!orig[i].startsWith(op[1], col - 1)) continue;
    const advice = pipeline || direct
      ? 'For a pipeline to tee use ASCII |.'
      : (op === validSinglePipe ? 'For a pipeline use ASCII |.' : 'For a fallback use ASCII ||.');
    const snippet = op === diff
      ? op[1] + ' true'
      : op === validGroup
        ? op[1] + ' ('
        : op === validSinglePipe
          ? op[1] + ' ' + op[2]
          : (direct ? '} ' : (pipeline || (op === validFallback && /2>&1/.test(op[0])) ? '2>&1 ' : '')) + op[1] + (pipeline || direct ? ' tee' : ' true');
    hits.push({
      code: 'E_SH_PIPE_MARKUP', line: i + 1, col,
      snippet,
      hint: 'hint: code=E_SH_PIPE_MARKUP No command started. Check typeset pipes. ' + advice + ' Quote literal text.',
      slimHint: 'hint: code=E_SH_PIPE_MARKUP ' + advice + ' Quote literal text.',
    });
  }
  return hits;
}

/**
 * Zero-overhead shell precheck guard for GNU `stat -c` / `--format` / `--printf` and
 * `find -printf` quoted escaped-percent bugs (`E_STAT_ESCAPED_PCT`), plus typeset pipe
 * markup (`E_SH_PIPE_MARKUP`) when `checkPipes` is enabled.
 */
export function detectShellGluing(text, { targetPath = '', isInlineShell = true, checkPipes = false } = {}) {
  const src = typeof text === 'string' ? text : '';
  const inspectPipes = isInlineShell && checkPipes && !targetPath && src.includes('\\vert{}');
  if (!isInlineShell || !src || (!inspectPipes && !src.includes('\\%'))) {
    return { hit: false, hits: [] };
  }
  const isPsFile = Boolean(targetPath && SHELL_GUARD_PS_EXT_RE.test(targetPath));
  if (targetPath) {
    const ext = extname(targetPath).toLowerCase();
    if (SHELL_GUARD_SKIP_EXTS.has(ext) || (!SHELL_GUARD_SHELL_EXT_RE.test(targetPath) && !isPsFile)) {
      return { hit: false, hits: [] };
    }
  }
  const effectiveSrc = blankDocHeredocs(src);
  const nonShellHeredocLines = markHeredocLines(effectiveSrc, SHELL_GUARD_NON_SHELL_HEREDOC_START_RE);
  const psHeredocLines = markHeredocLines(effectiveSrc, SHELL_GUARD_PS_HEREDOC_START_RE);
  const masked = maskQuotedAndComments(effectiveSrc, { shellContext: true, nonShellHeredocLines });
  const origLines = src.split('\n');
  const maskedLines = masked.split('\n');
  const hits = inspectPipes ? pipeWarnings(src) : [];
  let inFindCont = false;

  for (let i = 0; i < maskedLines.length; i++) {
    if (nonShellHeredocLines.has(i)) { inFindCont = false; continue; }
    const origLine = origLines[i] ?? '';
    const scanLine = stripInlineShellComment(maskedLines[i] ?? '');
    if (!scanLine.trim()) { inFindCont = false; continue; }
    const origActive = origLine.slice(0, scanLine.length);
    const inPsBody = isPsFile || psHeredocLines.has(i);
    if (inPsBody) inFindCont = false;
    const wasInFindCont = inFindCont;

    // Track multiline `find ... \` continuations for `-printf` on continuation lines.
    if (!inPsBody && (inFindCont || (scanLine.trimEnd().endsWith('\\') && scanLine.includes('find')))) {
      const spans = [];
      if (inFindCont) spans.push([0, findSegmentEnd(scanLine, 0)]);
      const findRe = new RegExp(FIND_SEG_START_RE.source, FIND_SEG_START_RE.flags);
      let fm;
      while ((fm = findRe.exec(scanLine)) !== null) {
        const start = fm.index + fm[0].length - 4;
        if (spans.length && start < spans[spans.length - 1][1]) continue;
        spans.push([start, findSegmentEnd(scanLine, fm.index + fm[0].length)]);
      }
      let nextCont = false;
      for (const [, segEnd] of spans) {
        if (segEnd === scanLine.length && scanLine.trimEnd().endsWith('\\')) nextCont = true;
      }
      inFindCont = nextCont;
    } else if (!inPsBody) {
      inFindCont = false;
    }

    // GNU `stat -c '\%a'` / `--format='\%a'` and `find -printf '\%M'` escaped-percent guard
    // (leaves `date` / `strftime` / shell `printf` / `-exec` payloads untouched).
    if (!inPsBody && origActive.includes('\\%')) {
      const statReps = [];
      let unsafeMode = false;
      const statRe = new RegExp(STAT_ESCAPED_PCT_RE.source, STAT_ESCAPED_PCT_RE.flags);
      let sm;
      while ((sm = statRe.exec(origActive)) !== null) {
        if (!/\bstat\b/.test(scanLine.slice(sm.index, sm.index + sm[0].length)) && !/^\$\(/.test(sm[0])) continue;
        const fmt = sm[2];
        if (!/(?<!\\)\\%[-+#0 .0-9]*[A-Za-z]/.test(fmt)) continue;
        // Unquoted \% becomes % in Bash. Quoted \% passes literal \ to GNU stat.
        if (sm[1]) unsafeMode = true;
        const fmtStart = sm.index + sm[0].length - sm[1].length - fmt.length;
        statReps.push([fmtStart, fmtStart + fmt.length, fmt.replace(/(?<!\\)\\%([-+#0 .0-9]*[A-Za-z])/g, '%$1')]);
      }
      if (scanLine.includes('-printf')) {
        const findSpans = [];
        if (wasInFindCont) findSpans.push([0, findSegmentEnd(scanLine, 0)]);
        const findSegRe = new RegExp(FIND_SEG_START_RE.source, FIND_SEG_START_RE.flags);
        let fm;
        while ((fm = findSegRe.exec(scanLine)) !== null) {
          const start = fm.index + fm[0].length - 4;
          if (findSpans.length && start < findSpans[findSpans.length - 1][1]) continue;
          findSpans.push([start, findSegmentEnd(scanLine, fm.index + fm[0].length)]);
        }
        for (const [segStart, segEnd] of findSpans) {
          const execSpans = collectFindExecSpans(scanLine, origLine, segStart, segEnd);
          const segScan = scanLine.slice(segStart, segEnd);
          const printfFlagRe = /(?:^|\s)-printf(?=\s)/g;
          let pm;
          while ((pm = printfFlagRe.exec(segScan)) !== null) {
            const flagAbs = segStart + pm.index + (pm[0].startsWith('-printf') ? 0 : 1);
            if (execSpans.some(([es, ee]) => flagAbs >= es && flagAbs < ee)) continue;
            const fmtMatch = /^-printf\s+(['"])([^'"\n;|&]*)\1/.exec(origActive.slice(flagAbs));
            if (!fmtMatch) continue;
            const fmt = fmtMatch[2];
            if (!/(?<!\\)\\%[-+#0 .0-9]*[A-Za-z]/.test(fmt)) continue;
            unsafeMode = true;
            const fmtStart = flagAbs + fmtMatch[0].length - fmtMatch[1].length - fmt.length;
            statReps.push([fmtStart, fmtStart + fmt.length, fmt.replace(/(?<!\\)\\%([-+#0 .0-9]*[A-Za-z])/g, '%$1')]);
          }
        }
      }
      if (statReps.length > 0) {
        const col = Math.min(...statReps.map(r => r[0])) + 1;
        hits.push({
          code: 'E_STAT_ESCAPED_PCT', blocking: unsafeMode, line: i + 1, col,
          snippet: origLine.trim().slice(0, 140),
          fix: applySpanReplacements(origLine, statReps).trim().slice(0, 160),
          hint: STAT_ESCAPED_PCT_HINT_STD, slimHint: STAT_ESCAPED_PCT_HINT_SLIM,
        });
      }
    }
  }

  return { hit: hits.length > 0, hits };
}

export function formatShellGluingSummary(hits, maxLines = 3) {
  const shown = hits.slice(0, maxLines).flatMap(h => {
    const out = [`L${h.line}:${h.col}: ${h.snippet}`];
    if (h.fix && h.fix !== h.snippet) out.push(`fix: ${h.fix}`);
    return out;
  });
  if (hits.length > maxLines) shown.push(`... (+${hits.length - maxLines} more)`);
  return shown.join('\n');
}
