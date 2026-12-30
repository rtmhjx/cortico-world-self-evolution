import { DEFAULT_WAIT_SEC, MAX_WAIT_SEC } from '../config.mjs';

// Bound time spent in the initiating tool call. The job's lifetime and later
// workspace_job waits are deliberately independent of this budget.
export function foregroundWait({ wait, waitMs }, limit = DEFAULT_WAIT_SEC, { invalidWait, searchLimit } = {}) {
  if (!Number.isFinite(limit) || limit < 0 || limit > MAX_WAIT_SEC) {
    throw new RangeError(`defaultWaitSec must be between 0 and ${MAX_WAIT_SEC}`);
  }
  if (searchLimit !== undefined) {
    if (!Number.isFinite(searchLimit) || searchLimit < 0 || searchLimit > MAX_WAIT_SEC) {
      throw new RangeError(`default search wait must be 0..${MAX_WAIT_SEC} seconds`);
    }
    limit = Math.min(limit, searchLimit);
  }
  if (wait !== undefined && waitMs !== undefined) throw new TypeError('pass either wait or waitMs, not both');
  if (wait !== undefined && (!Number.isFinite(wait) || wait < 0 || wait > MAX_WAIT_SEC)) {
    throw invalidWait ? invalidWait(wait) : new RangeError(`wait must be 0..${MAX_WAIT_SEC} seconds`);
  }
  if (waitMs !== undefined && (!Number.isFinite(waitMs) || waitMs < 0)) throw new RangeError('waitMs must be >= 0');

  const requested = waitMs === undefined ? wait ?? limit : waitMs / 1000;
  return {
    waitSec: Math.min(requested, limit),
    notice: requested > limit ? `note: foreground wait limited to ${limit}s (requested ${requested}s)` : '',
  };
}
