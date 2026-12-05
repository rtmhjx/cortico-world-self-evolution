import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { DEFAULT_WAIT_LIMIT, validWaitLimit } from '../config.mjs';
import { JobStore } from './job-store.mjs';
import { createCapture } from './output.mjs';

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

  constructor({ directory, notify, onError = console.error, maxWaitMs = DEFAULT_WAIT_LIMIT, ...retention } = {}) {
    if (!validWaitLimit(maxWaitMs)) throw new TypeError('INVALID_MAX_WAIT_MS');
    Object.assign(this, { notify, onError, maxWaitMs });
    this.store = new JobStore(directory, { ...retention, notify, onError });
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
      receipt.outputTail = active?.capture.tailText() ?? '';
      receipt.notifyOnCompletion = typeof this.notify === 'function';
      receipt.hint = receipt.notifyOnCompletion
        ? `End this turn to await the workspace.${entry.subagent ? 'subagent' : 'job'} completion event.`
        : 'Completion notifications are disabled. Read this job later for its result.';
    } else if (entry.outputBytes !== undefined) {
      receipt.outputBytes = entry.outputBytes;
      if (entry.outputTail !== undefined) receipt.outputTail = entry.outputTail;
    }
    return receipt;
  }

  scheduleDelivery(delay = 0) {
    if (this.closing || !this.notify || this.timer || this.sending) return;
    if (![...this.store.records.values()].some(entry => entry.noticeAttempts !== undefined)) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.sending = this.deliver().catch(this.onError).finally(() => {
        this.sending = undefined;
        this.scheduleDelivery(this.retryDelay);
      });
    }, delay);
    this.timer.unref();
  }

  async deliver() {
    let failed = false;
    for (const entry of [...this.store.records.values()]) {
      if (this.closing) break;
      if (entry.noticeAttempts === undefined || !this.store.records.has(entry.id)) continue;
      try {
        const attempts = entry.noticeAttempts + 1;
        this.store.save({ ...entry, noticeAttempts: attempts });
        const accepted = await this.notify(this.view(entry), { retry: attempts > 1 });
        if (accepted === false) throw new Error('WORKSPACE_JOB_NOTICE_NOT_ACCEPTED');
        // Retention can evict a receipt while the host is accepting its event.
        const current = this.store.records.get(entry.id);
        if (current) this.store.save({ ...current, noticeAttempts: undefined });
      } catch (error) {
        failed = true;
        this.onError(error);
      }
    }
    this.retryDelay = failed ? Math.min(60000, this.retryDelay * 2) : 1000;
    this.store.prune();
  }

  operate({ action, id } = {}, subagent = false) {
    if (action === 'list') {
      return { jobs: [...this.store.records.values()].filter(e => Boolean(e.subagent) === subagent)
        .sort((a, b) => b.startedAt - a.startedAt).map(e => this.view(e)) };
    }
    const entry = this.store.records.get(id);
    if (!entry || Boolean(entry.subagent) !== subagent) throw new Error('WORKSPACE_JOB_NOT_FOUND');
    if (action === 'read') return this.readReceipt(entry);
    if (action !== 'cancel') throw new Error('WORKSPACE_JOB_INVALID_ACTION');
    const active = this.running.get(id);
    active?.controller.abort();
    return { ...this.view(entry), cancellationRequested: Boolean(active) };
  }

  updateSubagent(id, fields) {
    const entry = this.store.records.get(id);
    Object.assign(entry.subagent, fields);
    this.store.save(entry);
  }

  get activeSubagents() {
    return [...this.running.keys()].filter(id => this.store.records.get(id)?.subagent).length;
  }

  finish(entry, outcome) {
    const { capture, controller: { signal } } = this.running.get(entry.id);
    let result = outcome.result;
    if ('error' in outcome) {
      result = { error: String(outcome.error?.message ?? outcome.error) };
      if (signal.aborted && outcome.error === signal.reason) result.reason = 'aborted';
    }
    entry.result = result;
    if (Number.isInteger(result.code)) entry.code = result.code;
    entry.state = terminalState(result, this.closing);
    for (const key of ['oomKilled', 'suspectedOom']) if (result[key] === true) entry[key] = true;
    if (typeof result.diagnostic === 'string') entry.diagnostic = result.diagnostic;
    entry.endedAt = Date.now();
    entry.outputBytes = capture.bytes;
    if (entry.subagent) entry.outputTail = capture.tailText();
    if (this.notify || this.closing) entry.noticeAttempts = 0;
    this.store.save(entry);
    this.store.prune();
    this.scheduleDelivery();
  }

  async run(meta, waitMs, signal, execute) {
    if (this.closing) throw new Error('WORKSPACE_CLOSED');
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > this.maxWaitMs) throw new Error('INVALID_WAIT_MS');
    signal?.throwIfAborted();

    const commandName = basename(meta.command);
    const preview = (meta.preview || commandName).slice(0, 120);
    const entry = { id: randomUUID(), command: commandName, preview, state: 'running', startedAt: Date.now() };
    if (meta.subagent) entry.subagent = meta.subagent;
    this.store.save(entry);
    const controller = new AbortController();
    const { promise: done, resolve: release } = Promise.withResolvers();
    const active = { controller, done, capture: createCapture(0, 4000) };
    this.running.set(entry.id, active);
    const work = Promise.resolve()
      .then(() => execute(controller.signal, active.capture.push, entry.id))
      .then(result => ({ result }), error => ({ error }));
    const complete = () => { this.running.delete(entry.id); release(); };

    if (waitMs > 0) {
      const first = await waitForResult(work, waitMs, signal);
      if (first !== undefined) {
        try {
          if (this.closing) this.finish(entry, first);
          else this.store.forget(entry);
          if ('error' in first) throw first.error;
          return first.result;
        } finally { complete(); }
      }
    }

    const receipt = this.readReceipt(entry);
    work.then(outcome => this.finish(entry, outcome)).catch(this.onError).finally(complete);
    return receipt;
  }

  close(drain) {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    clearTimeout(this.timer);
    const active = [...this.running.values()];
    for (const job of active) job.controller.abort();
    this.closePromise = Promise.allSettled([...active.map(job => job.done), this.sending, drain])
      .then(() => { this.store.close(); });
    return this.closePromise;
  }
}
