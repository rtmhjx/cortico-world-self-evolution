import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { renameSyncWithRetry } from './files.mjs';
import { createCapture } from './process.mjs';

const defaultMaxRetained = 48;
const defaultMaxAgeMs = 7 * 24 * 60 * 60 * 1000;
const defaultMaxWaitMs = 600000;
const maxAllowedWaitMs = 3600000;

export class CommandJobs {
  constructor({
    directory,
    notify,
    onError = console.error,
    maxWaitMs = defaultMaxWaitMs,
    maxRetained = defaultMaxRetained,
    maxAgeMs = defaultMaxAgeMs,
  } = {}) {
    if (typeof directory !== 'string' || !directory) {
      throw new TypeError('INVALID_JOBS_DIRECTORY');
    }
    if (!Number.isSafeInteger(maxWaitMs) || maxWaitMs < 0 || maxWaitMs > maxAllowedWaitMs) {
      throw new TypeError('INVALID_MAX_WAIT_MS');
    }
    if (!Number.isSafeInteger(maxRetained) || maxRetained < 1) {
      throw new TypeError('INVALID_MAX_RETAINED');
    }
    if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
      throw new TypeError('INVALID_MAX_AGE_MS');
    }
    this.directory = directory;
    this.notify = notify;
    this.onError = onError;
    this.maxWaitMs = maxWaitMs;
    this.maxRetained = maxRetained;
    this.maxAgeMs = maxAgeMs;
    this.entries = new Map();
    this.running = new Map();
    this.closing = false;
    this.closePromise = null;
    this.retryDelay = 1000;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    // Hold an OS-backed SQLite lock for this directory's lifetime. A crashed owner
    // releases it without a timeout, PID check or race between two recovering hosts.
    this.owner = new DatabaseSync(join(directory, '.workspace-jobs-lock.sqlite'));
    try {
      this.owner.exec('BEGIN EXCLUSIVE');
      this.restore();
    } catch (error) {
      this.owner.close();
      if (error.errcode === 5) throw new Error('WORKSPACE_JOB_DIRECTORY_IN_USE', { cause: error });
      throw error;
    }
    this.scheduleDelivery();
  }

  restore() {
    for (const name of readdirSync(this.directory)) {
      if (name.endsWith('.json.tmp')) {
        rmSync(join(this.directory, name), { force: true });
        continue;
      }
      if (!/^[0-9a-f-]{36}\.json$/.test(name)) continue;
      let entry;
      try {
        entry = JSON.parse(readFileSync(join(this.directory, name), 'utf8'));
        if (name !== entry.id + '.json' || !Number.isFinite(entry.startedAt)) {
          throw new Error('WORKSPACE_JOB_INVALID_RECORD');
        }
      } catch (error) {
        this.onError(error);
        continue;
      }
      if (entry.state === 'running') {
        // The process may have outlived its owner. Neither signal a recycled PID
        // nor repeat a command whose effects cannot be known after a crash.
        entry.state = 'unknown-after-restart';
        entry.endedAt = Date.now();
        if (this.notify) entry.noticeAttempts = 0;
        else delete entry.noticeAttempts;
        this.save(entry);
      }
      this.entries.set(entry.id, entry);
    }
    this.prune();
  }

  file(id) {
    return join(this.directory, id + '.json');
  }

  save(entry) {
    const file = this.file(entry.id);
    const tmp = file + '.tmp';
    writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600, flush: true });
    renameSyncWithRetry(tmp, file);
  }

  forget(entry) {
    rmSync(this.file(entry.id), { force: true });
    this.entries.delete(entry.id);
  }

  prune(now = Date.now()) {
    // Hard retention cap across all finished jobs (even if noticeAttempts is still set),
    // evicting expired entries first and oldest excess entries past maxRetained.
    const finished = [...this.entries.values()]
      .filter(entry => entry.state !== 'running')
      .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt));
    const kept = [];
    for (const entry of finished) {
      const age = now - (entry.endedAt ?? entry.startedAt);
      if (age > this.maxAgeMs) this.forget(entry);
      else kept.push(entry);
    }
    for (const entry of kept.slice(this.maxRetained)) {
      this.forget(entry);
    }
  }

  view(entry, includeResult = false) {
    const { result, noticeAttempts, outputBytes, ...meta } = entry;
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
      receipt.outputBytes = active ? active.capture.bytes : 0;
      receipt.outputTail = active ? active.capture.tailText(4000) : '';
      receipt.notifyOnCompletion = typeof this.notify === 'function';
      receipt.hint = receipt.notifyOnCompletion
        ? 'End this turn to await the workspace.job completion event.'
        : 'Completion notifications are disabled. Read this job later for its result.';
    } else if (entry.outputBytes !== undefined) {
      receipt.outputBytes = entry.outputBytes;
    }
    return receipt;
  }

  scheduleDelivery(delay = 0) {
    if (this.closing || !this.notify || this.timer || this.sending) return;
    if (![...this.entries.values()].some(entry => entry.noticeAttempts !== undefined)) return;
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
    for (const entry of [...this.entries.values()]) {
      if (this.closing) break;
      if (entry.noticeAttempts === undefined) continue;
      try {
        const attempts = entry.noticeAttempts + 1;
        this.save({ ...entry, noticeAttempts: attempts });
        entry.noticeAttempts = attempts;
        const accepted = await this.notify(this.view(entry), { retry: attempts > 1 });
        if (accepted === false) throw new Error('WORKSPACE_JOB_NOTICE_NOT_ACCEPTED');
        // Promise resolution acknowledges receipt by the host event queue.
        // A crash between acceptance and this save can redeliver the same job id.
        this.save({ ...entry, noticeAttempts: undefined });
        delete entry.noticeAttempts;
      } catch (error) {
        failed = true;
        this.onError(error);
      }
    }
    this.retryDelay = failed ? Math.min(60000, this.retryDelay * 2) : 1000;
    this.prune();
  }

  operate({ action, id } = {}) {
    if (action === 'list') {
      return {
        jobs: [...this.entries.values()]
          .sort((a, b) => b.startedAt - a.startedAt)
          .map(entry => this.view(entry)),
      };
    }
    const entry = this.entries.get(id);
    if (!entry) throw new Error('WORKSPACE_JOB_NOT_FOUND');
    if (action === 'read') return this.readReceipt(entry);
    if (action !== 'cancel') throw new Error('WORKSPACE_JOB_INVALID_ACTION');
    const active = this.running.get(id);
    active?.controller.abort();
    return { ...this.view(entry), cancellationRequested: Boolean(active) };
  }

  finish(entry, outcome) {
    let result;
    try {
      if ('error' in outcome) throw outcome.error;
      result = JSON.parse(outcome.raw);
      if (!result || typeof result !== 'object') throw new Error('INVALID_WORKSPACE_COMMAND_RESULT');
    } catch (error) {
      result = { error: String(error?.message ?? error) };
    }
    entry.result = result;
    if (Number.isInteger(result.code)) entry.code = result.code;
    entry.state = result.oomKilled === true ? 'oom-killed'
      : result.reason === 'aborted' ? (this.closing ? 'interrupted' : 'cancelled')
      : result.reason === 'timeout' ? 'timed-out' : result.code === 0 ? 'completed' : 'failed';
    for (const key of ['oomKilled', 'suspectedOom']) {
      if (result[key] === true) entry[key] = true;
    }
    if (typeof result.diagnostic === 'string') entry.diagnostic = result.diagnostic;
    entry.endedAt = Date.now();
    entry.outputBytes = this.running.get(entry.id)?.capture.bytes ?? 0;
    if (this.notify || this.closing) entry.noticeAttempts = 0;
    this.save(entry);
    this.prune();
    this.scheduleDelivery();
  }

  async run(meta, waitMs, signal, execute) {
    if (this.closing) throw new Error('WORKSPACE_CLOSED');
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > this.maxWaitMs) throw new Error('INVALID_WAIT_MS');
    signal?.throwIfAborted();

    const info = typeof meta === 'string' ? { command: meta } : meta;
    const commandName = basename(info.command);
    const preview = (typeof info.preview === 'string' && info.preview ? info.preview : commandName).slice(0, 120);
    const entry = { id: randomUUID(), command: commandName, preview, state: 'running', startedAt: Date.now() };
    // Journal intent before starting arbitrary code. Successful synchronous calls
    // remove their provisional record; background calls retain the same id.
    this.save(entry);
    this.entries.set(entry.id, entry);
    const controller = new AbortController();
    const { promise: done, resolve: release } = Promise.withResolvers();
    const active = { controller, done, capture: createCapture() };
    this.running.set(entry.id, active);
    const work = Promise.resolve()
      .then(() => execute(controller.signal, chunk => { active.capture.push(chunk); }))
      .then(raw => ({ raw }), error => ({ error }));
    const complete = () => {
      this.running.delete(entry.id);
      release();
    };

    if (waitMs > 0) {
      const { promise: wait, resolve: detach } = Promise.withResolvers();
      // The turn being interrupted hands off the command; explicit cancel/close
      // use the controller to abort it and persist the terminal state.
      const onInterrupt = () => detach();
      const timer = setTimeout(onInterrupt, waitMs);
      signal?.addEventListener('abort', onInterrupt, { once: true });
      if (signal?.aborted) detach();
      let first;
      try {
        first = await Promise.race([work, wait]);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onInterrupt);
      }
      if (first !== undefined) {
        try {
          if (this.closing) this.finish(entry, first);
          else this.forget(entry);
          if ('error' in first) throw first.error;
          return first.raw;
        } finally {
          complete();
        }
      }
    }

    const receipt = JSON.stringify(this.readReceipt(entry));
    work.then(outcome => this.finish(entry, outcome)).catch(this.onError).finally(complete);
    return receipt;
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    clearTimeout(this.timer);
    const active = [...this.running.values()];
    for (const job of active) job.controller.abort();
    this.closePromise = Promise.allSettled([...active.map(job => job.done), this.sending])
      .then(() => { this.owner.close(); });
    return this.closePromise;
  }
}
