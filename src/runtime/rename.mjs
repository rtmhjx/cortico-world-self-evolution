import { renameSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

// Win32 sharing violations can outlive the handle that wrote the temp file.
const transient = new Set(['EPERM', 'EACCES', 'EBUSY']);
const pause = new Int32Array(new SharedArrayBuffer(4));

export async function renameWithRetry(from, to, { renameFn = rename, platform = process.platform, signal } = {}) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try { return await renameFn(from, to); }
    catch (error) {
      if (platform !== 'win32' || !transient.has(error.code) || attempt >= 7) throw error;
      await sleep(20 * 2 ** attempt, undefined, { signal });
    }
  }
}

export function renameSyncWithRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try { return renameSync(from, to); }
    catch (error) {
      if (process.platform !== 'win32' || !transient.has(error.code) || attempt >= 5) throw error;
      Atomics.wait(pause, 0, 0, 10 * 2 ** attempt);
    }
  }
}
