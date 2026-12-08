import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { DEFAULT_WAIT_LIMIT, LIMITS, validIdleAlert, validWaitLimit } from '../config.mjs';
import { JobStore } from './job-store.mjs';
import { createCapture } from './output.mjs';
import { jobPreview, redactSecrets } from './redact.mjs';

const entryKind = entry => (entry?.subagent ? 'subagent' : 'job');
const defaultPinned = entry => Boolean(entry.subagent?.worktree && !entry.subagent.cleaned);

async function waitForResult(work, ms, signal) {
  const stop = new AbortController();
  const waiting = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const deadline = sleep(ms, undefined, { signal: waiting }).catch(() => {});
  try { return await Promise.race([work, deadline]); }
  finally { stop.abort(); }
}

function terminalState(result, closing) {
  if (result.oomKilled) return 'oom-killed';
  if (result.reason === 'aborted') return closing ? 'interrupted' : 'cancelled';
  if (result.reason === 'timeout') return 'timed-out';
  return result.code === 0 ? 'completed' : 'failed';
}

export class CommandJobs {
  running = new Map();
  retryDelay = 1000;

  freshNotice = false;

  constructor({
    directory,
    notify,
    onStall,
    onError = console.error,
    maxWaitMs = DEFAULT_WAIT_LIMIT,
    idleAlertMs = 0,
    isPinned = defaultPinned,
    secretValues = [],
    ...retention
  } = {}) {
    if (!validWaitLimit(maxWaitMs)) throw new TypeError('INVALID_MAX_WAIT_MS');
    if (!validIdleAlert(idleAlertMs)) throw new TypeError('INVALID_IDLE_ALERT_MS');
    Object.assign(this, { notify, onStall, onError, maxWaitMs, idleAlertMs, secretValues });
    this.store = new JobStore(directory, { ...retention, notify, onError, isPinned, secretValues });
    this.scheduleDelivery();
  }

  view(entry, includeResult = false) {
    const { result, noticeAttempts, outputBytes, outputTail, ...meta } = entry;
    return {
      ...meta,
      elapsedMs: (entry.endedAt ?? Date.now()) - entry.startedAt,
      ...(includeResult && result !== undefined ? { result } : {}),
    };
  }

  readReceipt(entry) {
    const receipt = this.view(entry, true);
    if (entry.state === 'running') {
      const active = this.running.get(entry.id);
      receipt.outputBytes = active?.capture.bytes ?? 0;
      receipt.outputTail = redactSecrets(active?.capture.tailText() ?? '', this.secretValues);
      if (active) {
        receipt.idleMs = Math.max(0, Date.now() - active.lastOutputAt);
        if (active.stalledNotified) receipt.stalled = true;
      }
      receipt.notifyOnCompletion = typeof this.notify === 'function';
      receipt.hint = receipt.notifyOnCompletion
        ? `End this turn to await the workspace.${entryKind(entry)} completion event.`
        : 'Completion notifications are disabled. Read this job later for its result.';
    } else if (entry.outputBytes !== undefined) {
      receipt.outputBytes = entry.outputBytes;
      if (entry.outputTail !== undefined) receipt.outputTail = redactSecrets(entry.outputTail, this.secretValues);
    }
    return receipt;
  }

