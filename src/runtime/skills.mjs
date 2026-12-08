import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { LIMITS } from '../config.mjs';
import { isInside } from './paths.mjs';
import { renameSyncWithRetry } from './rename.mjs';
import {
  SKILLS_GITIGNORE,
  SKILLS_GUIDE_MD,
  TEMPLATE_FIXTURE_JSON,
  TEMPLATE_RUN_MJS,
  TEMPLATE_SKILL_MD,
} from './skill-templates.mjs';

const RESERVED_DIRS = new Set(['_draft', '_template']);

function writeIfMissing(filePath, content) {
  try {
    writeFileSync(filePath, content, { encoding: 'utf8', flag: 'wx' });
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }
}

export function resolveSkillUsageFile(skillsDir, jobsDir = '') {
  return jobsDir ? join(jobsDir, 'skill-usage.json') : join(skillsDir, '.skill-usage.json');
}

export function ensureSkillsWorkspace(skillsDir) {
  if (!skillsDir) return;
  mkdirSync(join(skillsDir, '_draft'), { recursive: true });
  mkdirSync(join(skillsDir, '_template', 'fixtures'), { recursive: true });
  writeIfMissing(join(skillsDir, 'SKILLS-GUIDE.md'), SKILLS_GUIDE_MD);
  writeIfMissing(join(skillsDir, '_template', 'SKILL.md'), TEMPLATE_SKILL_MD);
  writeIfMissing(join(skillsDir, '_template', 'run.mjs'), TEMPLATE_RUN_MJS);
  writeIfMissing(join(skillsDir, '_template', 'fixtures', 'sample.json'), TEMPLATE_FIXTURE_JSON);
  writeIfMissing(join(skillsDir, '.gitignore'), SKILLS_GITIGNORE);
  if (!existsSync(join(skillsDir, '.git'))) {
    try {
      spawnSync('git', ['init'], { cwd: skillsDir, stdio: 'ignore', timeout: 5000, windowsHide: true });
    } catch { /* Host may not have git installed. */ }
  }
}

function stripQuotes(v) {
  const s = v.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function parseValue(raw) {
  const s = raw.trim();
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map(part => stripQuotes(part)).filter(Boolean);
  }
  return stripQuotes(s);
}

export function parseSkillFrontmatter(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return null;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') { end = i; break; }
  }
  if (end < 0) return null;
  const data = {};
  for (let i = 1; i < end; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const sepIdx = line.indexOf(':');
    if (sepIdx <= 0) continue;
    const key = line.slice(0, sepIdx).trim();
    const val = line.slice(sepIdx + 1);
    if (key) data[key] = parseValue(val);
  }
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  const description = typeof data.description === 'string' ? data.description.trim() : '';
  if (!name || !description) return null;
  const toList = v => Array.isArray(v) ? v.map(String).filter(Boolean) : (typeof v === 'string' && v ? [v] : []);
  return {
    name,
    description,
    platforms: toList(data.platforms),
    requires: toList(data.requires),
    sideEffects: typeof data.sideEffects === 'string' ? data.sideEffects : '',
    entry: typeof data.entry === 'string' ? data.entry.trim() : '',
  };
}

function safeStat(p) {
  try { return statSync(p); } catch { return null; }
}

function statSig(st) {
  return st ? `${st.size}:${st.mtimeMs}:${st.ctimeMs}` : '';
}

