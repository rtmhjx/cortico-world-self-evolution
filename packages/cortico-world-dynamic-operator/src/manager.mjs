import { randomUUID } from 'node:crypto';
import { BRIDGE_SPEC, bridgeReply, childStatus } from './bridge.mjs';
import { DynamicWorldError, ERR, toStructuredError } from './errors.mjs';
import {
  assembleMountReceipt,
  formatExperienceCard,
  estimateTokens,
  normalizeExperienceCard,
  renderPromptTemplate,
  truncateText,
} from './experience-cards.mjs';

export const DEFAULT_PROTECTED_WORLDS = Object.freeze([
  'workspace',
  'self-mem',
  'channel-gateway',
  'qq',
  'mobile-world',
  'peer-stream',
  'world-operator',
  'dynamic-operator',
]);

export const DEFAULT_RESERVED_TOOL_NAMES = Object.freeze([
  'external_event_frame',
  'world_operator',
]);

function withDeadline(promise, ms, errorFactory) {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(errorFactory());
    }, ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function renderDynamicEnvPrompt(factory, instance, vars) {
  if (vars === null) return '';
  const template = instance?.envPromptTemplate || factory.envPromptTemplate || '';
  if (!template) return '';
  return renderPromptTemplate(template, vars ?? {});
}

function clampToolOutput(result, maxToolOutputChars) {
  if (!Number.isFinite(maxToolOutputChars) || maxToolOutputChars <= 0) return result;
  if (typeof result === 'string') {
    if (result.length <= maxToolOutputChars) return result;
    const overhead = '{"truncated":true,"originalChars":,"content":""}'.length + String(result.length).length + 8;
    const budget = Math.max(32, maxToolOutputChars - overhead);
    const payload = JSON.stringify({
      truncated: true,
      originalChars: result.length,
      content: truncateText(result, budget),
    });
    return payload.length <= maxToolOutputChars ? payload : truncateText(result, maxToolOutputChars);
  }
  if (result && typeof result === 'object' && typeof result.text === 'string') {
    if (result.text.length <= maxToolOutputChars) return result;
    return {
      ...result,
      text: truncateText(result.text, maxToolOutputChars),
      truncated: true,
    };
  }
  return result;
}

