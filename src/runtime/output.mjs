export function createCapture(head = 4000, tail = 12000) {
  const first = Buffer.allocUnsafe(head);
  let last = Buffer.alloc(0);
  let total = 0;
  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const copied = buf.copy(first, Math.min(total, head));
      total += buf.length;
      const rest = buf.subarray(copied);
      if (tail && rest.length) {
        last = rest.length >= tail ? Buffer.from(rest.subarray(-tail)) : Buffer.concat([last.subarray(rest.length - tail), rest]);
      }
    },
    get bytes() { return total; },
    tailText(n = 4000) {
      if (n <= 0) return '';
      const bytes = last.length >= n ? last : Buffer.concat([first.subarray(0, total), last]);
      return bytes.subarray(-n).toString('utf8');
    },
    result() {
      const start = first.subarray(0, total);
      const omitted = total - start.length - last.length;
      return omitted > 0
        ? { output: `${start.toString('utf8')}\n[… ${omitted} bytes omitted …]\n${last.toString('utf8')}`, truncated: true }
        : { output: Buffer.concat([start, last]).toString('utf8'), truncated: false };
    },
  };
}
