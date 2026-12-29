import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { MANDATORY_PROTECTED_IDS } from './rules-store.mjs';

const SELF_PACKAGE_NAME = 'cortico-world-dynamic-operator';
const MAX_PARENT_ASCENT = 4;

function safeRealpath(target) {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isSafeRelPath(rel) {
  if (typeof rel !== 'string' || !rel.trim()) return false;
  if (rel.includes('\\') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return false;
  return !rel.split('/').some((seg) => seg === '..');
}

function resolveInsidePkg(pkgDir, relPath) {
  if (!isSafeRelPath(relPath)) return null;
  const root = resolve(pkgDir);
  const target = resolve(root, relPath);
  if (target !== root && !target.startsWith(root + sep)) return null;
  return existsSync(target) ? target : null;
}

function pickExportEntry(exportsField) {
  if (typeof exportsField === 'string') return exportsField;
  if (exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
    return pickExportEntry(exportsField['.'] ?? exportsField.import ?? exportsField.default ?? null);
  }
  return null;
}

export function resolveWorldEntryPath(pkgDir, pkg) {
  const rawRel = pickExportEntry(pkg?.exports) ?? pkg?.module ?? pkg?.main ?? 'index.js';
  const cleanRel = typeof rawRel === 'string' && rawRel.trim() ? rawRel.trim() : 'index.js';
  return resolve(pkgDir, cleanRel);
}

function inferWorldIdFromDescribe(describeObj) {
  if (!describeObj || typeof describeObj !== 'object') return '';
  const prompts = Array.isArray(describeObj.prompts) ? describeObj.prompts : [];
  for (const p of prompts) {
    if (typeof p?.key === 'string') {
      const m = /^worlds\.([a-z0-9][a-z0-9-]*)\./i.exec(p.key.trim());
      if (m) return m[1];
    }
  }
  return '';
}

function inferWorldIdFromEntrySource(entryPath) {
  if (!entryPath || !existsSync(entryPath)) return '';
  try {
    const st = statSync(entryPath);
    if (!st.isFile() || st.size > 131_072) return '';
    const src = readFileSync(entryPath, 'utf8');
    const constMatch = /export\s+const\s+ID\s*=\s*['"]([a-z0-9][a-z0-9-]*)['"]/i.exec(src);
    if (constMatch) return constMatch[1];
    const defMatch = /\bid\s*:\s*['"]([a-z0-9][a-z0-9-]*)['"]/i.exec(src);
    if (defMatch) return defMatch[1];
  } catch {
    // ignore unreadable entry
  }
  return '';
}

function inferWorldIdFromPackageName(pkgName) {
  if (typeof pkgName !== 'string' || !pkgName.trim()) return '';
  const unscoped = pkgName.includes('/') ? pkgName.split('/').pop() : pkgName;
  return unscoped.replace(/^cortico-world-/, '').trim();
}

export function findExtensionsDirs(ctx = {}, env = process.env) {
  const candidates = [];
  const explicit = ctx?.extensionsDir || env?.CORTICO_EXTENSIONS_DIR || '';
  if (typeof explicit === 'string' && explicit.trim()) {
    candidates.push(resolve(explicit.trim()));
  }

  const seeds = [ctx?.botDir, ctx?.repoRoot, ctx?.dataDir].filter((v) => typeof v === 'string' && v.trim());
  for (const seed of seeds) {
    let current = resolve(seed.trim());
    for (let depth = 0; depth <= MAX_PARENT_ASCENT; depth += 1) {
      if (basename(current) === 'extensions') {
        candidates.push(current);
      } else {
        candidates.push(join(current, 'extensions'));
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  const seen = new Set();
  const valid = [];
  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    const hasManifestOrModules = existsSync(join(dir, 'package.json')) || existsSync(join(dir, 'node_modules'));
    if (!hasManifestOrModules) continue;
    const key = safeRealpath(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    valid.push(dir);
  }
  return valid;
}

function collectPackageLocations(extDir) {
  const found = new Map();
  const addCandidate = (name, pkgDir, spec = '') => {
    if (!pkgDir || !existsSync(join(pkgDir, 'package.json'))) return;
    const key = name || safeRealpath(pkgDir);
    if (!found.has(key)) {
      found.set(key, { declaredName: name, pkgDir, spec });
    }
  };

  const extPkg = readJsonSafe(join(extDir, 'package.json'));
  const deps = {
    ...(extPkg?.optionalDependencies && typeof extPkg.optionalDependencies === 'object' ? extPkg.optionalDependencies : {}),
    ...(extPkg?.dependencies && typeof extPkg.dependencies === 'object' ? extPkg.dependencies : {}),
  };

  for (const [depName, rawSpec] of Object.entries(deps)) {
    const spec = typeof rawSpec === 'string' ? rawSpec.trim() : '';
    const nmCandidate = join(extDir, 'node_modules', ...depName.split('/'));
    if (existsSync(join(nmCandidate, 'package.json'))) {
      addCandidate(depName, nmCandidate, spec);
      continue;
    }
    if (spec.startsWith('link:') || spec.startsWith('file:')) {
      const targetRaw = spec.slice(5).trim();
      if (targetRaw) {
        const linkedDir = isAbsolute(targetRaw) ? resolve(targetRaw) : resolve(extDir, targetRaw);
        addCandidate(depName, linkedDir, spec);
      }
    }
  }

  const nmDir = join(extDir, 'node_modules');
  if (existsSync(nmDir)) {
    let entries = [];
    try {
      entries = readdirSync(nmDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const dirent of entries) {
      if (dirent.name.startsWith('.')) continue;
      const full = join(nmDir, dirent.name);
      if (dirent.name.startsWith('@')) {
        let scopedEntries = [];
        try {
          scopedEntries = readdirSync(full, { withFileTypes: true });
        } catch {
          scopedEntries = [];
        }
        for (const sub of scopedEntries) {
          if (sub.name.startsWith('.')) continue;
          addCandidate(`${dirent.name}/${sub.name}`, join(full, sub.name), '');
        }
      } else {
        addCandidate(dirent.name, full, '');
      }
    }
  }

  return [...found.values()];
}

function readReverseWorldOwners(extDir) {
  const owners = readJsonSafe(join(extDir, 'world-owners.json'));
  const byPackage = new Map();
  if (owners && typeof owners === 'object') {
    for (const [worldId, pkgName] of Object.entries(owners)) {
      if (typeof worldId === 'string' && typeof pkgName === 'string' && worldId.trim() && pkgName.trim()) {
        byPackage.set(pkgName.trim(), worldId.trim());
      }
    }
  }
  return byPackage;
}

/**
 * Scans installed Cortico World packages under host extensions/ directories
 * without mutating any host files or executing arbitrary third-party modules.
 */
export function discoverInstalledWorlds({
  ctx = {},
  language = 'zh',
  protectedIds = MANDATORY_PROTECTED_IDS,
  pooledWorlds = [],
  defaultTtlMs = 120_000,
  hasExperienceCard = () => false,
} = {}) {
  const zh = language === 'zh' || language === 'zh-Hant';
  const protectedSet = new Set(protectedIds);
  const pooledMap = new Map((pooledWorlds ?? []).map((w) => [w.id, w]));
  const extDirs = findExtensionsDirs(ctx);
  const discoveredById = new Map();

  for (const extDir of extDirs) {
    const ownerByPkg = readReverseWorldOwners(extDir);
    const locations = collectPackageLocations(extDir);

    for (const loc of locations) {
      const realDir = safeRealpath(loc.pkgDir);
      const pkg = readJsonSafe(join(realDir, 'package.json'));
      if (!pkg || typeof pkg !== 'object') continue;
      const cortico = pkg.cortico;
      if (!cortico || typeof cortico !== 'object' || cortico.kind !== 'world') continue;

      const packageName = typeof pkg.name === 'string' && pkg.name.trim()
        ? pkg.name.trim()
        : loc.declaredName;
      if (packageName === SELF_PACKAGE_NAME) continue;

      const describeRel = typeof cortico.describe === 'string' ? cortico.describe : 'describe.json';
      const describeFile = resolveInsidePkg(realDir, describeRel);
      const describeObj = readJsonSafe(describeFile);
      const entryPath = resolveWorldEntryPath(realDir, pkg);

      const worldId = (
        (packageName && ownerByPkg.get(packageName))
        || (typeof cortico.id === 'string' && cortico.id.trim())
        || inferWorldIdFromDescribe(describeObj)
        || inferWorldIdFromEntrySource(entryPath)
        || inferWorldIdFromPackageName(packageName)
      ).trim();

      if (!worldId || MANDATORY_PROTECTED_IDS.includes(worldId)) continue;
      if (discoveredById.has(worldId)) continue;

      const locales = cortico.locales && typeof cortico.locales === 'object' ? cortico.locales : {};
      const preferredLocale = zh ? (locales.zh ?? locales.en) : (locales.en ?? locales.zh);
      const fallbackLocale = zh ? locales.en : locales.zh;

      const label = (
        (typeof preferredLocale?.displayName === 'string' && preferredLocale.displayName.trim())
        || (typeof cortico.displayName === 'string' && cortico.displayName.trim())
        || (typeof fallbackLocale?.displayName === 'string' && fallbackLocale.displayName.trim())
        || packageName
        || worldId
      );

      const summary = (
        (typeof preferredLocale?.description === 'string' && preferredLocale.description.trim())
        || (typeof fallbackLocale?.description === 'string' && fallbackLocale.description.trim())
        || (typeof pkg.description === 'string' && pkg.description.trim())
        || ''
      );

      const rawTools = Array.isArray(describeObj?.tools) ? describeObj.tools : [];
      const tools = rawTools
        .filter((t) => t && typeof t.name === 'string' && t.name.trim())
        .map((t) => {
          const tSum = typeof t.summary === 'string'
            ? t.summary
            : (t.summary && typeof t.summary === 'object'
              ? (zh ? (t.summary.zh ?? t.summary.en ?? '') : (t.summary.en ?? t.summary.zh ?? ''))
              : '');
          return {
            name: t.name.trim(),
            summary: tSum || (typeof t.description === 'string' ? t.description : ''),
          };
        });
      const toolNames = tools.map((t) => t.name);

      const rootEnvPrompt = resolveInsidePkg(realDir, 'ENV_PROMPT.md');
      const srcEnvPrompt = resolveInsidePkg(realDir, 'src/ENV_PROMPT.md');
      const promptFromDescribe = Array.isArray(describeObj?.prompts)
        && describeObj.prompts.some((p) => p && p.role === 'envPrompt');
      const envPromptPath = rootEnvPrompt || srcEnvPrompt || '';
      const hasEnvPrompt = Boolean(envPromptPath || promptFromDescribe);

      const pooled = pooledMap.get(worldId) ?? null;
      let policy = 'unmanaged';
      if (protectedSet.has(worldId)) {
        policy = 'system';
      } else if (pooled) {
        policy = pooled.enabled !== false ? 'dynamic' : 'disabled';
      }

      const ttlOverrideMs = pooled?.ttlMs ?? null;
      const effectiveTtlMs = policy === 'system' ? null : (ttlOverrideMs ?? defaultTtlMs);

      discoveredById.set(worldId, {
        id: worldId,
        packageName,
        version: typeof pkg.version === 'string' ? pkg.version : '',
        api: typeof cortico.api === 'number' ? cortico.api : null,
        label: pooled?.label || label,
        discoveredLabel: label,
        summary: pooled?.summary || summary,
        discoveredSummary: summary,
        packageDir: realDir,
        modulePath: pooled?.modulePath || entryPath,
        entryExists: existsSync(pooled?.modulePath || entryPath),
        spec: loc.spec || '',
        toolCount: toolNames.length,
        toolNames: pooled?.toolNames?.length ? pooled.toolNames : toolNames,
        tools,
        hasEnvPrompt,
        envPromptPath: pooled?.envPromptPath || envPromptPath,
        hasExperienceCard: Boolean(pooled?.experienceCardPath || hasExperienceCard(worldId)),
        policy,
        enabled: policy === 'dynamic',
        ttlMs: effectiveTtlMs,
        ttlOverrideMs,
      });
    }
  }

  return [...discoveredById.values()].sort((a, b) => a.id.localeCompare(b.id));
}
