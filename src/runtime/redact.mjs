import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LIMITS } from '../config.mjs';

const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[redacted]'],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g, '[redacted]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]'],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]'],
  [/\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{8,}/g, '[redacted]'],
  [/\bgithub_pat_[A-Za-z0-9_]{8,}/g, '[redacted]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{12,}/g, '[redacted]'],
  [/\bAIza[0-9A-Za-z_-]{16,}/g, '[redacted]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{8,}/g, '[redacted]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[redacted]'],
  [/\b(api[_-]?key|token|secret|password|passwd|pwd)\s*=\s*[^\s,;]+/gi, '$1=[redacted]'],
];

const IGNORED_ENV_KEYS = new Set([
  'PATH', 'HOME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'PWD', 'USER', 'LOGNAME', 'TZ', 'NODE_ENV',
]);

function parseEnvValue(val) {
  const s = val.trim();
  if (!s || s.startsWith('#')) return '';
  if (s[0] === '"' || s[0] === "'") {
    const quote = s[0];
    let end = -1;
    for (let i = 1; i < s.length; i++) {
      if (quote === '"' && s[i] === '\\') { i++; continue; }
      if (s[i] === quote) { end = i; break; }
    }
    if (end !== -1) {
      const rest = s.slice(end + 1).trim();
      if (!rest || rest.startsWith('#')) return s.slice(1, end);
    }
  }
  return s.replace(/\s+#.*$/, '').trim();
}

function parseEnvValuesFromText(content, minLength, out) {
  for (const rawLine of String(content ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const stripped = line.replace(/^export\s+/, '');
    const eqIdx = stripped.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = stripped.slice(0, eqIdx).trim();
    if (!key || IGNORED_ENV_KEYS.has(key.toUpperCase())) continue;
    const value = parseEnvValue(stripped.slice(eqIdx + 1));
    if (value.length < minLength) continue;
    if (value === 'true' || value === 'false') continue;
    out.add(value);
  }
}

function listEnvFilesInDir(dir) {
  if (!dir) return [];
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(d => d.isFile() && (d.name === '.env' || d.name.startsWith('.env.')))
      .map(d => join(dir, d.name));
  } catch {
    return [];
  }
}

export function collectEnvSecretValues(source = {}, options = {}) {
  const opts = Array.isArray(source) || typeof source === 'string'
    ? { files: Array.isArray(source) ? source : [source], ...options }
    : (source && typeof source === 'object' ? source : {});
  const minLength = Number.isInteger(opts.minLength) && opts.minLength > 0 ? opts.minLength : 8;
  const candidateFiles = new Set();

  if (opts.botDir) {
    for (const file of listEnvFilesInDir(opts.botDir)) candidateFiles.add(file);
    const providersDir = join(opts.botDir, 'providers');
    try {
      for (const d of readdirSync(providersDir, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        for (const file of listEnvFilesInDir(join(providersDir, d.name))) candidateFiles.add(file);
      }
    } catch { /* No providers directory. */ }
  }
  if (opts.dataDir) {
    for (const file of listEnvFilesInDir(opts.dataDir)) candidateFiles.add(file);
  }
  if (Array.isArray(opts.files)) {
    for (const entry of opts.files) {
      if (typeof entry !== 'string' || !entry.trim()) continue;
      const dirFiles = listEnvFilesInDir(entry);
      if (dirFiles.length) {
        for (const file of dirFiles) candidateFiles.add(file);
      } else {
        candidateFiles.add(entry);
      }
    }
  }

  const values = new Set();
  for (const file of candidateFiles) {
    try {
      parseEnvValuesFromText(readFileSync(file, 'utf8'), minLength, values);
    } catch { /* Missing or unreadable .env file is non-fatal. */ }
  }
  return [...values].sort((a, b) => b.length - a.length);
}

export function redactSecrets(text, extraValues = []) {
  let value = String(text ?? '');
  for (const [pattern, replacement] of SECRET_PATTERNS) value = value.replace(pattern, replacement);
  if (Array.isArray(extraValues)) {
    for (const secret of extraValues) {
      if (typeof secret === 'string' && secret.length >= 8) {
        value = value.replaceAll(secret, '[redacted]');
      }
    }
  }
  return value;
}

// One-line, bounded preview for job records and events: redact before folding
// and truncating so a cut never leaves a partial secret behind.
export function jobPreview(text, max = LIMITS.previewMaxChars, extraValues = []) {
  return redactSecrets(text, extraValues)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}
