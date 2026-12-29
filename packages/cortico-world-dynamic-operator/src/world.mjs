import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DynamicWorldError, ERR } from './errors.mjs';
import {
  estimateTokens,
  loadExperienceCardFile,
  loadExperienceCardsFromDir,
  normalizeExperienceCard,
  renderPromptTemplate,
  truncateText,
} from './experience-cards.mjs';
import {
  DEFAULT_PROTECTED_WORLDS,
  DEFAULT_RESERVED_TOOL_NAMES,
  DynamicWorldManager,
} from './manager.mjs';
import { discoverInstalledWorlds } from './discovery.mjs';
import {
  MANDATORY_PROTECTED_IDS,
  RulesStore,
  normalizeOptionalTtlMs,
  normalizePositiveTtlMs,
  normalizeProtectedIds,
  normalizeWorldRuleEntry,
  readFileStamp,
  resolveRulesFilePath,
} from './rules-store.mjs';
import { createSubprocessWorldFactory } from './subprocess-host.mjs';
export const ID = 'world-operator';
export const LABEL = 'Self Evolution · Experience Pack';

const ENV_PROMPT_PATH = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));
const BUNDLED_EXPERIENCE_CARDS_DIR = fileURLToPath(new URL('../experience-cards', import.meta.url));
const ENV_PROMPT_TEMPLATE = readFileSync(ENV_PROMPT_PATH, 'utf8');
export const MAX_ENV_PROMPT_TOKENS = 260;

export const TOOL_SPECS = Object.freeze([
  {
    name: 'world_operator',
    description: 'On-demand dynamic World operator bridge: discover (catalog), mount, call, one-shot exec, unmount, or inspect status without mutating top-level tools.',
    tags: ['read', 'act'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['catalog', 'mount', 'call', 'exec', 'unmount', 'status'],
          description: 'Operation to run.',
        },
        id: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'Target World ID.',
        },
        tool: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'Sub-tool name.',
        },
        args: {
          type: 'object',
          description: 'Sub-tool arguments.',
        },
        ttlMs: {
          type: 'integer',
          minimum: 1,
          description: 'Idle TTL override (ms).',
        },
        force: {
          type: 'boolean',
          description: 'Force abort on unmount.',
        },
        config: {
          type: 'object',
          description: 'Per-mount config overrides.',
        },
      },
    },
  },
]);

export const TOOL_SUMMARIES = Object.freeze({
  world_operator: {
    zh: '按需发现、挂载、调用、单次闭环执行与卸载可选动态 World 算子。',
    en: 'Discover, mount, call, one-shot exec, and unmount optional dynamic World operators on demand.',
  },
});

export function defaults() {
  return {
    enabled: false,
    defaultTtlMs: 120_000,
    startTimeoutMs: 10_000,
    stopTimeoutMs: 4_000,
    drainTimeoutMs: 2_000,
    stopGraceMs: 1_500,
    maxReceiptChars: 2_400,
    maxToolOutputChars: 12_000,
    maxCatalogTokens: 110,
    transport: 'ipc',
    protectedIds: [...DEFAULT_PROTECTED_WORLDS],
    reservedToolNames: [...DEFAULT_RESERVED_TOOL_NAMES],
    registryPath: '',
    rulesPath: '',
    experienceCardsDir: '',
    registry: [],
  };
}

function assertPositiveInt(value, fieldName) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, `Config "${fieldName}" must be a positive integer; got ${value}`);
  }
}

function assertStringArray(value, fieldName) {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || !v.trim())) {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, `Config "${fieldName}" must be an array of non-empty strings`);
  }
}