  scheduleDelivery(delay = 0) {
    if (this.closing || !this.notify || this.timer || this.sending) return;
    if (![...this.store.records.values()].some(entry => entry.noticeAttempts !== undefined)) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.freshNotice = false;
      this.sending = this.deliver().catch(this.onError).finally(() => {
        this.sending = undefined;
        this.scheduleDelivery(this.freshNotice ? 0 : this.retryDelay);
      });
    }, delay);
    this.timer.unref();
  }

  async deliver() {
    let failed = false;
    for (const entry of [...this.store.records.values()]) {
      if (this.closing) break;
      const current = this.store.records.get(entry.id);
      if (!current || current.noticeAttempts === undefined) continue;
      try {
        const attempts = current.noticeAttempts + 1;
        const next = { ...current, noticeAttempts: attempts };
        this.store.save(next);
        const accepted = await this.notify(this.view(next), { retry: attempts > 1 });
        if (accepted === false) throw new Error('WORKSPACE_JOB_NOTICE_NOT_ACCEPTED');
        // Retention can evict a receipt while the host is accepting its event.
        const latest = this.store.records.get(entry.id);
        if (latest) this.store.save({ ...latest, noticeAttempts: undefined });
      } catch (error) {
        failed = true;
        this.onError(error);
      }
    }
    this.retryDelay = failed ? Math.min(60000, this.retryDelay * 2) : 1000;
    this.store.prune();
  }

  getEntry(id, kind = 'job') {
    const entry = this.store.records.get(id);
    if (!entry) throw new Error('WORKSPACE_JOB_NOT_FOUND');
    const actualKind = entryKind(entry);
    if (actualKind !== kind) {
      const hintTool = actualKind === 'subagent' ? 'workspace_subagent' : 'workspace_job';
      throw new Error(`WORKSPACE_JOB_NOT_FOUND: use ${hintTool}`);
    }
    return entry;
  }

  operate({ action, id } = {}, kind = 'job') {
    if (action === 'list') {
      return {
        jobs: [...this.store.records.values()]
          .filter(entry => entryKind(entry) === kind)
          .sort((a, b) => b.startedAt - a.startedAt)
          .map(entry => this.view(entry)),
      };
    }
    const entry = this.getEntry(id, kind);
    if (action === 'read') return this.readReceipt(entry);
    if (action !== 'cancel') throw new Error('WORKSPACE_JOB_INVALID_ACTION');
    const active = this.running.get(id);
    active?.controller.abort();
    return { ...this.view(entry), cancellationRequested: Boolean(active) };
  }

  updateSubagent(id, fields) {
    return this.store.update(id, current => ({
      ...current,
      subagent: { ...current.subagent, ...fields },
    }));
  }

  get activeSubagents() {
    return [...this.running.keys()].filter(id => entryKind(this.store.records.get(id)) === 'subagent').length;
  }

  finish(entryOrId, outcome) {
    const id = typeof entryOrId === 'string' ? entryOrId : entryOrId.id;
    const active = this.running.get(id);
    clearTimeout(active?.watchdog);
    if (active) active.watchdog = undefined;
    const current = this.store.records.get(id) ?? entryOrId;
    const { capture, controller: { signal } } = active;
    let result = outcome.result;
    if ('error' in outcome) {
      result = { error: String(outcome.error?.message ?? outcome.error) };
      if (signal.aborted && outcome.error === signal.reason) result.reason = 'aborted';
    }
    let storedResult = result;
    if (current.subagent && result && 'output' in result) {
      const { output: _dropped, ...rest } = result;
      storedResult = rest;
    }
    if (storedResult && typeof storedResult === 'object') {
      storedResult = { ...storedResult };
      if (typeof storedResult.output === 'string') {
        storedResult.output = redactSecrets(storedResult.output, this.secretValues);
      }
      if (typeof storedResult.error === 'string') {
        storedResult.error = redactSecrets(storedResult.error, this.secretValues);
      }
      if (typeof storedResult.diagnostic === 'string') {
        storedResult.diagnostic = redactSecrets(storedResult.diagnostic, this.secretValues);
      }
    }
    const next = {
      ...current,
      result: storedResult,
      ...(Number.isInteger(result.code) && { code: result.code }),
      state: terminalState(result, this.closing),
      ...(result.oomKilled === true && { oomKilled: true }),
      ...(result.suspectedOom === true && { suspectedOom: true }),
      ...(typeof storedResult?.diagnostic === 'string' && { diagnostic: storedResult.diagnostic }),
      endedAt: Date.now(),
      outputBytes: capture.bytes,
      ...(current.subagent && { outputTail: redactSecrets(capture.tailText(), this.secretValues) }),
      ...((this.notify || this.closing) && { noticeAttempts: 0 }),
    };
    this.store.save(next);
    if (next.noticeAttempts === 0) this.freshNotice = true;
    this.store.prune();
    this.scheduleDelivery();
  }

  async run(meta, waitMs, signal, execute) {
    if (this.closing) throw new Error('WORKSPACE_CLOSED');
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > this.maxWaitMs) throw new Error('INVALID_WAIT_MS');
    if (this.running.size >= LIMITS.maxRunningJobs) {
      throw new Error(`WORKSPACE_JOB_LIMIT: at most ${LIMITS.maxRunningJobs} jobs may run at once; wait for or cancel one.`);
    }
    signal?.throwIfAborted();

    const commandName = basename(meta.command);
    const preview = jobPreview(meta.preview || commandName, LIMITS.previewMaxChars, this.secretValues);
    const entry = { id: randomUUID(), command: commandName, preview, state: 'running', startedAt: Date.now() };
    if (meta.subagent) entry.subagent = { ...meta.subagent };
    this.store.save(entry);
    const controller = new AbortController();
    const { promise: done, resolve: release } = Promise.withResolvers();
    const active = {
      controller,
      done,
      capture: createCapture(0, LIMITS.subagentTailBytes),
      lastOutputAt: Date.now(),
      stalledNotified: false,
      stalledCount: 0,
      backgrounded: false,
      watchdog: undefined,
    };
    this.running.set(entry.id, active);
    const armWatchdog = () => {
      clearTimeout(active.watchdog);
      active.watchdog = undefined;
      if (!active.backgrounded || this.idleAlertMs <= 0 || this.closing || active.stalledNotified || this.running.get(entry.id) !== active) {
        return;
      }
      const remaining = Math.max(0, this.idleAlertMs - (Date.now() - active.lastOutputAt));
      active.watchdog = setTimeout(() => {
        active.watchdog = undefined;
        if (this.closing || active.stalledNotified || this.running.get(entry.id) !== active) return;
        const current = this.store.records.get(entry.id);
        if (!current || current.state !== 'running') return;
        const idleMs = Date.now() - active.lastOutputAt;
        if (idleMs < this.idleAlertMs) { armWatchdog(); return; }
        active.stalledNotified = true;
        active.stalledCount += 1;
        const snapshot = { ...this.view(current), idleMs, stalled: true, stalledCount: active.stalledCount };
        Promise.resolve().then(() => this.onStall?.(snapshot)).catch(this.onError);
      }, remaining);
      active.watchdog.unref();
    };
    const onChunk = (chunk, skipped = 0) => {
      active.capture.push(chunk, skipped);
      const byteLen = chunk == null ? 0 : (typeof chunk === 'string'
        ? Buffer.byteLength(chunk)
        : (chunk.byteLength ?? Buffer.byteLength(String(chunk))));
      if (byteLen > 0) {
        active.lastOutputAt = Date.now();
        active.stalledNotified = false;
        if (active.backgrounded) armWatchdog();
      }
    };
    const work = Promise.resolve()
      .then(() => execute(controller.signal, onChunk, entry.id))
      .then(result => ({ result }), error => ({ error }));
    const complete = () => {
      clearTimeout(active.watchdog);
      active.watchdog = undefined;
      this.running.delete(entry.id);
      release();
    };

    if (waitMs > 0) {
      const settled = await waitForResult(work, waitMs, signal);
      if (settled !== undefined) {
        try {
          if (this.closing) this.finish(entry.id, settled);
          else this.store.forget(entry);
          if ('error' in settled) throw settled.error;
          return settled.result;
        } finally { complete(); }
      }
    }

    active.backgrounded = true;
    armWatchdog();
    const receipt = this.readReceipt(entry);
    work.then(outcome => this.finish(entry.id, outcome)).catch(this.onError).finally(complete);
    return receipt;
  }

  close(drain) {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    clearTimeout(this.timer);
    const active = [...this.running.values()];
    for (const job of active) {
      clearTimeout(job.watchdog);
      job.watchdog = undefined;
      job.controller.abort();
    }
    this.closePromise = Promise.allSettled([...active.map(job => job.done), this.sending, drain])
      .then(() => { this.store.close(); });
    return this.closePromise;
  }
}
