import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DynamicWorldError, ERR } from './errors.mjs';

export const RULES_SCHEMA_VERSION = 1;
export const DEFAULT_RULES_FILENAME = 'dynamic-operator-rules.json';
export const MANDATORY_PROTECTED_IDS = Object.freeze(['world-operator', 'dynamic-operator']);

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function isInsidePkgRoot(targetPath) {
  if (!targetPath) return false;
  const resolved = resolve(targetPath);
  return resolved === PKG_ROOT || resolved.startsWith(`${PKG_ROOT}/`) || resolved.startsWith(`${PKG_ROOT}\\`);
}

export function normalizeOptionalTtlMs(value, fieldName = 'ttlMs') {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, `"${fieldName}" must be a positive integer (ms) or null; got ${value}`);
  }
  return num;
}

export function normalizePositiveTtlMs(value, fieldName = 'defaultTtlMs') {
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, `"${fieldName}" must be a positive integer (ms); got ${value}`);
  }
  return num;
}

export function normalizeProtectedIds(ids, extraMandatory = []) {
  const out = new Set([...MANDATORY_PROTECTED_IDS, ...extraMandatory.filter(Boolean)]);
  if (Array.isArray(ids)) {
    for (const raw of ids) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (trimmed) out.add(trimmed);
    }
  }
  return [...out];
}

export function normalizeWorldRuleEntry(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, 'World rule entry must be an object');
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, 'World rule entry requires a non-empty "id"');
  }
  if (MANDATORY_PROTECTED_IDS.includes(id)) {
    throw new DynamicWorldError(ERR.PROTECTED_WORLD, `World "${id}" is the operator bridge itself and cannot enter the dynamic pool`);
  }
  const modulePath = typeof raw.modulePath === 'string' ? raw.modulePath.trim() : '';
  if (!modulePath) {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, `World rule "${id}" requires a non-empty "modulePath"`);
  }
  const transport = raw.transport === undefined || raw.transport === '' ? 'ipc' : raw.transport;
  if (transport !== 'ipc' && transport !== 'stdio') {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, `World rule "${id}" transport must be "ipc" or "stdio"; got ${transport}`);
  }
  const ttlMs = normalizeOptionalTtlMs(raw.ttlMs, `worlds[${id}].ttlMs`);
  const toolNames = Array.isArray(raw.toolNames)
    ? [...new Set(raw.toolNames.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim()))]
    : [];

  return {
    id,
    label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : id,
    summary: typeof raw.summary === 'string' ? raw.summary.trim() : '',
    modulePath,
    packageName: typeof raw.packageName === 'string' ? raw.packageName.trim() : '',
    enabled: raw.enabled !== false,
    ttlMs,
    transport,
    toolNames,
    experienceCardPath: typeof raw.experienceCardPath === 'string' ? raw.experienceCardPath.trim() : '',
    envPromptPath: typeof raw.envPromptPath === 'string' ? raw.envPromptPath.trim() : '',
  };
}

export function normalizeRulesDocument(raw = {}, fallback = {}) {
  const fallbackTtl = fallback.defaultTtlMs ?? 120_000;
  const defaultTtlMs = raw?.defaultTtlMs !== undefined && raw?.defaultTtlMs !== null && raw?.defaultTtlMs !== ''
    ? normalizePositiveTtlMs(raw.defaultTtlMs, 'defaultTtlMs')
    : normalizePositiveTtlMs(fallbackTtl, 'defaultTtlMs');

  const protectedIds = normalizeProtectedIds(
    Array.isArray(raw?.protectedIds) ? raw.protectedIds : fallback.protectedIds,
    fallback.mandatoryProtectedIds ?? [],
  );

  const byId = new Map();
  if (Array.isArray(raw?.worlds)) {
    for (const item of raw.worlds) {
      const normalized = normalizeWorldRuleEntry(item);
      byId.set(normalized.id, normalized);
    }
  }

  return {
    schemaVersion: RULES_SCHEMA_VERSION,
    updatedAt: typeof raw?.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : new Date().toISOString(),
    defaultTtlMs,
    protectedIds,
    worlds: [...byId.values()],
  };
}