export function resolveSettings(ctx = {}) {
  const base = defaults();
  const cfg = ctx?.cfg && typeof ctx.cfg === 'object' && !Array.isArray(ctx.cfg)
    ? ctx.cfg
    : (ctx && !('cfg' in ctx) && !('botDir' in ctx) && !('dataDir' in ctx) ? ctx : {});
  const raw = { ...base, ...cfg };

  assertPositiveInt(Number(raw.defaultTtlMs), 'defaultTtlMs');
  assertPositiveInt(Number(raw.startTimeoutMs), 'startTimeoutMs');
  assertPositiveInt(Number(raw.stopTimeoutMs), 'stopTimeoutMs');
  assertPositiveInt(Number(raw.drainTimeoutMs), 'drainTimeoutMs');
  assertPositiveInt(Number(raw.stopGraceMs), 'stopGraceMs');
  assertPositiveInt(Number(raw.maxReceiptChars), 'maxReceiptChars');
  assertPositiveInt(Number(raw.maxToolOutputChars), 'maxToolOutputChars');
  assertPositiveInt(Number(raw.maxCatalogTokens), 'maxCatalogTokens');

  if (raw.transport !== 'ipc' && raw.transport !== 'stdio') {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, `Config "transport" must be "ipc" or "stdio"; got ${raw.transport}`);
  }
  assertStringArray(raw.protectedIds, 'protectedIds');
  assertStringArray(raw.reservedToolNames, 'reservedToolNames');

  if (!Array.isArray(raw.registry)) {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, 'Config "registry" must be an array');
  }
  for (const item of raw.registry) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id.trim()) {
      throw new DynamicWorldError(ERR.INVALID_CONFIG, 'Every registry entry requires a non-empty string id');
    }
    if (typeof item.create !== 'function' && (!item.modulePath || typeof item.modulePath !== 'string')) {
      throw new DynamicWorldError(ERR.INVALID_CONFIG, `Registry entry "${item.id}" requires either create() or modulePath`);
    }
    if (item.ttlMs !== undefined && item.ttlMs !== null) {
      assertPositiveInt(Number(item.ttlMs), `registry[${item.id}].ttlMs`);
    }
  }

  const protectedIds = [...new Set([ID, 'dynamic-operator', ...raw.protectedIds.map((s) => s.trim())])];
  const reservedToolNames = [...new Set([...DEFAULT_RESERVED_TOOL_NAMES, ...raw.reservedToolNames.map((s) => s.trim())])];

  return {
    enabled: raw.enabled !== false,
    defaultTtlMs: Number(raw.defaultTtlMs),
    startTimeoutMs: Number(raw.startTimeoutMs),
    stopTimeoutMs: Number(raw.stopTimeoutMs),
    drainTimeoutMs: Number(raw.drainTimeoutMs),
    stopGraceMs: Number(raw.stopGraceMs),
    maxReceiptChars: Number(raw.maxReceiptChars),
    maxToolOutputChars: Number(raw.maxToolOutputChars),
    maxCatalogTokens: Number(raw.maxCatalogTokens),
    transport: raw.transport,
    protectedIds,
    reservedToolNames,
    registryPath: typeof raw.registryPath === 'string' ? raw.registryPath.trim() : '',
    rulesPath: typeof raw.rulesPath === 'string' ? raw.rulesPath.trim() : '',
    experienceCardsDir: typeof raw.experienceCardsDir === 'string' ? raw.experienceCardsDir.trim() : '',
    registry: [...raw.registry],
  };
}

function resolveFromBase(baseDir, targetPath) {
  if (!targetPath) return '';
  return isAbsolute(targetPath) ? targetPath : resolve(baseDir, targetPath);
}

