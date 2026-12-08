const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const HEADER_END_CRLF = Buffer.from('\r\n\r\n');
const HEADER_END_LF = Buffer.from('\n\n');

function parseContentLength(headerText) {
  for (const line of headerText.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    if (key === 'content-length') {
      const len = Number.parseInt(line.slice(colon + 1).trim(), 10);
      if (!Number.isSafeInteger(len) || len < 0 || len > MAX_FRAME_BYTES) {
        return { error: `Invalid Content-Length: ${line.slice(colon + 1).trim()}` };
      }
      return { length: len };
    }
  }
  return { error: 'Missing Content-Length header' };
}

export function formatFrame(payload, mode = 'ndjson') {
  const json = JSON.stringify(payload);
  if (mode === 'content-length') {
    const bytes = Buffer.byteLength(json, 'utf8');
    return `Content-Length: ${bytes}\r\n\r\n${json}`;
  }
  return `${json}\n`;
}

export function createFrameReader({ onMessage, onParseError }) {
  let buffer = Buffer.alloc(0);

  function skipLeadingBlankBytes() {
    let i = 0;
    while (i < buffer.length && (buffer[i] === 0x0a || buffer[i] === 0x0d || buffer[i] === 0x20 || buffer[i] === 0x09)) {
      i++;
    }
    if (i > 0) buffer = buffer.subarray(i);
  }

  function isHeaderStart() {
    const head = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii');
    return /^content-length\s*:/i.test(head) || /^content-type\s*:/i.test(head);
  }

  function emitRaw(rawText, mode) {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      onParseError?.(err, mode);
      return;
    }
    onMessage?.(parsed, mode);
  }

  function drain() {
    while (buffer.length > 0) {
      skipLeadingBlankBytes();
      if (buffer.length === 0) return;

      if (isHeaderStart()) {
        const crlfIdx = buffer.indexOf(HEADER_END_CRLF);
        const lfIdx = buffer.indexOf(HEADER_END_LF);
        let sepIdx = -1;
        let sepLen = 0;
        if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
          sepIdx = crlfIdx;
          sepLen = 4;
        } else if (lfIdx !== -1) {
          sepIdx = lfIdx;
          sepLen = 2;
        }
        if (sepIdx === -1) {
          if (buffer.length > 8192) {
            buffer = Buffer.alloc(0);
            onParseError?.(new Error('Header exceeds maximum length'), 'content-length');
          }
          return;
        }
        const headerText = buffer.subarray(0, sepIdx).toString('ascii');
        const parsedHeader = parseContentLength(headerText);
        if (parsedHeader.error) {
          buffer = buffer.subarray(sepIdx + sepLen);
          onParseError?.(new Error(parsedHeader.error), 'content-length');
          continue;
        }
        const bodyStart = sepIdx + sepLen;
        const bodyEnd = bodyStart + parsedHeader.length;
        if (buffer.length < bodyEnd) return;
        const bodyText = buffer.subarray(bodyStart, bodyEnd).toString('utf8');
        buffer = buffer.subarray(bodyEnd);
        emitRaw(bodyText, 'content-length');
        continue;
      }

      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) {
        if (buffer.length > MAX_FRAME_BYTES) {
          buffer = Buffer.alloc(0);
          onParseError?.(new Error('Frame exceeds maximum length'), 'ndjson');
        }
        return;
      }
      const lineText = buffer.subarray(0, nlIdx).toString('utf8');
      buffer = buffer.subarray(nlIdx + 1);
      emitRaw(lineText, 'ndjson');
    }
  }

  return {
    push(chunk) {
      const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      if (buffer.length + part.length > MAX_FRAME_BYTES * 2) {
        buffer = Buffer.alloc(0);
        onParseError?.(new Error('Input buffer limit exceeded'), 'ndjson');
        return;
      }
      buffer = buffer.length === 0 ? part : Buffer.concat([buffer, part]);
      drain();
    },
    flush() {
      skipLeadingBlankBytes();
      if (buffer.length > 0 && !isHeaderStart()) {
        const tail = buffer.toString('utf8');
        buffer = Buffer.alloc(0);
        emitRaw(tail, 'ndjson');
      }
    },
  };
}