export function resolveRulesFilePath(ctx = {}, settings = {}) {
  const baseDir = ctx?.dataDir || ctx?.botDir || ctx?.repoRoot || process.cwd();
  if (typeof settings?.rulesPath === 'string' && settings.rulesPath.trim()) {
    const explicit = isAbsolute(settings.rulesPath.trim())
      ? resolve(settings.rulesPath.trim())
      : resolve(baseDir, settings.rulesPath.trim());
    return isInsidePkgRoot(explicit) ? null : explicit;
  }
  if (typeof ctx?.dataDir === 'string' && ctx.dataDir.trim()) {
    const dataDirResolved = resolve(ctx.dataDir.trim());
    if (!isInsidePkgRoot(dataDirResolved)) {
      return resolve(dataDirResolved, DEFAULT_RULES_FILENAME);
    }
    return null;
  }
  if (typeof settings?.registryPath === 'string' && settings.registryPath.trim()) {
    const regResolved = isAbsolute(settings.registryPath.trim())
      ? resolve(settings.registryPath.trim())
      : resolve(baseDir, settings.registryPath.trim());
    const candidate = resolve(dirname(regResolved), DEFAULT_RULES_FILENAME);
    if (!isInsidePkgRoot(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function readFileStamp(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

export function writeJsonAtomic(filePath, payload) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, filePath);
  } catch (error) {
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore cleanup error */ }
    throw error;
  }
}

export class RulesStore {
  #filePath;
  #fallback;
  #doc;
  #lastStamp = null;
  #hasLoadedFromDisk = false;
  #hasInMemoryMutation = false;

  constructor({ filePath = null, fallback = {} } = {}) {
    this.#filePath = filePath ? resolve(filePath) : null;
    this.#fallback = {
      defaultTtlMs: fallback.defaultTtlMs ?? 120_000,
      protectedIds: [...(fallback.protectedIds ?? MANDATORY_PROTECTED_IDS)],
      mandatoryProtectedIds: [...(fallback.mandatoryProtectedIds ?? MANDATORY_PROTECTED_IDS)],
    };
    this.#doc = normalizeRulesDocument({}, this.#fallback);
    if (this.#filePath && existsSync(this.#filePath)) {
      this.reloadFromDisk({ force: true });
    }
  }

  get filePath() {
    return this.#filePath;
  }

  get persisted() {
    return Boolean(this.#filePath && existsSync(this.#filePath));
  }

  get active() {
    return this.#hasLoadedFromDisk || this.#hasInMemoryMutation;
  }

  getDocument() {
    return structuredClone(this.#doc);
  }

  hasDiskChanges() {
    if (!this.#filePath) return false;
    const currentStamp = readFileStamp(this.#filePath);
    return currentStamp !== this.#lastStamp;
  }

  reloadFromDisk({ force = false } = {}) {
    if (!this.#filePath) {
      return { changed: false, doc: this.getDocument() };
    }
    const currentStamp = readFileStamp(this.#filePath);
    if (!force && currentStamp === this.#lastStamp) {
      return { changed: false, doc: this.getDocument() };
    }
    if (currentStamp === null) {
      const hadDisk = this.#hasLoadedFromDisk;
      this.#lastStamp = null;
      this.#hasLoadedFromDisk = false;
      if (hadDisk && !this.#hasInMemoryMutation) {
        this.#doc = normalizeRulesDocument({}, this.#fallback);
        return { changed: true, doc: this.getDocument() };
      }
      return { changed: false, doc: this.getDocument() };
    }

    let parsed;
    try {
      parsed = JSON.parse(readFileSync(this.#filePath, 'utf8'));
    } catch (error) {
      throw new DynamicWorldError(
        ERR.INVALID_CONFIG,
        `Invalid JSON in rules file "${this.#filePath}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    this.#doc = normalizeRulesDocument(parsed, this.#fallback);
    this.#lastStamp = readFileStamp(this.#filePath);
    this.#hasLoadedFromDisk = true;
    return { changed: true, doc: this.getDocument() };
  }

  save(nextRaw) {
    const normalized = normalizeRulesDocument(
      {
        ...nextRaw,
        updatedAt: new Date().toISOString(),
      },
      this.#fallback,
    );
    this.#doc = normalized;
    this.#hasInMemoryMutation = true;
    if (this.#filePath) {
      writeJsonAtomic(this.#filePath, normalized);
      this.#lastStamp = readFileStamp(this.#filePath);
      this.#hasLoadedFromDisk = true;
    }
    return this.getDocument();
  }

  update(mutator) {
    const draft = this.getDocument();
    const updated = mutator(draft) ?? draft;
    return this.save(updated);
  }
}