function readUsageMap(usageFile) {
  try {
    const raw = JSON.parse(readFileSync(usageFile, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function writeUsageMap(usageFile, data) {
  mkdirSync(dirname(usageFile), { recursive: true });
  const tmp = `${usageFile}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  renameSyncWithRetry(tmp, usageFile);
}

function truncateChars(str, max) {
  const chars = Array.from(String(str ?? '').replace(/\s+/gu, ' ').trim());
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : chars.join('');
}

export function createSkillsIndex({
  skillsDir,
  maxItems = LIMITS.skillsIndexMax.default,
  maxBytes = LIMITS.skillsIndexBytes,
  staleMs = LIMITS.skillsStaleMs,
  usageFile = resolveSkillUsageFile(skillsDir),
  platform = process.platform,
}) {
  const fileCache = new Map();
  let usageCache = { sig: '', data: {} };
  let readCount = 0;

  function loadUsage() {
    const sig = statSig(safeStat(usageFile));
    if (sig !== usageCache.sig) {
      usageCache = { sig, data: sig ? readUsageMap(usageFile) : {} };
    }
    return usageCache.data;
  }

  function scanEntries() {
    if (!skillsDir) return [];
    if (!existsSync(skillsDir)) return [];
    let dirents;
    try { dirents = readdirSync(skillsDir, { withFileTypes: true }); } catch { return []; }
    const seen = new Set();
    const entries = [];
    for (const d of dirents) {
      if (!d.isDirectory()) continue;
      if (d.name.startsWith('.')) continue;
      if (RESERVED_DIRS.has(d.name)) continue;
      const dirPath = join(skillsDir, d.name);
      const mdPath = join(dirPath, 'SKILL.md');
      const mdStat = safeStat(mdPath);
      if (!mdStat) continue;
      if (!mdStat.isFile()) continue;
      seen.add(mdPath);
      const sig = statSig(mdStat);
      let cached = fileCache.get(mdPath);
      if (!cached ? true : cached.sig !== sig) {
        readCount += 1;
        let meta = null;
        try { meta = parseSkillFrontmatter(readFileSync(mdPath, 'utf8')); } catch { meta = null; }
        cached = { sig, meta };
        fileCache.set(mdPath, cached);
      }
      if (!cached.meta) continue;
      const dirStat = safeStat(dirPath);
      const freshAt = Math.max(mdStat.mtimeMs, dirStat ? dirStat.mtimeMs : 0);
      entries.push({ dirName: d.name, meta: cached.meta, freshAt });
    }
    for (const key of fileCache.keys()) {
      if (!seen.has(key)) fileCache.delete(key);
    }
    return entries;
  }

  function list({ executeAllowed = false, now = Date.now() } = {}) {
    const usage = loadUsage();
    const out = [];
    for (const item of scanEntries()) {
      const { meta, dirName, freshAt } = item;
      if (meta.platforms.length > 0 && !meta.platforms.includes(platform)) continue;
      const u = usage[dirName] ?? usage[meta.name];
      const count = Number.isInteger(u?.count) && u.count > 0 ? u.count : 0;
      const lastUsedAt = typeof u?.lastUsedAt === 'number' ? u.lastUsedAt : 0;
      const refTime = lastUsedAt > 0 ? lastUsedAt : freshAt;
      if (staleMs > 0 && executeAllowed && meta.entry && now - refTime > staleMs) continue;
      out.push({ dirName, meta, count, lastUsedAt, needsExecute: Boolean(meta.entry) && !executeAllowed });
    }
    out.sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      if (b.lastUsedAt !== a.lastUsedAt) return b.lastUsedAt - a.lastUsedAt;
      return a.meta.name.localeCompare(b.meta.name);
    });
    return out.slice(0, maxItems);
  }

  function render({ executeAllowed = false, now = Date.now() } = {}) {
    const items = list({ executeAllowed, now });
    const lines = [];
    let bytes = 0;
    for (const item of items) {
      const req = item.meta.requires.length ? ` [req:${item.meta.requires.join(',')}]` : '';
      const execTag = item.needsExecute ? ' [需执行权限]' : '';
      const desc = truncateChars(item.meta.description, 80);
      const line = `- ${item.dirName}: ${desc}${req}${execTag}`;
      const addBytes = Buffer.byteLength(lines.length ? '\n' + line : line, 'utf8');
      if (bytes + addBytes > maxBytes) break;
      lines.push(line);
      bytes += addBytes;
    }
    return { text: lines.join('\n'), count: lines.length, totalMatched: items.length };
  }

  return { list, render, getReadCount: () => readCount };
}

function realDir(dir) {
  try { return realpathSync(dir); } catch { return resolve(dir); }
}

function matchSkillName(skillsRoots, baseDir, token) {
  if (typeof token !== 'string') return null;
  const t = token.trim();
  if (!t) return null;
  if (t.startsWith('-')) return null;
  if (!t.includes('/') && !t.includes('\\') && !t.includes('.')) return null;
  const resolved = isAbsolute(t) ? resolve(t) : resolve(baseDir, t);
  const candidates = [resolved];
  try { candidates.push(realpathSync(resolved)); } catch { /* Path may not exist yet. */ }
  for (const root of skillsRoots) {
    for (const cand of candidates) {
      if (!isInside(root, cand)) continue;
      const st = safeStat(cand);
      if (!st) continue;
      if (!st.isFile()) continue;
      const rel = relative(root, cand);
      if (!rel) continue;
      const parts = rel.split(sep).flatMap(p => p.split('/'));
      const seg = parts[0];
      if (!seg) continue;
      if (seg.startsWith('.')) continue;
      if (RESERVED_DIRS.has(seg)) continue;
      if (parts[1] === 'SKILL.md') continue;
      if (parts[1] === 'fixtures') continue;
      if (existsSync(join(root, seg, 'SKILL.md'))) return seg;
    }
  }
  return null;
}

export function recordSkillUsageFromRun({
  skillsDir,
  usageFile,
  script,
  command,
  args,
  cwd,
  now = Date.now(),
}) {
  try {
    if (!skillsDir) return [];
    if (!existsSync(skillsDir)) return [];
    const targetFile = usageFile ? usageFile : resolveSkillUsageFile(skillsDir);
    const resolvedRoot = resolve(skillsDir);
    const realRoot = realDir(skillsDir);
    const skillsRoots = resolvedRoot === realRoot ? [resolvedRoot] : [resolvedRoot, realRoot];
    const baseDir = cwd ? resolve(cwd) : resolvedRoot;
    const tokens = [];
    if (typeof command === 'string') tokens.push(command);
    if (Array.isArray(args)) {
      for (const a of args) if (typeof a === 'string') tokens.push(a);
    }
    if (typeof script === 'string') {
      for (const seg of script.split(String.fromCharCode(124))) {
        for (const part of seg.split(/[\s"'`;,&<>()]+/)) {
          if (part) tokens.push(part);
          if (tokens.length >= 64) break;
        }
        if (tokens.length >= 64) break;
      }
    }
    const matched = new Set();
    for (const tok of tokens.slice(0, 64)) {
      const name = matchSkillName(skillsRoots, baseDir, tok);
      if (name) matched.add(name);
    }
    if (matched.size === 0) return [];
    const map = readUsageMap(targetFile);
    for (const key of Object.keys(map)) {
      if (!existsSync(join(resolvedRoot, key, 'SKILL.md'))) delete map[key];
    }
    for (const name of matched) {
      const prev = map[name];
      const prevCount = Number.isInteger(prev?.count) && prev.count > 0 ? prev.count : 0;
      map[name] = { count: prevCount + 1, lastUsedAt: now };
    }
    writeUsageMap(targetFile, map);
    return [...matched];
  } catch {
    return [];
  }
}

export function formatSkillsPrompt({ skillsDir, indexResult }) {
  const guidePath = join(skillsDir, 'SKILLS-GUIDE.md');
  const head = [
    `本地沉淀技能已开启（目录 \`${skillsDir}\`，手册 \`${guidePath}\`）：`,
    '- 仅在用户认可后先落 `_draft/<name>/`（参考 `_template/`），跑过 `--check`/`--selftest` 并二次真实复用后再转正并 `git commit`；出错才修，回归即 `git revert`。',
    '- `run.mjs` 限纯 Node 24 内置模块且禁连其他 World 端口或 `dataDir`；禁写隐私与凭据。',
  ];
  if (indexResult && indexResult.text) {
    head.push('可用技能索引：', indexResult.text);
  } else {
    head.push('当前尚无已转正的可用技能。');
  }
  return head.join('\n');
}
