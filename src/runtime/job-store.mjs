import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LIMITS } from '../config.mjs';
import { jobPreview, redactSecrets } from './redact.mjs';
import { renameSyncWithRetry } from './rename.mjs';

const JOB_STATES = new Set([
  'running', 'completed', 'failed', 'cancelled', 'timed-out', 'oom-killed', 'interrupted', 'unknown-after-restart',
]);

export class JobStore {
  records = new Map();

  constructor(
    directory,
    {
      notify,
      onError = () => {},
      maxRetained = LIMITS.maxRetainedJobs,
      maxAgeMs = LIMITS.maxJobAgeMs,
      maxPinned = LIMITS.maxPinnedJobs,
      maxPinnedAgeMs = LIMITS.maxPinnedAgeMs,
      isPinned = () => false,
      onEvictPinned,
      secretValues = [],
    },
  ) {
    if (typeof directory !== 'string' || !directory) throw new TypeError('INVALID_JOBS_DIRECTORY');
    if (!Number.isSafeInteger(maxRetained) || maxRetained < 1) throw new TypeError('INVALID_MAX_RETAINED');
    if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) throw new TypeError('INVALID_MAX_AGE_MS');
    Object.assign(this, { directory, maxRetained, maxAgeMs, maxPinned, maxPinnedAgeMs, isPinned, onEvictPinned, secretValues });
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.owner = new DatabaseSync(join(directory, '.workspace-jobs-lock.sqlite'));
    try {
      this.owner.exec('BEGIN EXCLUSIVE');
      this.restore(notify, onError);
    } catch (error) {
      this.owner.close();
      if (error.errcode === 5) throw new Error('WORKSPACE_JOB_DIRECTORY_IN_USE', { cause: error });
      throw error;
    }
  }

  restore(notify, onError = () => {}) {
    for (const item of readdirSync(this.directory, { withFileTypes: true })) {
      const { name } = item;
      if (name.endsWith('.json.tmp')) { rmSync(join(this.directory, name), { force: true }); continue; }
      if (!item.isFile() || !/^[0-9a-f-]{36}\.json$/.test(name)) continue;
      let entry;
      try {
        entry = JSON.parse(readFileSync(join(this.directory, name), 'utf8'));
        if (name !== entry.id + '.json' || !Number.isFinite(entry.startedAt)) throw new Error('WORKSPACE_JOB_INVALID_RECORD');
        if (!JOB_STATES.has(entry.state)) throw new Error(`WORKSPACE_JOB_INVALID_RECORD: unknown state ${JSON.stringify(entry.state)}`);
      } catch (error) { onError(error); continue; }
      // Records are attacker-influenced files on disk: never surface their raw
      // preview/command text, and drop counters that cannot be a real count.
      if (entry.preview !== undefined) entry.preview = jobPreview(entry.preview, LIMITS.previewMaxChars, this.secretValues);
      if (entry.command !== undefined) entry.command = jobPreview(entry.command, LIMITS.previewMaxChars, this.secretValues);
      if (entry.outputTail !== undefined && typeof entry.outputTail === 'string') {
        entry.outputTail = redactSecrets(entry.outputTail, this.secretValues);
      }
      if (entry.result && typeof entry.result === 'object') {
        const res = { ...entry.result };
        if (typeof res.output === 'string') res.output = redactSecrets(res.output, this.secretValues);
        if (typeof res.error === 'string') res.error = redactSecrets(res.error, this.secretValues);
        if (typeof res.diagnostic === 'string') res.diagnostic = redactSecrets(res.diagnostic, this.secretValues);
        entry.result = res;
      }
      if (entry.noticeAttempts !== undefined && !(Number.isSafeInteger(entry.noticeAttempts) && entry.noticeAttempts >= 0)) {
        delete entry.noticeAttempts;
      }
      if (entry.state === 'running') {
        entry.state = 'unknown-after-restart';
        entry.endedAt = Date.now();
        if (notify) entry.noticeAttempts = 0;
        else delete entry.noticeAttempts;
        this.save(entry);
      } else this.records.set(entry.id, entry);
    }
    this.prune();
  }

  file(id) { return join(this.directory, id + '.json'); }

  save(entry) {
    const file = this.file(entry.id);
    const temp = file + '.tmp';
    const fd = openSync(temp, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, JSON.stringify(entry));
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSyncWithRetry(temp, file);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
    this.records.set(entry.id, entry);
    return entry;
  }

  update(id, updater) {
    const current = this.records.get(id);
    if (!current) throw new Error('WORKSPACE_JOB_NOT_FOUND');
    const next = updater(current);
    this.save(next);
    return next;
  }

  forget(entry) {
    rmSync(this.file(entry.id), { force: true });
    this.records.delete(entry.id);
  }

  prune(now = Date.now()) {
    const finished = [...this.records.values()]
      .filter(entry => entry.state !== 'running' && !this.isPinned(entry))
      .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt));
    for (const [index, entry] of finished.entries()) {
      if (index >= this.maxRetained || now - (entry.endedAt ?? entry.startedAt) > this.maxAgeMs) this.forget(entry);
    }
    const pinned = [...this.records.values()]
      .filter(entry => entry.state !== 'running' && this.isPinned(entry))
      .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt));
    for (const [index, entry] of pinned.entries()) {
      if (index >= this.maxPinned || now - (entry.endedAt ?? entry.startedAt) > this.maxPinnedAgeMs) {
        try { this.onEvictPinned?.(entry); } catch { /* best-effort cleanup hook */ }
        this.forget(entry);
      }
    }
  }

  close() { this.owner.close(); }
}
