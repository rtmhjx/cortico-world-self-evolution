import { LIMITS } from '../config.mjs';

export function createCapture(head = LIMITS.outputHeadBytes, tail = LIMITS.outputTailBytes) {
  const first = Buffer.allocUnsafe(head);
  let firstLength = 0;
  const last = Buffer.allocUnsafe(tail);
  let lastLength = 0;
  let total = 0;
  function tailBytes(n = LIMITS.subagentTailBytes) {
    if (n <= 0) return Buffer.alloc(0);
    const end = last.subarray(0, lastLength);
    const bytes = lastLength >= n ? end : Buffer.concat([first.subarray(0, firstLength), end]);
    return bytes.subarray(-n);
  }
  return {
    push(chunk, skipped = 0) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const copied = buf.copy(first, firstLength);
      firstLength += copied;
      total += skipped + buf.length;
      const start = Math.max(copied, buf.length - tail);
      const added = buf.length - start;
      if (added) {
        const keep = Math.min(lastLength, tail - added);
        if (keep && keep < lastLength) last.copyWithin(0, lastLength - keep, lastLength);
        buf.copy(last, keep, start);
        lastLength = keep + added;
      }
    },
    get bytes() { return total; },
    tailBytes,
    tailText(n) { return tailBytes(n).toString('utf8'); },
    result() {
      const start = first.subarray(0, firstLength);
      const end = last.subarray(0, lastLength);
      const omitted = total - start.length - lastLength;
      return omitted > 0
        ? { output: `${start.toString('utf8')}\n[… ${omitted} bytes omitted …]\n${end.toString('utf8')}`, truncated: true }
        : { output: Buffer.concat([start, end]).toString('utf8'), truncated: false };
    },
  };
}