function loadRegistryFile(registryPath) {
  const resolved = resolve(registryPath);
  if (!existsSync(resolved)) {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, `Registry file not found: "${resolved}"`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(resolved, 'utf8'));
  } catch (error) {
    throw new DynamicWorldError(
      ERR.INVALID_CONFIG,
      `Invalid JSON in registry file "${resolved}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const list = Array.isArray(parsed) ? parsed : parsed?.worlds;
  if (!Array.isArray(list)) {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, `Registry file "${resolved}" must be an array or { worlds: [] }`);
  }
  return { baseDir: dirname(resolved), entries: list };
}

function buildWorldUiConfigGroups(zh) {
  return [
    {
      id: `world:${ID}`,
      owner: `world:${ID}`,
      schema: {
        type: 'object',
        title: zh ? '动态算子生命周期与平权预算' : 'Dynamic Operator Lifecycle & Parity Budget',
        description: zh
          ? '配置按需挂载世界默认 TTL、子进程回收宽限期与三段式回执字符上限。'
          : 'Configure default idle TTL, subprocess stop grace window, and 3-part mount receipt limits.',
        properties: {
          [`worlds.${ID}.defaultTtlMs`]: {
            type: 'integer',
            minimum: 1,
            title: zh ? '默认空闲 TTL（毫秒）' : 'Default Idle TTL (ms)',
            description: zh ? '未指定 ttlMs 时的默认自动回收窗口。' : 'Default idle reclamation window in milliseconds.',
          },
          [`worlds.${ID}.startTimeoutMs`]: {
            type: 'integer',
            minimum: 1,
            title: zh ? '挂载启动超时（毫秒）' : 'Start Timeout (ms)',
            description: zh ? '外部 World start() 的最大等待时长。' : 'Maximum wait for mounted World start().',
          },
          [`worlds.${ID}.stopTimeoutMs`]: {
            type: 'integer',
            minimum: 1,
            title: zh ? '卸载停止超时（毫秒）' : 'Stop Timeout (ms)',
            description: zh ? '卸载时等待 stop() 的最大时长。' : 'Maximum wait for stop() during unmount.',
          },
          [`worlds.${ID}.maxReceiptChars`]: {
            type: 'integer',
            minimum: 120,
            title: zh ? '挂载回执字符硬上限' : 'Mount Receipt Max Chars',
            description: zh ? '三段式挂载回执（ENV_PROMPT + 签名 + 经验卡）的字符硬预算。' : 'Hard character cap for 3-part mount receipts.',
          },
          [`worlds.${ID}.maxToolOutputChars`]: {
            type: 'integer',
            minimum: 120,
            title: zh ? '子工具输出字符硬上限' : 'Sub-tool Output Max Chars',
            description: zh ? 'call/exec 返回正文的最大内联字符数。' : 'Maximum inline characters returned by call/exec.',
          },
          [`worlds.${ID}.transport`]: {
            type: 'string',
            enum: ['ipc', 'stdio'],
            title: zh ? '子进程通信协议' : 'Subprocess Transport',
            description: zh ? '子进程 JSON-RPC 2.0 传输通道（ipc 或 stdio）。' : 'JSON-RPC 2.0 child transport (ipc or stdio).',
          },
          [`worlds.${ID}.registryPath`]: {
            type: 'string',
            title: zh ? '外部算子注册表路径' : 'Registry JSON Path',
            description: zh ? '可选：JSON 注册表文件路径。' : 'Optional path to dynamic Worlds registry JSON.',
          },
          [`worlds.${ID}.experienceCardsDir`]: {
            type: 'string',
            title: zh ? '经验卡目录路径' : 'Experience Cards Directory',
            description: zh ? '可选：存放 .json/.md 经验卡的目录路径。' : 'Optional directory containing .json/.md Experience Cards.',
          },
        },
      },
    },
  ];
}

export class DynamicOperatorWorld {
  #bundledExperienceCards = [];
  #inlineIds = new Set();
  #managedIds = new Set();
  #rulesStore = null;
  #registryFileStamp = null;
  #reloadChain = Promise.resolve();
  #wasStopped = false;

  constructor(ctx = {}, options = {}) {
    this.id = ctx?.id || ID;
    this.ctx = ctx;
    this.settings = resolveSettings(ctx);
    this.defaultHost = options.defaultHost ?? null;
    this.host = null;
    this.started = false;
    this.manager = this.#createManager();
    this.#initRulesStore(this.settings);
    this.#loadConfiguredCatalog(this.settings, this.manager);
    this.#applyActiveRulesSync(this.manager);
  }

  #initRulesStore(settings) {
    const rulesFilePath = resolveRulesFilePath(this.ctx, settings);
    this.#rulesStore = new RulesStore({
      filePath: rulesFilePath,
      fallback: {
        defaultTtlMs: settings.defaultTtlMs,
        protectedIds: settings.protectedIds,
        mandatoryProtectedIds: [this.id, ...MANDATORY_PROTECTED_IDS],
      },
    });
  }

  #baseDir() {
    return this.ctx?.botDir || this.ctx?.repoRoot || process.cwd();
  }

  #rulesBaseDir() {
    if (this.#rulesStore?.filePath) return dirname(this.#rulesStore.filePath);
    return this.#baseDir();
  }

  #resolvedRegistryPath(settings = this.settings) {
    if (!settings.registryPath) return '';
    return resolveFromBase(this.#baseDir(), settings.registryPath);
  }

  #createManager() {
    const getHost = () => this.host ?? this.defaultHost;
    return new DynamicWorldManager({
      protectedIds: this.settings.protectedIds,
      reservedToolNames: this.settings.reservedToolNames,
      defaultTtlMs: this.settings.defaultTtlMs,
      startTimeoutMs: this.settings.startTimeoutMs,
      stopTimeoutMs: this.settings.stopTimeoutMs,
      drainTimeoutMs: this.settings.drainTimeoutMs,
      maxReceiptChars: this.settings.maxReceiptChars,
      maxToolOutputChars: this.settings.maxToolOutputChars,
      onEvent: (event, opts) => {
        const activeHost = getHost();
        if (activeHost && typeof activeHost.pushEvent === 'function') {
          void Promise.resolve(activeHost.pushEvent(event, opts)).catch(() => {});
        } else if (activeHost && typeof activeHost.onEvent === 'function') {
          activeHost.onEvent(event, opts);
        }
      },
      onUsage: (payload) => {
        const activeHost = getHost();
        if (activeHost && typeof activeHost.reportUsage === 'function') {
          activeHost.reportUsage(payload.usage, payload.opts);
        } else if (activeHost && typeof activeHost.onUsage === 'function') {
          activeHost.onUsage(payload);
        }
      },
      onLifecycle: (evt) => {
        const activeHost = getHost();
        if (evt.kind === 'log' && activeHost?.log?.[evt.level]) {
          activeHost.log[evt.level](`[${evt.id}] ${evt.message}`);
        }
      },
    });
  }

  #buildFactoryFromEntry(item, itemBaseDir, settings, source = 'config') {
    let card = item.experienceCard ? normalizeExperienceCard(item.experienceCard, item.id) : null;
    if (!card && item.experienceCardPath) {
      card = loadExperienceCardFile(resolveFromBase(itemBaseDir, item.experienceCardPath), item.id);
    }
    let envPromptTemplate = item.envPromptTemplate ?? '';
    if (!envPromptTemplate && item.envPromptPath) {
      const pPath = resolveFromBase(itemBaseDir, item.envPromptPath);
      if (!existsSync(pPath)) {
        throw new DynamicWorldError(ERR.INVALID_CONFIG, `envPromptPath not found for "${item.id}": "${pPath}"`);
      }
      envPromptTemplate = readFileSync(pPath, 'utf8');
    }
    const ttlMs = item.ttlMs !== undefined && item.ttlMs !== null ? Number(item.ttlMs) : undefined;
    if (typeof item.create === 'function') {
      return {
        ...item,
        ...(ttlMs !== undefined ? { ttlMs } : {}),
        ...(envPromptTemplate ? { envPromptTemplate } : {}),
        ...(card ? { experienceCard: card } : {}),
        source: 'inline',
      };
    }
    const modPath = resolveFromBase(itemBaseDir, item.modulePath);
    return createSubprocessWorldFactory({
      id: item.id,
      label: item.label ?? item.id,
      summary: item.summary ?? '',
      modulePath: modPath,
      envPromptTemplate,
      experienceCard: card,
      toolNames: item.toolNames ?? [],
      ttlMs,
      protected: item.protected === true,
      transport: item.transport ?? settings.transport,
      stopGraceMs: item.stopGraceMs ?? settings.stopGraceMs,
      cwd: item.cwd ? resolveFromBase(itemBaseDir, item.cwd) : undefined,
      env: item.env,
      dataDir: this.ctx?.dataDir,
      botDir: this.ctx?.botDir,
      repoRoot: this.ctx?.repoRoot,
      timezone: this.ctx?.timezone,
      secrets: item.secrets,
      source,
    });
  }

  #loadConfiguredCatalog(settings, manager) {
    const baseDir = this.#baseDir();
    this.#inlineIds.clear();
    this.#managedIds.clear();

    if (existsSync(BUNDLED_EXPERIENCE_CARDS_DIR)) {
      const bundledCards = loadExperienceCardsFromDir(BUNDLED_EXPERIENCE_CARDS_DIR);
      manager.setExperienceCards(bundledCards);
      this.#bundledExperienceCards = Array.from(bundledCards, ([id, card]) => ({
        id,
        title: card.title,
        summary: card.whenToUse,
        path: resolve(BUNDLED_EXPERIENCE_CARDS_DIR, `${id}.md`),
      }));
    }

    if (settings.experienceCardsDir) {
      const cardsDir = resolveFromBase(baseDir, settings.experienceCardsDir);
      const cards = loadExperienceCardsFromDir(cardsDir);
      manager.setExperienceCards(cards);
    }

    const regPath = this.#resolvedRegistryPath(settings);
    if (regPath) {
      const loaded = loadRegistryFile(regPath);
      this.#registryFileStamp = readFileStamp(regPath);
      for (const item of loaded.entries) {
        if (item.enabled === false) continue;
        const factory = this.#buildFactoryFromEntry(item, loaded.baseDir, settings, 'registryFile');
        manager.register(factory);
        this.#managedIds.add(factory.id);
      }
    } else {
      this.#registryFileStamp = null;
    }

    for (const item of settings.registry) {
      if (item.enabled === false) continue;
      const isInline = typeof item.create === 'function';
      const factory = this.#buildFactoryFromEntry(item, baseDir, settings, isInline ? 'inline' : 'configRegistry');
      manager.register(factory);
      if (isInline) {
        this.#inlineIds.add(factory.id);
      } else {
        this.#managedIds.add(factory.id);
      }
    }
  }

  #applyActiveRulesSync(manager) {
    if (!this.#rulesStore?.active) return;
    const doc = this.#rulesStore.getDocument();
    manager.setDefaultTtlMs(doc.defaultTtlMs);
    manager.setProtectedIds(normalizeProtectedIds(doc.protectedIds, [this.id]));
    const rulesBase = this.#rulesBaseDir();
    const protectedSet = new Set(manager.getProtectedIds());
    for (const item of doc.worlds) {
      if (this.#inlineIds.has(item.id)) continue;
      if (item.enabled === false || protectedSet.has(item.id)) {
        if (!manager.isMounted(item.id) && manager.hasFactory(item.id)) {
          manager.unregister(item.id);
          this.#managedIds.delete(item.id);
        }
        continue;
      }
      const factory = this.#buildFactoryFromEntry(item, rulesBase, this.settings, 'rules');
      manager.register(factory);
      this.#managedIds.add(factory.id);
    }
  }

  #collectDesiredDynamicFactories() {
    const baseDir = this.#baseDir();
    const desired = new Map();

    const regPath = this.#resolvedRegistryPath(this.settings);
    if (regPath && existsSync(regPath)) {
      const loaded = loadRegistryFile(regPath);
      this.#registryFileStamp = readFileStamp(regPath);
      for (const item of loaded.entries) {
        if (this.#inlineIds.has(item.id)) continue;
        if (item.enabled === false) {
          desired.delete(item.id);
          continue;
        }
        desired.set(item.id, this.#buildFactoryFromEntry(item, loaded.baseDir, this.settings, 'registryFile'));
      }
    } else {
      this.#registryFileStamp = null;
    }

    for (const item of this.settings.registry) {
      if (typeof item.create === 'function' || this.#inlineIds.has(item.id)) continue;
      if (item.enabled === false) {
        desired.delete(item.id);
        continue;
      }
      desired.set(item.id, this.#buildFactoryFromEntry(item, baseDir, this.settings, 'configRegistry'));
    }

    if (this.#rulesStore?.active) {
      const doc = this.#rulesStore.getDocument();
      const rulesBase = this.#rulesBaseDir();
      const protectedSet = new Set(normalizeProtectedIds(doc.protectedIds, [this.id]));
      for (const item of doc.worlds) {
        if (this.#inlineIds.has(item.id)) continue;
        if (item.enabled === false || protectedSet.has(item.id)) {
          desired.delete(item.id);
          continue;
        }
        desired.set(item.id, this.#buildFactoryFromEntry(item, rulesBase, this.settings, 'rules'));
      }
    }

    return desired;
  }

  async reloadRules({ force = false } = {}) {
    const runReload = async () => {
      const regPath = this.#resolvedRegistryPath(this.settings);
      const currentRegStamp = regPath ? readFileStamp(regPath) : null;
      const regChanged = regPath ? currentRegStamp !== this.#registryFileStamp : false;
      const rulesChanged = this.#rulesStore ? (force || this.#rulesStore.hasDiskChanges()) : false;

      if (!force && !regChanged && !rulesChanged) {
        return { reloaded: false };
      }

      if (this.#rulesStore) {
        this.#rulesStore.reloadFromDisk({ force });
      }

      const activeDoc = this.#rulesStore?.active ? this.#rulesStore.getDocument() : null;
      const targetDefaultTtlMs = activeDoc ? activeDoc.defaultTtlMs : this.settings.defaultTtlMs;
      const targetProtectedIds = activeDoc
        ? normalizeProtectedIds(activeDoc.protectedIds, [this.id])
        : [...this.settings.protectedIds];
      const targetProtectedSet = new Set(targetProtectedIds);

      const desired = this.#collectDesiredDynamicFactories();
      for (const protId of targetProtectedSet) {
        if (!this.#inlineIds.has(protId)) desired.delete(protId);
      }

      // Unmount and unregister managed entries that were removed, disabled, or moved to protected System
      const toRemove = [...this.#managedIds].filter((id) => !this.#inlineIds.has(id) && !desired.has(id));
      for (const id of toRemove) {
        if (this.manager.isMounted(id)) {
          if (this.manager.isProtected(id)) {
            const tempProt = this.manager.getProtectedIds().filter((x) => x !== id);
            this.manager.setProtectedIds(tempProt);
          }
          await this.manager.unmount(id, { force: true, releaseAll: true, reason: 'rules-reload' }).catch(() => {});
        }
        if (!this.manager.isMounted(id) && this.manager.hasFactory(id)) {
          this.manager.unregister(id);
        }
        this.#managedIds.delete(id);
      }

      this.manager.setDefaultTtlMs(targetDefaultTtlMs);
      this.manager.setProtectedIds(targetProtectedIds);

      for (const [id, factory] of desired.entries()) {
        this.manager.register(factory);
        this.#managedIds.add(id);
      }

      return {
        reloaded: true,
        defaultTtlMs: this.manager.getDefaultTtlMs(),
        protectedIds: this.manager.getProtectedIds(),
        catalogCount: this.manager.listCatalog().length,
      };
    };

    const next = this.#reloadChain.then(runReload, runReload);
    this.#reloadChain = next.then(() => undefined, () => undefined);
    return next;
  }

  async #syncAppliedRules() {
    return this.reloadRules({ force: true });
  }

  #buildPooledEntriesView() {
    const doc = this.#rulesStore.getDocument();
    const rulesMap = new Map(doc.worlds.map((w) => [w.id, w]));
    const catalogMap = new Map(this.manager.listCatalog().map((c) => [c.id, c]));
    const defaultTtlMs = this.manager.getDefaultTtlMs();
    const out = [];
    const seen = new Set();

    for (const rule of doc.worlds) {
      seen.add(rule.id);
      const cat = catalogMap.get(rule.id);
      out.push({
        ...rule,
        source: 'rules',
        mounted: cat?.mounted ?? false,
        effectiveTtlMs: rule.ttlMs ?? defaultTtlMs,
        ttlOverrideMs: rule.ttlMs ?? null,
        hasExperienceCard: Boolean(rule.experienceCardPath || cat?.hasExperienceCard || this.manager.getExperienceCard(rule.id)),
      });
    }

    for (const cat of catalogMap.values()) {
      if (seen.has(cat.id)) continue;
      const fac = this.manager.getFactory(cat.id);
      out.push({
        id: cat.id,
        label: cat.label,
        summary: cat.summary,
        modulePath: fac?.modulePath ?? '',
        packageName: '',
        enabled: true,
        ttlMs: cat.ttlOverrideMs,
        effectiveTtlMs: cat.ttlMs,
        ttlOverrideMs: cat.ttlOverrideMs,
        transport: this.settings.transport,
        toolNames: cat.toolNames,
        experienceCardPath: '',
        envPromptPath: '',
        source: fac?.source ?? (this.#inlineIds.has(cat.id) ? 'inline' : 'config'),
        readOnly: this.#inlineIds.has(cat.id),
        mounted: cat.mounted,
        hasExperienceCard: cat.hasExperienceCard,
      });
      seen.add(cat.id);
    }

    return out;
  }

  getRulesPanelState(language = 'zh') {
    const defaultTtlMs = this.manager.getDefaultTtlMs();
    const protectedIds = this.manager.getProtectedIds();
    const pooled = this.#buildPooledEntriesView();
    const discovered = discoverInstalledWorlds({
      ctx: this.ctx,
      language,
      protectedIds,
      pooledWorlds: pooled,
      defaultTtlMs,
      hasExperienceCard: (id) => Boolean(this.manager.getExperienceCard(id)),
    });

    const discoveredIds = new Set(discovered.map((d) => d.id));
    const pooledActiveCount = pooled.filter((p) => p.enabled !== false && !protectedIds.includes(p.id)).length;
    let pooledToolCount = 0;
    for (const p of pooled) {
      if (p.enabled === false || protectedIds.includes(p.id)) continue;
      if (Array.isArray(p.toolNames) && p.toolNames.length > 0) {
        pooledToolCount += p.toolNames.length;
      } else {
        const disc = discovered.find((d) => d.id === p.id);
        if (disc) pooledToolCount += disc.toolCount;
      }
    }

    return {
      defaultTtlMs,
      protectedIds,
      mandatoryProtectedIds: [...new Set([this.id, ...MANDATORY_PROTECTED_IDS])],
      rulesPath: this.#rulesStore?.filePath ?? null,
      persisted: this.#rulesStore?.persisted ?? false,
      discovered,
      pooled,
      customPooled: pooled.filter((p) => !discoveredIds.has(p.id)),
      stats: {
        discoveredCount: discovered.length,
        systemCount: protectedIds.length,
        dynamicCount: pooledActiveCount,
        pooledToolCount,
        mountedCount: this.manager.listMounted().length,
      },
    };
  }

  getRuntimePanelStatus() {
    return {
      defaultTtlMs: this.manager.getDefaultTtlMs(),
      protectedIds: this.manager.getProtectedIds(),
      catalog: this.manager.listCatalog(),
      mounted: this.manager.listMounted(),
      metrics: this.manager.getMetrics(),
    };
  }

  async invokeWebUiPanel(panel, method, args = [], language = 'zh') {
    await this.reloadRules();
    const payload = (args && typeof args[0] === 'object' && args[0] !== null) ? args[0] : {};

    if (panel === 'rules') {
      switch (method) {
        case 'state':
        case 'scan':
          return this.getRulesPanelState(language);

        case 'reload':
          await this.reloadRules({ force: true });
          return this.getRulesPanelState(language);

        case 'saveGlobal': {
          this.#rulesStore.update((doc) => {
            if (payload.defaultTtlMs !== undefined) {
              doc.defaultTtlMs = normalizePositiveTtlMs(payload.defaultTtlMs, 'defaultTtlMs');
            }
            if (payload.protectedIds !== undefined) {
              doc.protectedIds = normalizeProtectedIds(payload.protectedIds, [this.id]);
              const protSet = new Set(doc.protectedIds);
              doc.worlds = doc.worlds.filter((w) => !protSet.has(w.id));
            }
            return doc;
          });
          await this.#syncAppliedRules();
          return this.getRulesPanelState(language);
        }

        case 'setPolicy': {
          const targetId = typeof payload.id === 'string' ? payload.id.trim() : '';
          const policy = typeof payload.policy === 'string' ? payload.policy.trim() : '';
          if (!targetId) {
            throw new DynamicWorldError(ERR.INVALID_ARGS, 'setPolicy requires non-empty "id"');
          }
          if (!['system', 'dynamic', 'disabled', 'unmanaged'].includes(policy)) {
            throw new DynamicWorldError(ERR.INVALID_ARGS, `Unsupported policy "${policy}"`);
          }
          if ((targetId === this.id || MANDATORY_PROTECTED_IDS.includes(targetId)) && policy !== 'system') {
            throw new DynamicWorldError(ERR.PROTECTED_WORLD, `World "${targetId}" must remain protected in System`);
          }

          const discoveredList = discoverInstalledWorlds({
            ctx: this.ctx,
            language,
            protectedIds: this.manager.getProtectedIds(),
            pooledWorlds: this.#rulesStore.getDocument().worlds,
            defaultTtlMs: this.manager.getDefaultTtlMs(),
          });
          const disc = discoveredList.find((d) => d.id === targetId) ?? null;

          this.#rulesStore.update((doc) => {
            const protSet = new Set(normalizeProtectedIds(doc.protectedIds, [this.id]));
            const existingIdx = doc.worlds.findIndex((w) => w.id === targetId);
            const existing = existingIdx >= 0 ? doc.worlds[existingIdx] : null;

            if (policy === 'system') {
              protSet.add(targetId);
              if (existingIdx >= 0) doc.worlds.splice(existingIdx, 1);
            } else if (policy === 'unmanaged') {
              protSet.delete(targetId);
              if (existingIdx >= 0) doc.worlds.splice(existingIdx, 1);
            } else {
              protSet.delete(targetId);
              const modulePath = (typeof payload.modulePath === 'string' && payload.modulePath.trim())
                || existing?.modulePath
                || disc?.modulePath
                || '';
              const nextEntry = normalizeWorldRuleEntry({
                ...(existing ?? {}),
                id: targetId,
                label: payload.label ?? existing?.label ?? disc?.discoveredLabel ?? targetId,
                summary: payload.summary ?? existing?.summary ?? disc?.discoveredSummary ?? '',
                modulePath,
                packageName: payload.packageName ?? existing?.packageName ?? disc?.packageName ?? '',
                enabled: policy === 'dynamic',
                ttlMs: payload.ttlMs !== undefined ? normalizeOptionalTtlMs(payload.ttlMs) : (existing?.ttlMs ?? null),
                transport: payload.transport ?? existing?.transport ?? this.settings.transport,
                toolNames: Array.isArray(payload.toolNames)
                  ? payload.toolNames
                  : (existing?.toolNames?.length ? existing.toolNames : (disc?.toolNames ?? [])),
                experienceCardPath: payload.experienceCardPath ?? existing?.experienceCardPath ?? '',
                envPromptPath: payload.envPromptPath ?? existing?.envPromptPath ?? disc?.envPromptPath ?? '',
              });
              if (existingIdx >= 0) doc.worlds[existingIdx] = nextEntry;
              else doc.worlds.push(nextEntry);
            }
            doc.protectedIds = [...protSet];
            return doc;
          });

          await this.#syncAppliedRules();
          return this.getRulesPanelState(language);
        }

        case 'upsertWorld': {
          const entry = normalizeWorldRuleEntry({
            ...payload,
            transport: payload.transport ?? this.settings.transport,
          });
          this.#rulesStore.update((doc) => {
            doc.protectedIds = normalizeProtectedIds(
              doc.protectedIds.filter((id) => id !== entry.id),
              [this.id],
            );
            const idx = doc.worlds.findIndex((w) => w.id === entry.id);
            if (idx >= 0) doc.worlds[idx] = entry;
            else doc.worlds.push(entry);
            return doc;
          });
          await this.#syncAppliedRules();
          return this.getRulesPanelState(language);
        }

        case 'removeWorld': {
          const targetId = typeof payload.id === 'string' ? payload.id.trim() : '';
          if (!targetId) {
            throw new DynamicWorldError(ERR.INVALID_ARGS, 'removeWorld requires non-empty "id"');
          }
          this.#rulesStore.update((doc) => {
            doc.worlds = doc.worlds.filter((w) => w.id !== targetId);
            return doc;
          });
          await this.#syncAppliedRules();
          return this.getRulesPanelState(language);
        }

        default:
          throw new DynamicWorldError(ERR.INVALID_ACTION, `Unknown rules panel method: ${String(method)}`);
      }
    }

    if (panel === 'runtime') {
      switch (method) {
        case 'status':
          return this.getRuntimePanelStatus();

        case 'mount': {
          const targetId = typeof payload.id === 'string' ? payload.id.trim() : '';
          if (!targetId) {
            throw new DynamicWorldError(ERR.INVALID_ARGS, 'runtime.mount requires non-empty "id"');
          }
          const ttlMs = payload.ttlMs !== undefined && payload.ttlMs !== null && payload.ttlMs !== ''
            ? normalizePositiveTtlMs(payload.ttlMs, 'ttlMs')
            : undefined;
          const mounted = await this.manager.mount(targetId, { ...(ttlMs !== undefined ? { ttlMs } : {}) });
          return {
            mountedReceipt: {
              id: mounted.id,
              reused: mounted.reused,
              refCount: mounted.refCount,
              expiresAt: mounted.expiresAt,
              tools: mounted.tools.map((t) => t.name),
            },
            ...this.getRuntimePanelStatus(),
          };
        }

        case 'unmount': {
          const targetId = typeof payload.id === 'string' ? payload.id.trim() : '';
          if (!targetId) {
            throw new DynamicWorldError(ERR.INVALID_ARGS, 'runtime.unmount requires non-empty "id"');
          }
          const unmountResult = await this.manager.unmount(targetId, {
            force: payload.force === true,
            releaseAll: true,
            reason: 'webui',
          });
          return {
            unmountResult,
            ...this.getRuntimePanelStatus(),
          };
        }

        case 'sweep': {
          const swept = await this.manager.sweepExpired();
          return {
            swept,
            ...this.getRuntimePanelStatus(),
          };
        }

        default:
          throw new DynamicWorldError(ERR.INVALID_ACTION, `Unknown runtime panel method: ${String(method)}`);
      }
    }

    throw new DynamicWorldError(ERR.INVALID_ACTION, `Unknown WebUI panel: ${String(panel)}`);
  }

  envPromptVars() {
    const catalog = this.manager.listCatalog();
    if (catalog.length === 0) {
      const ids = this.#bundledExperienceCards.map((card) => card.id).join(', ');
      const guides = ids ? `用 catalog 查看内置经验卡（仅供参考） ${ids}` : '';
      return { 'operator.catalog': `桥已就绪，尚未注册 World。${guides}` };
    }
    const maxBudget = this.settings.maxCatalogTokens;
    const parts = [];
    let usedTokens = 0;
    for (let i = 0; i < catalog.length; i += 1) {
      const item = catalog[i];
      const summary = item.summary ? `:${truncateText(item.summary, 36, '…')}` : '';
      const entryText = `${item.id}${summary}`;
      const cost = estimateTokens(entryText) + 2;
      if (parts.length > 0 && usedTokens + cost > maxBudget) {
        parts.push(`+${catalog.length - i} more`);
        break;
      }
      parts.push(entryText);
      usedTokens += cost;
    }
    return { 'operator.catalog': parts.join('; ') };
  }

  environmentPrompt() {
    const rendered = renderPromptTemplate(ENV_PROMPT_TEMPLATE, this.envPromptVars());
    if (estimateTokens(rendered) <= MAX_ENV_PROMPT_TOKENS) return rendered;
    let trimmed = rendered;
    while (trimmed.length > 32 && estimateTokens(trimmed) > MAX_ENV_PROMPT_TOKENS) {
      trimmed = truncateText(trimmed, Math.floor(trimmed.length * 0.9), '…');
    }
    return trimmed;
  }

  tools() {
    return [
      this.manager.createOperatorBridgeTool(TOOL_SPECS[0], this.#bundledExperienceCards, {
        beforeAction: async (action) => {
          if (action === 'catalog' || action === 'mount' || action === 'exec' || action === 'status') {
            await this.reloadRules();
          }
        },
      }),
    ];
  }

  webUi(language = 'zh') {
    const zh = language === 'zh' || language === 'zh-Hant';
    const catalogCount = this.manager.listCatalog().length;
    const mountedCount = this.manager.listMounted().length;
    const metrics = this.manager.getMetrics();
    return {
      label: zh ? '自我进化 · 经验包' : LABEL,
      lamps: [
        {
          label: zh ? '算子桥' : 'Operator Bridge',
          state: this.started ? 'online' : 'offline',
          hint: this.started
            ? (zh ? `已就绪 · 已挂载 ${mountedCount} 个` : `Ready · ${mountedCount} mounted`)
            : (zh ? '待机' : 'Standby'),
        },
      ],
      badges: [
        { label: zh ? '已注册算子' : 'Registered', value: catalogCount, tone: catalogCount > 0 ? 'on' : 'plain' },
        { label: zh ? '活跃挂载' : 'Mounted', value: mountedCount, tone: mountedCount > 0 ? 'on' : 'plain' },
        { label: zh ? '拦截回调' : 'Fenced', value: metrics.interceptedCallbacks, tone: 'plain' },
      ],
      panels: [
        {
          id: 'rules',
          title: zh ? '规矩与池化' : 'Rules & Pooling',
          description: zh
            ? '配置常驻 System 保护名单、动态按需池与每个 World 独立的空闲卸载时长。'
            : 'Manage System-protected Worlds, dynamic on-demand pooling, and per-World idle TTL.',
          getMethods: ['state'],
        },
        {
          id: 'runtime',
          title: zh ? '实时挂载' : 'Live Runtime',
          description: zh
            ? '查看当前已挂载子进程、剩余空闲倒计时，手动测试挂载与回收。'
            : 'Inspect active mounted subprocesses, remaining idle TTL, and manually mount or reclaim.',
          getMethods: ['status'],
        },
      ],
      invoke: (panel, method, args) => this.invokeWebUiPanel(panel, method, args, language),
      config: buildWorldUiConfigGroups(zh),
      promptDocs: [
        {
          key: `worlds.${ID}.envPrompt`,
          title: zh ? '自我进化 · 经验包 · 环境提示词' : 'Self Evolution · Experience Pack · Environment Prompt',
          description: zh
            ? '注入 <=260 tokens 超薄算子桥操作规范与紧凑目录索引。'
            : 'Injects ultra-thin <=260 token bridge rules and compact catalog index.',
          path: ENV_PROMPT_PATH,
          role: 'envPrompt',
          vars: [
            {
              name: 'operator.catalog',
              description: zh ? '已注册动态算子的紧凑单行目录索引。' : 'Compact inline index of registered dynamic Worlds.',
            },
          ],
        },
      ],
    };
  }

  async start(host) {
    this.settings = resolveSettings(this.ctx);
    this.host = host ?? this.defaultHost ?? null;
    if (this.started) return;
    if (this.#wasStopped) {
      this.manager = this.#createManager();
      this.#initRulesStore(this.settings);
      this.#loadConfiguredCatalog(this.settings, this.manager);
      this.#applyActiveRulesSync(this.manager);
      this.#wasStopped = false;
    } else {
      await this.reloadRules();
    }
    this.started = true;
  }

  async stop() {
    this.started = false;
    this.#wasStopped = true;
    try {
      await this.manager.dispose({ includeProtected: true });
    } finally {
      this.host = null;
    }
  }
}

/**
 * Standard API 6 createWorld(host, config) factory entry (also accepts Cortico WorldContext).
 */
export function createWorld(hostOrCtx, config = undefined) {
  if (config !== undefined) {
    const ctx = {
      id: config?.id ?? ID,
      cfg: config ?? {},
      dataDir: config?.dataDir,
      botDir: config?.botDir,
      repoRoot: config?.repoRoot,
      extensionsDir: config?.extensionsDir,
      timezone: config?.timezone,
    };
    return new DynamicOperatorWorld(ctx, { defaultHost: hostOrCtx ?? null });
  }
  const isWorldCtx = hostOrCtx && typeof hostOrCtx === 'object'
    && ('cfg' in hostOrCtx || 'botDir' in hostOrCtx || 'dataDir' in hostOrCtx || 'secret' in hostOrCtx);
  if (isWorldCtx) {
    return new DynamicOperatorWorld(hostOrCtx);
  }
  return new DynamicOperatorWorld({ id: ID, cfg: {} }, { defaultHost: hostOrCtx ?? null });
}

export default {
  id: ID,
  label: LABEL,
  defaults,
  preflight(ctx) {
    resolveSettings(ctx);
  },
  create(ctx) {
    return new DynamicOperatorWorld(ctx);
  },
  describe: {
    tools: TOOL_SPECS.map((spec) => ({
      ...spec,
      summary: TOOL_SUMMARIES[spec.name],
    })),
    events: [],
  },
};

export {
  DEFAULT_PROTECTED_WORLDS,
  DEFAULT_RESERVED_TOOL_NAMES,
  DynamicWorldError,
  DynamicWorldManager,
  ERR,
  RulesStore,
  createSubprocessWorldFactory,
  discoverInstalledWorlds,
};