export class DynamicWorldManager {
  #factories = new Map();
  #mounted = new Map();
  #lifecycleQueues = new Map();
  #inFlightMountBursts = new Map();
  #protectedIds;
  #reservedToolNames;
  #baseTools;
  #experienceCards = new Map();
  #defaultTtlMs;
  #startTimeoutMs;
  #stopTimeoutMs;
  #drainTimeoutMs;
  #maxReceiptChars;
  #maxToolOutputChars;
  #now;
  #onEvent;
  #onUsage;
  #onLifecycle;
  #mountSeq = 0;
  #disposed = false;
  #metrics = {
    mountCount: 0,
    mountReuseCount: 0,
    unmountCount: 0,
    ttlReclaimedCount: 0,
    interceptedCallbacks: 0,
    startErrors: 0,
    stopErrors: 0,
    totalCalls: 0,
  };

  constructor(options = {}) {
    this.#protectedIds = new Set(options.protectedIds ?? DEFAULT_PROTECTED_WORLDS);
    this.#reservedToolNames = new Set(options.reservedToolNames ?? DEFAULT_RESERVED_TOOL_NAMES);
    this.#baseTools = [...(options.baseTools ?? [])];
    this.#defaultTtlMs = options.defaultTtlMs === undefined ? 120_000 : options.defaultTtlMs;
    this.#startTimeoutMs = options.startTimeoutMs ?? 10_000;
    this.#stopTimeoutMs = options.stopTimeoutMs ?? 4_000;
    this.#drainTimeoutMs = options.drainTimeoutMs ?? 2_000;
    this.#maxReceiptChars = options.maxReceiptChars ?? 2_400;
    this.#maxToolOutputChars = options.maxToolOutputChars ?? 12_000;
    this.#now = options.now ?? (() => Date.now());
    this.#onEvent = options.onEvent ?? (() => {});
    this.#onUsage = options.onUsage ?? (() => {});
    this.#onLifecycle = options.onLifecycle ?? (() => {});

    if (options.experienceCards) {
      this.setExperienceCards(options.experienceCards);
    }
  }

  setExperienceCards(cards) {
    if (cards instanceof Map) {
      for (const [id, card] of cards.entries()) {
        if (card) this.#experienceCards.set(id, normalizeExperienceCard(card, id));
      }
      return this;
    }
    if (cards && typeof cards === 'object') {
      for (const [id, card] of Object.entries(cards)) {
        if (card) this.#experienceCards.set(id, normalizeExperienceCard(card, id));
      }
    }
    return this;
  }

  getExperienceCard(worldId) {
    const factory = this.#factories.get(worldId);
    const rawCard = factory?.experienceCard ?? this.#experienceCards.get(worldId) ?? null;
    return rawCard ? normalizeExperienceCard(rawCard, worldId) : null;
  }

  getDefaultTtlMs() {
    return this.#defaultTtlMs;
  }

  setDefaultTtlMs(ttlMs) {
    if (ttlMs !== null && (!Number.isSafeInteger(ttlMs) || ttlMs < 1)) {
      throw new DynamicWorldError(ERR.INVALID_CONFIG, `defaultTtlMs must be a positive integer or null; got ${ttlMs}`);
    }
    this.#defaultTtlMs = ttlMs;
    for (const entry of this.#mounted.values()) {
      if (entry.state !== 'mounted' || this.isProtected(entry.id)) continue;
      if (!entry.hasCallTtlOverride) {
        const nextBase = this.#factoryTtl(entry.factory);
        entry.defaultTtlMs = nextBase;
        this.#armTtl(entry, nextBase, { forceReset: true });
      }
    }
    return this;
  }

  getProtectedIds() {
    return [...this.#protectedIds];
  }

  setProtectedIds(ids = []) {
    this.#protectedIds = new Set(ids);
    for (const factory of this.#factories.values()) {
      if (factory.protected === true) this.#protectedIds.add(factory.id);
    }
    for (const entry of this.#mounted.values()) {
      if (entry.state !== 'mounted') continue;
      if (this.isProtected(entry.id)) {
        this.#clearTtlTimer(entry);
        entry.ttlMs = null;
        entry.expiresAt = null;
      } else if (entry.ttlMs === null) {
        const nextBase = this.#factoryTtl(entry.factory);
        entry.defaultTtlMs = nextBase;
        this.#armTtl(entry, nextBase, { forceReset: true });
      }
    }
    return this;
  }

  hasFactory(id) {
    return this.#factories.has(id);
  }

  getFactory(id) {
    return this.#factories.get(id) ?? null;
  }

  isMounted(id) {
    return this.#mounted.has(id);
  }

  #factoryTtl(factory) {
    if (factory && factory.ttlMs !== undefined && factory.ttlMs !== null) {
      return factory.ttlMs;
    }
    return this.#defaultTtlMs;
  }

  register(factory) {
    if (!factory || typeof factory !== 'object' || typeof factory.id !== 'string' || !factory.id.trim()) {
      throw new DynamicWorldError(ERR.INVALID_WORLD, 'World factory requires a non-empty string id');
    }
    if (typeof factory.create !== 'function') {
      throw new DynamicWorldError(ERR.INVALID_WORLD, `World "${factory.id}" factory requires create(ctx)`);
    }
    if (factory.ttlMs !== undefined && factory.ttlMs !== null && (!Number.isSafeInteger(factory.ttlMs) || factory.ttlMs < 1)) {
      throw new DynamicWorldError(ERR.INVALID_CONFIG, `World "${factory.id}" ttlMs must be a positive integer; got ${factory.ttlMs}`);
    }
    this.#factories.set(factory.id, factory);
    if (factory.protected === true) {
      this.#protectedIds.add(factory.id);
    }
    // Factory guides shadow the package/user collection only while registered.
    const mounted = this.#mounted.get(factory.id);
    if (mounted && mounted.state === 'mounted') {
      mounted.factory = factory;
      mounted.experienceCard = this.getExperienceCard(factory.id);
      mounted.defaultTtlMs = this.#factoryTtl(factory);
      if (!mounted.hasCallTtlOverride) {
        this.#armTtl(mounted, mounted.defaultTtlMs, { forceReset: true });
      }
    }
    return this;
  }

  registerMany(factories = []) {
    for (const factory of factories) {
      this.register(factory);
    }
    return this;
  }

  unregister(id) {
    if (this.#mounted.has(id)) {
      throw new DynamicWorldError(ERR.WORLD_UNMOUNTING, `Cannot unregister mounted world "${id}"`);
    }
    return this.#factories.delete(id);
  }

  isProtected(id) {
    return this.#protectedIds.has(id) || this.#factories.get(id)?.protected === true;
  }

  get catalogSize() { return this.#factories.size; }

  catalogIds() { return this.#factories.keys(); }

  listCatalog() {
    return [...this.#factories.values()].map((f) => {
      const isProt = this.isProtected(f.id);
      const mountedEntry = this.#mounted.get(f.id);
      const ttlOverrideMs = f.ttlMs !== undefined && f.ttlMs !== null ? f.ttlMs : null;
      const ttlMs = isProt ? null : (ttlOverrideMs ?? this.#defaultTtlMs);
      return {
        id: f.id,
        label: f.label ?? f.id,
        summary: f.summary ?? '',
        protected: isProt,
        mounted: mountedEntry?.state === 'mounted',
        state: mountedEntry?.state ?? 'unmounted',
        ttlMs,
        ttlOverrideMs,
        toolNames: [...(f.toolNames ?? [])],
        hasExperienceCard: Boolean(f.experienceCard || this.#experienceCards.has(f.id)),
      };
    });
  }

  listMounted() {
    const now = this.#now();
    return [...this.#mounted.values()]
      .sort((a, b) => a.mountSeq - b.mountSeq)
      .map((entry) => {
        const isProt = this.isProtected(entry.id);
        const ttlOverrideMs = entry.factory?.ttlMs !== undefined && entry.factory?.ttlMs !== null
          ? entry.factory.ttlMs
          : null;
        const remainingMs = !isProt && entry.expiresAt !== null ? Math.max(0, entry.expiresAt - now) : null;
        return {
          id: entry.id,
          label: entry.factory.label ?? entry.id,
          state: entry.state,
          refCount: entry.refCount,
          activeCalls: entry.activeCalls,
          callCount: entry.callCount ?? 0,
          protected: isProt,
          mountSeq: entry.mountSeq,
          mountedAt: entry.mountedAt,
          lastUsedAt: entry.lastUsedAt,
          ttlMs: isProt ? null : entry.ttlMs,
          ttlOverrideMs,
          expiresAt: entry.expiresAt,
          remainingMs,
          tools: entry.tools.map((t) => t.name),
        };
      });
  }

  getMetrics() {
    return { ...this.#metrics };
  }

  #queued(id, op) {
    const prev = this.#lifecycleQueues.get(id);
    const next = prev ? prev.then(op, op) : (async () => op())();
    const settled = next.then(() => undefined, () => undefined);
    this.#lifecycleQueues.set(id, settled);
    void settled.then(() => {
      if (this.#lifecycleQueues.get(id) === settled) {
        this.#lifecycleQueues.delete(id);
      }
    });
    return next;
  }

  #clearTtlTimer(entry) {
    if (entry.ttlTimer) {
      clearTimeout(entry.ttlTimer);
      entry.ttlTimer = null;
    }
  }

  #armTtl(entry, ttlMs, { forceReset = false } = {}) {
    this.#clearTtlTimer(entry);
    entry.pendingTtlUnmount = false;
    if (this.isProtected(entry.id) || !(ttlMs > 0)) {
      entry.ttlMs = null;
      entry.expiresAt = null;
      return;
    }
    const now = this.#now();
    const previous = !forceReset && entry.ttlMs === ttlMs ? entry.expiresAt : null;
    entry.ttlMs = ttlMs;
    entry.expiresAt = Math.max(now + ttlMs, previous ?? 0);
    this.#scheduleCheck(entry, entry.expiresAt);
  }

  #scheduleCheck(entry, deadline) {
    // Node clamps overflowing delays to 1 ms. Long leases use multiple
    // waits while keeping their declared duration and absolute deadline.
    const delay = Math.max(0, Math.min(deadline - this.#now(), 2_147_483_647));
    const timer = setTimeout(() => {
      if (entry.ttlTimer !== timer) return;
      entry.ttlTimer = null;
      void this.#checkExpiry(entry).catch(() => {});
    }, delay);
    timer.unref?.();
    entry.ttlTimer = timer;
  }

  async #checkExpiry(entry, reason = 'ttl') {
    // The timer, manual sweep and final active call share one expiry path.
    // An intervening renewal changes the timer. A remount changes the entry.
    const ticket = entry.ttlTimer;
    const current = () => !this.#disposed && this.#mounted.get(entry.id) === entry &&
      entry.state === 'mounted' && !this.isProtected(entry.id) && entry.ttlTimer === ticket;
    if (!current()) return;
    if (entry.expiresAt === null) return;
    if (this.#now() < entry.expiresAt) {
      if (!ticket) this.#scheduleCheck(entry, entry.expiresAt);
      return;
    }
    return this.#queued(entry.id, async () => {
      if (!current()) return;
      if (entry.activeCalls > 0) {
        entry.pendingTtlUnmount = true;
        return { id: entry.id, unmounted: false, reason: 'deferred_active_calls' };
      }
      const result = await this.#unmountNow(entry.id, { releaseAll: true, reason });
      if (result.unmounted) this.#metrics.ttlReclaimedCount += 1;
      return result;
    });
  }

  async sweepExpired() {
    const results = [];
    for (const entry of [...this.#mounted.values()]) {
      if (entry.state === 'unmounting') {
        await this.#lifecycleQueues.get(entry.id);
        continue;
      }
      const result = await this.#checkExpiry(entry);
      if (result) results.push(result);
    }
    return results;
  }

  #createFencedHost(id, lease, abortSignal) {
    const intercept = (kind, detail) => {
      this.#metrics.interceptedCallbacks += 1;
      this.#onLifecycle({ kind: 'callback-intercepted', id, callback: kind, detail });
    };
    return {
      leaseId: lease.id,
      signal: abortSignal,
      isActive: () => lease.active,
      pushEvent: async (event, opts) => {
        if (!lease.active) {
          intercept('pushEvent', event?.type ?? 'unknown');
          throw new DynamicWorldError(ERR.HOST_LEASE_REVOKED, `World "${id}" host lifecycle ended`);
        }
        this.#onEvent({ ...event, source: id, leaseId: lease.id }, opts);
        return { ...event, source: id };
      },
      reportUsage: (usage, opts) => {
        if (!lease.active) {
          intercept('reportUsage', usage);
          return false;
        }
        this.#onUsage({ worldId: id, usage, leaseId: lease.id, opts });
        return true;
      },
      log: {
        debug: (msg) => { if (lease.active) this.#onLifecycle({ kind: 'log', level: 'debug', id, message: String(msg) }); },
        info: (msg) => { if (lease.active) this.#onLifecycle({ kind: 'log', level: 'info', id, message: String(msg) }); },
        warn: (msg) => { if (lease.active) this.#onLifecycle({ kind: 'log', level: 'warn', id, message: String(msg) }); },
        error: (msg) => { if (lease.active) this.#onLifecycle({ kind: 'log', level: 'error', id, message: String(msg) }); },
      },
    };
  }

  #validateToolCollisions(worldId, tools) {
    const existingNames = new Set();
    for (const t of this.#baseTools) existingNames.add(t.name);
    for (const entry of this.#mounted.values()) {
      if (entry.id === worldId || entry.state === 'unmounting') continue;
      for (const t of entry.tools) existingNames.add(t.name);
    }
    const seenOwn = new Set();
    for (const tool of tools) {
      if (!tool || typeof tool.name !== 'string' || !tool.name) {
        throw new DynamicWorldError(ERR.INVALID_WORLD, `World "${worldId}" declared a tool without name`);
      }
      if (this.#reservedToolNames.has(tool.name)) {
        throw new DynamicWorldError(
          ERR.TOOL_NAME_CONFLICT,
          `World "${worldId}" tool "${tool.name}" conflicts with reserved frame name`,
          { tool: tool.name },
        );
      }
      if (seenOwn.has(tool.name) || existingNames.has(tool.name)) {
        throw new DynamicWorldError(
          ERR.TOOL_NAME_CONFLICT,
          `World "${worldId}" tool "${tool.name}" conflicts with an existing active tool`,
          { tool: tool.name },
        );
      }
      seenOwn.add(tool.name);
    }
  }

  async mount(id, opts = {}) {
    if (this.#disposed) {
      throw new DynamicWorldError(ERR.INVALID_ACTION, 'DynamicWorldManager is disposed');
    }
    if (!id || typeof id !== 'string') {
      throw new DynamicWorldError(ERR.INVALID_ARGS, 'mount requires a non-empty string world id');
    }
    const factory = this.#factories.get(id);
    if (!factory) {
      throw new DynamicWorldError(ERR.UNKNOWN_WORLD, `Unknown dynamic world "${id}"`);
    }

    const burst = this.#inFlightMountBursts.get(id);
    if (burst) {
      burst.extraRequests.push(opts);
      const entry = await burst.promise;
      this.#metrics.mountReuseCount += 1;
      return this.#mountReceipt(entry, true, opts);
    }

    const burstRecord = { promise: null, extraRequests: [] };
    const mountWork = this.#queued(id, () => this.#mountNow(factory, opts, burstRecord));
    burstRecord.promise = mountWork;
    this.#inFlightMountBursts.set(id, burstRecord);
    try {
      const entry = await mountWork;
      return this.#mountReceipt(entry, entry._reusedOnQueue === true, opts);
    } finally {
      if (this.#inFlightMountBursts.get(id) === burstRecord) {
        this.#inFlightMountBursts.delete(id);
      }
    }
  }

  #mountReceipt(entry, reused, opts = {}) {
    const receipt = assembleMountReceipt({
      worldId: entry.id,
      label: entry.factory.label ?? entry.id,
      envPrompt: entry.envPromptText,
      tools: entry.tools,
      experienceCard: entry.experienceCard,
      maxChars: opts.maxReceiptChars ?? this.#maxReceiptChars,
    });
    return {
      id: entry.id,
      label: entry.factory.label ?? entry.id,
      reused,
      refCount: entry.refCount,
      mountSeq: entry.mountSeq,
      expiresAt: entry.expiresAt,
      tools: entry.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
      envPrompt: entry.envPromptText,
      receipt,
    };
  }

  async #mountNow(factory, opts, burstRecord) {
    const id = factory.id;
    const applyBurstExtras = (targetEntry) => {
      const extras = burstRecord.extraRequests.splice(0, burstRecord.extraRequests.length);
      for (const extraOpts of extras) {
        targetEntry.refCount += 1;
        targetEntry.lastUsedAt = this.#now();
        targetEntry.pendingTtlUnmount = false;
        if (extraOpts.ttlMs !== undefined) {
          targetEntry.hasCallTtlOverride = true;
        }
        const ttlMs = extraOpts.ttlMs !== undefined
          ? extraOpts.ttlMs
          : (targetEntry.hasCallTtlOverride ? targetEntry.ttlMs : targetEntry.defaultTtlMs);
        this.#armTtl(targetEntry, ttlMs);
      }
    };

    const existing = this.#mounted.get(id);
    if (existing && existing.state === 'mounted') {
      existing.refCount += 1;
      existing.lastUsedAt = this.#now();
      existing.pendingTtlUnmount = false;
      existing.defaultTtlMs = this.#factoryTtl(existing.factory);
      if (opts.ttlMs !== undefined) {
        existing.hasCallTtlOverride = true;
      }
      const ttlMs = opts.ttlMs !== undefined
        ? opts.ttlMs
        : (existing.hasCallTtlOverride ? existing.ttlMs : existing.defaultTtlMs);
      this.#armTtl(existing, ttlMs);
      applyBurstExtras(existing);
      if (this.#inFlightMountBursts.get(id) === burstRecord) {
        this.#inFlightMountBursts.delete(id);
      }
      existing._reusedOnQueue = true;
      this.#metrics.mountReuseCount += 1;
      return existing;
    }

    const cfg = typeof factory.defaults === 'function'
      ? { ...factory.defaults(), ...(factory.defaultConfig ?? {}), ...(opts.config ?? {}) }
      : { ...(factory.defaultConfig ?? {}), ...(opts.config ?? {}) };
    const instance = factory.create({ id, cfg });
    if (!instance || instance.id !== id || typeof instance.start !== 'function' || typeof instance.stop !== 'function' || typeof instance.tools !== 'function') {
      throw new DynamicWorldError(ERR.INVALID_WORLD, `World "${id}" instance violated API 6 contract`);
    }

    const preTools = [...instance.tools()];
    this.#validateToolCollisions(id, preTools);

    const abortController = new AbortController();
    const lease = { active: true, id: `lease_${id}_${randomUUID().slice(0, 8)}`, generation: ++this.#mountSeq };
    const host = this.#createFencedHost(id, lease, abortController.signal);
    const defaultTtl = this.#factoryTtl(factory);
    const entry = {
      id,
      factory,
      instance,
      state: 'mounting',
      refCount: 1,
      activeCalls: 0,
      callCount: 0,
      mountSeq: lease.generation,
      mountedAt: this.#now(),
      lastUsedAt: this.#now(),
      defaultTtlMs: defaultTtl,
      hasCallTtlOverride: opts.ttlMs !== undefined,
      ttlMs: opts.ttlMs !== undefined ? opts.ttlMs : defaultTtl,
      expiresAt: null,
      ttlTimer: null,
      lease,
      abortController,
      tools: preTools,
      envPromptText: '',
      experienceCard: this.getExperienceCard(id),
      drainWaiters: [],
      pendingTtlUnmount: false,
      _reusedOnQueue: false,
    };
    try {
      const startWork = Promise.resolve().then(() => instance.start(host));
      startWork.catch(() => {});
      await withDeadline(
        startWork,
        opts.startTimeoutMs ?? this.#startTimeoutMs,
        () => new DynamicWorldError(ERR.WORLD_START_TIMEOUT, `World "${id}" start timed out`),
      );

      const postStartTools = [...instance.tools()];
      this.#validateToolCollisions(id, postStartTools);
      entry.tools = postStartTools;

      const vars = typeof instance.envPromptVars === 'function' ? await instance.envPromptVars() : {};
      entry.envPromptText = renderDynamicEnvPrompt(factory, instance, vars);
      entry.state = 'mounted';

      this.#mounted.set(id, entry);
      this.#armTtl(entry, entry.ttlMs);
      applyBurstExtras(entry);
      if (this.#inFlightMountBursts.get(id) === burstRecord) {
        this.#inFlightMountBursts.delete(id);
      }
      this.#metrics.mountCount += 1;
      this.#onLifecycle({ kind: 'mounted', id, mountSeq: entry.mountSeq });
      return entry;
    } catch (error) {
      if (this.#inFlightMountBursts.get(id) === burstRecord) {
        this.#inFlightMountBursts.delete(id);
      }
      this.#metrics.startErrors += 1;
      lease.active = false;
      abortController.abort(error);
      this.#clearTtlTimer(entry);
      this.#mounted.delete(id);
      try {
        const stopWork = Promise.resolve().then(() => instance.stop());
        stopWork.catch(() => {});
        await withDeadline(
          stopWork,
          Math.min(1_000, this.#stopTimeoutMs),
          () => new DynamicWorldError(ERR.WORLD_STOP_TIMEOUT, `Rollback stop for "${id}" timed out`),
        );
      } catch {
        try { await instance.forceStop?.(); } catch { /* preserve the original failure */ }
      }
      if (error instanceof DynamicWorldError) throw error;
      throw new DynamicWorldError(
        ERR.WORLD_START_FAILED,
        `World "${id}" failed to start: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  async touch(id, ttlMs) {
    const entry = this.#mounted.get(id);
    if (!entry || entry.state !== 'mounted') {
      throw new DynamicWorldError(ERR.WORLD_NOT_MOUNTED, `World "${id}" is not mounted`);
    }
    entry.lastUsedAt = this.#now();
    this.#armTtl(entry, ttlMs !== undefined ? ttlMs : entry.ttlMs);
    return entry.expiresAt;
  }

  async unmount(id, opts = {}) {
    if (!id || typeof id !== 'string') {
      throw new DynamicWorldError(ERR.INVALID_ARGS, 'unmount requires a non-empty string world id');
    }
    if (this.isProtected(id)) {
      throw new DynamicWorldError(
        ERR.PROTECTED_WORLD,
        `Refusing to unmount protected core world "${id}"`,
      );
    }
    this.#inFlightMountBursts.delete(id);
    return this.#queued(id, () => this.#unmountNow(id, opts));
  }

  async #unmountNow(id, opts, ownerShutdown = false) {
    if (!ownerShutdown && this.isProtected(id)) {
      throw new DynamicWorldError(
        ERR.PROTECTED_WORLD,
        `Refusing to unmount protected core world "${id}"`,
      );
    }
    const entry = this.#mounted.get(id);
    if (!entry) {
      return { id, unmounted: false, reason: 'not_mounted' };
    }

    if (!opts.force && !opts.releaseAll && opts.reason !== 'ttl' && opts.reason !== 'ttl-drained') {
      entry.refCount = Math.max(0, entry.refCount - 1);
      if (entry.refCount > 0) {
        return { id, unmounted: false, reason: 'still_referenced', refCount: entry.refCount };
      }
    }

    // Fence BEFORE calling stop() so callbacks, active tools, and prefixes see unmounted state immediately
    entry.state = 'unmounting';
    entry.pendingTtlUnmount = false;
    entry.lease.active = false;
    this.#clearTtlTimer(entry);

    if (entry.activeCalls > 0) {
      if (opts.force) {
        entry.abortController.abort(new DynamicWorldError(ERR.WORLD_UNMOUNTING, `Force unmounting "${id}"`));
      } else {
        const drainPromise = new Promise((resolve) => {
          if (entry.activeCalls === 0) resolve();
          else entry.drainWaiters.push(resolve);
        });
        try {
          await withDeadline(
            drainPromise,
            opts.drainTimeoutMs ?? this.#drainTimeoutMs,
            () => new DynamicWorldError(ERR.WORLD_STOP_TIMEOUT, `Drain timed out for "${id}"`),
          );
        } catch (err) {
          entry.abortController.abort(err);
        }
      }
    } else {
      entry.abortController.abort(new DynamicWorldError(ERR.WORLD_UNMOUNTING, `Unmounting "${id}"`));
    }

    let stopError = null;
    try {
      const stopWork = Promise.resolve().then(() => entry.instance.stop());
      stopWork.catch(() => {});
      await withDeadline(
        stopWork,
        opts.stopTimeoutMs ?? this.#stopTimeoutMs,
        () => new DynamicWorldError(ERR.WORLD_STOP_TIMEOUT, `World "${id}" stop timed out`),
      );
    } catch (error) {
      try { await entry.instance.forceStop?.(); } catch { /* preserve the original failure */ }
      this.#metrics.stopErrors += 1;
      stopError = error instanceof Error ? error.message : String(error);
    } finally {
      this.#mounted.delete(id);
      this.#metrics.unmountCount += 1;
      this.#onLifecycle({ kind: 'unmounted', id, reason: opts.reason ?? 'explicit', ...(stopError ? { stopError } : {}) });
    }

    return {
      id,
      unmounted: true,
      reason: opts.reason ?? 'explicit',
      ...(stopError ? { stopError } : {}),
    };
  }

  activeTools() {
    const out = this.#baseTools.map((t) => ({ ...t, ownerWorldId: 'core' }));
    const mounted = [...this.#mounted.values()]
      .filter((e) => e.state === 'mounted')
      .sort((a, b) => a.mountSeq - b.mountSeq);
    for (const entry of mounted) {
      for (const t of entry.tools) {
        out.push({ ...t, ownerWorldId: entry.id });
      }
    }
    return out;
  }

  getActiveToolSchemas() {
    return this.activeTools().map(({ name, description, parameters }) => ({
      name,
      description,
      parameters,
    }));
  }

  systemPrefixSection() {
    const dynamicEntries = [...this.#mounted.values()]
      .filter((e) => e.state === 'mounted' && e.envPromptText)
      .sort((a, b) => a.mountSeq - b.mountSeq)
      .map((e) => ({ id: e.id, mountSeq: e.mountSeq, text: e.envPromptText }));
    const text = dynamicEntries.map((d) => d.text).join('\n\n');
    return {
      worlds: dynamicEntries,
      text,
      tokens: estimateTokens(text),
    };
  }

  #findToolTarget(toolName, preferredWorldId) {
    if (!toolName || typeof toolName !== 'string') {
      throw new DynamicWorldError(ERR.INVALID_ARGS, 'callTool requires a non-empty string tool name');
    }
    if (preferredWorldId) {
      const entry = this.#mounted.get(preferredWorldId);
      if (!entry) {
        throw new DynamicWorldError(ERR.WORLD_NOT_MOUNTED, `World "${preferredWorldId}" is not mounted`);
      }
      if (entry.state !== 'mounted') {
        throw new DynamicWorldError(ERR.WORLD_UNMOUNTING, `World "${preferredWorldId}" is currently ${entry.state}`);
      }
      const tool = entry.tools.find((t) => t.name === toolName);
      if (!tool) {
        throw new DynamicWorldError(ERR.UNKNOWN_TOOL, `Tool "${toolName}" does not belong to world "${preferredWorldId}"`);
      }
      return { entry, tool };
    }

    for (const entry of this.#mounted.values()) {
      const tool = entry.tools.find((t) => t.name === toolName);
      if (!tool) continue;
      if (entry.state !== 'mounted') {
        throw new DynamicWorldError(ERR.WORLD_UNMOUNTING, `World "${entry.id}" is currently ${entry.state}`);
      }
      return { entry, tool };
    }

    const base = this.#baseTools.find((t) => t.name === toolName);
    if (base) return { entry: null, tool: base };
    throw new DynamicWorldError(ERR.UNKNOWN_TOOL, `Unknown active tool "${toolName}"`);
  }

  async callTool(toolName, args = {}, opts = {}) {
    const { entry, tool } = this.#findToolTarget(toolName, opts.worldId);
    if (!entry) {
      const out = await tool.handler(args, { signal: opts.signal, callId: opts.callId });
      return clampToolOutput(out, opts.maxToolOutputChars ?? this.#maxToolOutputChars);
    }

    entry.activeCalls += 1;
    entry.callCount = (entry.callCount ?? 0) + 1;
    entry.lastUsedAt = this.#now();
    this.#metrics.totalCalls += 1;
    const signal = opts.signal
      ? AbortSignal.any([entry.abortController.signal, opts.signal])
      : entry.abortController.signal;

    try {
      signal.throwIfAborted?.();
      const rawOut = await tool.handler(args, {
        signal,
        leaseId: entry.lease.id,
        worldId: entry.id,
        callId: opts.callId,
      });
      if (entry.state === 'mounted' && !entry.pendingTtlUnmount) {
        const resetTtl = opts.ttlMs !== undefined
          ? opts.ttlMs
          : (entry.hasCallTtlOverride ? entry.ttlMs : entry.defaultTtlMs);
        if (opts.ttlMs !== undefined) entry.hasCallTtlOverride = true;
        if (resetTtl) this.#armTtl(entry, resetTtl);
      }
      return clampToolOutput(rawOut, opts.maxToolOutputChars ?? this.#maxToolOutputChars);
    } finally {
      entry.activeCalls = Math.max(0, entry.activeCalls - 1);
      if (entry.activeCalls === 0 && entry.drainWaiters.length > 0) {
        const waiters = entry.drainWaiters.splice(0, entry.drainWaiters.length);
        for (const resolve of waiters) resolve();
      }
      if (entry.activeCalls === 0 && entry.pendingTtlUnmount && entry.state === 'mounted') {
        entry.pendingTtlUnmount = false;
        void this.#checkExpiry(entry, 'ttl-drained').catch(() => {});
      }
    }
  }

  async invokeOnce(worldId, toolName, args = {}, opts = {}) {
    if (!toolName || typeof toolName !== 'string') {
      throw new DynamicWorldError(ERR.INVALID_ARGS, 'exec requires a non-empty string tool name');
    }
    const mountReceipt = await this.mount(worldId, opts);
    // The bridge returns the receipt directly. Snapshots remain available
    // to callers of the public manager API without rebuilding them per exec.
    const snapshots = opts.snapshots === false ? {} : {
      mountedToolsSnapshot: this.getActiveToolSchemas(),
      mountedPrefixSnapshot: this.systemPrefixSection(),
    };
    let result;
    let unmountRes = { id: worldId, unmounted: false };
    try {
      if (this.#mounted.get(worldId)?.mountSeq !== mountReceipt.mountSeq) {
        throw new DynamicWorldError(ERR.WORLD_NOT_MOUNTED, `Mount for "${worldId}" has ended`);
      }
      result = await this.callTool(toolName, args, { ...opts, worldId });
    } finally {
      // A forced unload may be followed by a new instance with the same
      // name before this call settles. Release only the generation we took.
      unmountRes = await this.#queued(worldId, () => {
        if (this.#mounted.get(worldId)?.mountSeq !== mountReceipt.mountSeq) {
          return { id: worldId, unmounted: false, reason: 'superseded' };
        }
        return this.#unmountNow(worldId, { reason: 'invokeOnce' });
      }).catch((e) => ({
        id: worldId,
        unmounted: false,
        stopError: e instanceof Error ? e.message : String(e),
      }));
    }
    return {
      mountReceipt,
      ...snapshots,
      result,
      autoUnmounted: unmountRes.unmounted === true,
      unmountResult: unmountRes,
    };
  }

  createOperatorBridgeTool(specOverride = {}, bundledExperienceCards = [], hooks = {}) {
    return {
      ...BRIDGE_SPEC,
      ...specOverride,
      handler: async (params = {}, ctx = {}) => {
        const action = params?.action;
        const id = typeof params?.id === 'string' ? params.id.trim() : '';
        const toolName = typeof params?.tool === 'string' ? params.tool.trim() : '';

        try {
          if (params?.ttlMs !== undefined && (!Number.isSafeInteger(params.ttlMs) || params.ttlMs <= 0)) {
            throw new DynamicWorldError(ERR.INVALID_ARGS, 'ttlMs must be a positive integer.');
          }
          if (typeof hooks.beforeAction === 'function') {
            await hooks.beforeAction(action, params);
          }
          switch (action) {
            case 'catalog': {
              const catalog = this.listCatalog();
              const hint = catalog.length === 0
                ? 'Bridge ready. No Worlds registered. Configure registry or registryPath to add Worlds.'
                : undefined;
              if (!id) return bridgeReply({ catalog, bundledExperienceCards, hint });

              // Guide lookups also work without a mounted World or a file
              // reader. Return a bounded display, not the private card object.
              const card = this.getExperienceCard(id);
              const text = card ? formatExperienceCard(card) : '';
              const matches = item => item.id === id;
              return bridgeReply({
                catalog: catalog.filter(matches),
                bundledExperienceCards: bundledExperienceCards.filter(matches),
                guide: card ? {
                  worldId: id, title: card.title, text: truncateText(text, this.#maxReceiptChars),
                  truncated: text.length > this.#maxReceiptChars,
                } : null,
              });
            }
            case 'status':
              return bridgeReply({
                mounted: this.listMounted(),
                metrics: this.getMetrics(),
                protectedIds: [...this.#protectedIds],
              });
            case 'mount': {
              if (!id) {
                throw new DynamicWorldError(ERR.INVALID_ARGS, 'action "mount" requires "id"');
              }
              const mounted = await this.mount(id, { ttlMs: params.ttlMs, config: params.config });
              return bridgeReply({
                id: mounted.id,
                reused: mounted.reused,
                refCount: mounted.refCount,
                expiresAt: mounted.expiresAt,
                receipt: mounted.receipt.text,
                receiptMeta: {
                  chars: mounted.receipt.chars,
                  tokens: mounted.receipt.tokens,
                  truncated: mounted.receipt.truncated,
                },
                tools: mounted.tools.map((t) => t.name),
              });
            }
            case 'call':
            case 'exec': {
              if (!id || !toolName) {
                throw new DynamicWorldError(ERR.INVALID_ARGS, `action "${action}" requires both "id" and "tool"`);
              }
              // Delay the one display clamp until after reading child status.
              const opts = {
                worldId: id, signal: ctx.signal, callId: ctx.callId, ttlMs: params.ttlMs,
                maxToolOutputChars: Infinity,
              };
              const once = action === 'exec'
                ? await this.invokeOnce(id, toolName, params.args ?? {}, {
                  ...opts, config: params.config, snapshots: false,
                })
                : null;
              const output = once ? once.result : await this.callTool(toolName, params.args ?? {}, opts);
              return bridgeReply({
                ...childStatus(output, toolName),
                worldId: id,
                tool: toolName,
                output: clampToolOutput(output, this.#maxToolOutputChars),
                ...(once && {
                  receipt: once.mountReceipt.receipt.text,
                  autoUnmounted: once.autoUnmounted,
                  ...(once.unmountResult.stopError && { stopError: once.unmountResult.stopError }),
                }),
              });
            }
            case 'unmount': {
              if (!id) {
                throw new DynamicWorldError(ERR.INVALID_ARGS, 'action "unmount" requires "id"');
              }
              const res = await this.unmount(id, { force: params.force === true });
              return bridgeReply({
                ...res,
                ...(res.stopError && { ok: false, phase: 'failed', outcome: 'failed' }),
              });
            }
            default:
              throw new DynamicWorldError(ERR.INVALID_ACTION, `Unsupported world_operator action: ${String(action)}`);
          }
        } catch (error) {
          const card = id ? this.getExperienceCard(id) : null;
          const payload = toStructuredError(error, { id, tool: toolName, experienceCard: card });
          return bridgeReply(payload);
        }
      },
    };
  }

  async dispose({ includeProtected = false } = {}) {
    this.#disposed = true;
    await Promise.all(this.#lifecycleQueues.values());
    const ids = [...this.#mounted.keys()];
    for (const id of ids) {
      if (!includeProtected && this.isProtected(id)) {
        const entry = this.#mounted.get(id);
        if (entry) this.#clearTtlTimer(entry);
        continue;
      }
      // Only the owning host can stop protected children. Keep the public
      // unmount path protected even if a child declares its own protection.
      await this.#queued(id, () => this.#unmountNow(id, {
        force: true, releaseAll: true, reason: 'dispose',
      }, includeProtected));
    }
  }
}
